// Package db 管理 DevDeck 本地 SQLite WAL 数据库（纯 Go，零 CGO）。
package db

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

// ErrReadOnly 表示当前数据库处于只读模式（例如 --mcp-stdio），禁止执行写入操作。
var ErrReadOnly = errors.New("database is read-only")

// DB 封装 SQLite WAL 模式下的串行写连接与并发读连接句柄。
type DB struct {
	write *sql.DB
	read  *sql.DB
	path  string
}

func sqliteDSN(dbPath string, readOnly bool) string {
	absPath, err := filepath.Abs(dbPath)
	if err == nil {
		dbPath = absPath
	}
	slashPath := filepath.ToSlash(dbPath)
	if !strings.HasPrefix(slashPath, "/") {
		slashPath = "/" + slashPath
	}
	q := url.Values{}
	q.Add("_pragma", "busy_timeout(5000)")
	q.Add("_pragma", "foreign_keys(ON)")
	q.Add("_pragma", "temp_store(MEMORY)")
	if readOnly {
		q.Add("_pragma", "cache_size(-4000)")
		q.Add("_pragma", "query_only(ON)")
		q.Set("mode", "ro")
	} else {
		q.Add("_pragma", "cache_size(-8000)")
		q.Add("_pragma", "journal_mode(WAL)")
		q.Add("_pragma", "synchronous(NORMAL)")
		q.Add("_pragma", "journal_size_limit(4194304)")
	}
	u := url.URL{
		Scheme:   "file",
		Path:     slashPath,
		RawQuery: q.Encode(),
	}
	return u.String()
}

// Open 在 dataDir 下初始化 devdeck.db，应用 WAL pragma 并执行待处理的迁移。
func Open(dataDir string) (*DB, error) {
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, fmt.Errorf("create db dir: %w", err)
	}
	dbPath := filepath.Join(dataDir, "devdeck.db")

	writeDB, err := sql.Open("sqlite", sqliteDSN(dbPath, false))
	if err != nil {
		return nil, fmt.Errorf("open sqlite write pool: %w", err)
	}
	writeDB.SetMaxOpenConns(1)
	writeDB.SetMaxIdleConns(1)

	if err := writeDB.Ping(); err != nil {
		_ = writeDB.Close()
		return nil, fmt.Errorf("ping sqlite write pool: %w", err)
	}
	if err := migrate(context.Background(), writeDB); err != nil {
		_ = writeDB.Close()
		return nil, fmt.Errorf("migrate sqlite schema: %w", err)
	}

	readDB, err := sql.Open("sqlite", sqliteDSN(dbPath, true))
	if err != nil {
		_ = writeDB.Close()
		return nil, fmt.Errorf("open sqlite read pool: %w", err)
	}
	readDB.SetMaxOpenConns(4)
	readDB.SetMaxIdleConns(1)
	readDB.SetConnMaxIdleTime(2 * time.Minute)
	if err := readDB.Ping(); err != nil {
		_ = readDB.Close()
		_ = writeDB.Close()
		return nil, fmt.Errorf("ping sqlite read pool: %w", err)
	}

	return &DB{write: writeDB, read: readDB, path: dbPath}, nil
}

const (
	minReadOnlySchemaVersion = 8
	maxReadOnlySchemaVersion = 10
)

// OpenReadOnly 以严格只读模式打开已有的 devdeck.db，不执行迁移。
// 供 --mcp-stdio 使用，避免外部 MCP 客户端与运行中的桌面实例产生写竞争。
func OpenReadOnly(dataDir string) (*DB, error) {
	dbPath := filepath.Join(dataDir, "devdeck.db")
	if _, err := os.Stat(dbPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, fmt.Errorf("数据库尚未初始化 (%s)，请先启动一次 DevDeck", dbPath)
		}
		return nil, fmt.Errorf("inspect db path: %w", err)
	}
	readDB, err := sql.Open("sqlite", sqliteDSN(dbPath, true))
	if err != nil {
		return nil, fmt.Errorf("open sqlite read-only pool: %w", err)
	}
	readDB.SetMaxOpenConns(2)
	readDB.SetMaxIdleConns(1)
	readDB.SetConnMaxIdleTime(30 * time.Second)
	if err := readDB.Ping(); err != nil {
		_ = readDB.Close()
		return nil, fmt.Errorf("ping sqlite read-only pool: %w", err)
	}
	var ver int
	if err := readDB.QueryRow(`SELECT COALESCE(MAX(version), 0) FROM schema_migrations`).Scan(&ver); err != nil {
		_ = readDB.Close()
		if strings.Contains(strings.ToLower(err.Error()), "no such table: schema_migrations") {
			return nil, fmt.Errorf("数据库结构较旧（当前 v0，需要 v%d–v%d），请先启动一次 DevDeck 完成自动升级", minReadOnlySchemaVersion, maxReadOnlySchemaVersion)
		}
		return nil, fmt.Errorf("查询数据库版本失败: %w", err)
	}
	if ver < minReadOnlySchemaVersion {
		_ = readDB.Close()
		return nil, fmt.Errorf("数据库结构较旧（当前 v%d，需要 v%d–v%d），请先启动一次 DevDeck 完成自动升级", ver, minReadOnlySchemaVersion, maxReadOnlySchemaVersion)
	}
	if ver > maxReadOnlySchemaVersion {
		_ = readDB.Close()
		return nil, fmt.Errorf("数据库结构版本较新（当前 v%d，当前程序支持 v%d–v%d），请升级当前命令行所调用的 DevDeck", ver, minReadOnlySchemaVersion, maxReadOnlySchemaVersion)
	}
	return &DB{read: readDB, path: dbPath}, nil
}

// WriteDB 返回串行单连接写句柄。
func (d *DB) WriteDB() *sql.DB { return d.write }

// ReadDB 返回并发只读句柄。
func (d *DB) ReadDB() *sql.DB { return d.read }

// Path 返回 SQLite 数据库文件的文件系统路径。
func (d *DB) Path() string { return d.path }

// TrimMemory 执行被动 WAL 检查点并收缩读写连接的 SQLite 页缓存内存。
func (d *DB) TrimMemory(ctx context.Context) {
	if d == nil {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	trimCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	if d.write != nil {
		_, _ = d.write.ExecContext(trimCtx, `PRAGMA wal_checkpoint(PASSIVE)`)
		_, _ = d.write.ExecContext(trimCtx, `PRAGMA shrink_memory`)
	}
	if d.read != nil {
		_, _ = d.read.ExecContext(trimCtx, `PRAGMA shrink_memory`)
	}
}

// Close 关闭读写两个连接池，并在退出前尽力执行统计优化与 WAL 截断检查点。
func (d *DB) Close() error {
	var rErr, wErr error
	if d.read != nil {
		rErr = d.read.Close()
	}
	if d.write != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_, _ = d.write.ExecContext(ctx, `PRAGMA optimize`)
		_, _ = d.write.ExecContext(ctx, `PRAGMA wal_checkpoint(TRUNCATE)`)
		cancel()
		wErr = d.write.Close()
	}
	return errors.Join(rErr, wErr)
}

const utcNanoLayout = "2006-01-02T15:04:05.000000000Z"

func nowUTC() string { return time.Now().UTC().Format(utcNanoLayout) }

// RecoverInterrupted 在重启后将遗留的 running 状态工作流及步骤运行记录标记为 interrupted。
func (d *DB) RecoverInterrupted(ctx context.Context) error {
	if d.write == nil {
		return ErrReadOnly
	}
	now := nowUTC()
	tx, err := d.write.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `
		UPDATE workflow_runs
		SET status = 'interrupted', error = CASE WHEN error = '' THEN '应用重启，执行已中断' ELSE error END, finished_at = ?
		WHERE status = 'running'
	`, now); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE step_runs
		SET status = 'interrupted', error = CASE WHEN error = '' THEN '应用重启，步骤已中断' ELSE error END, finished_at = ?
		WHERE status = 'running'
	`, now); err != nil {
		return err
	}
	return tx.Commit()
}

// HasSeed 返回指定的一次性种子键是否已记录。
func (d *DB) HasSeed(ctx context.Context, key string) (bool, error) {
	var val string
	err := d.read.QueryRowContext(ctx, `SELECT value FROM meta WHERE key = ?`, key).Scan(&val)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, nil
}

// MarkSeed 幂等地持久化一次性种子键。
func (d *DB) MarkSeed(ctx context.Context, key string) error {
	if d.write == nil {
		return ErrReadOnly
	}
	_, err := d.write.ExecContext(ctx, `
		INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)
	`, key, nowUTC())
	return err
}

const migrationV1 = `
CREATE TABLE IF NOT EXISTS meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflows (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	project_kind TEXT NOT NULL,
	repo_path TEXT NOT NULL DEFAULT '',
	server_id TEXT NOT NULL DEFAULT '',
	container_name TEXT NOT NULL DEFAULT '',
	definition_json TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_runs (
	id TEXT PRIMARY KEY,
	workflow_id TEXT NOT NULL,
	trigger TEXT NOT NULL,
	status TEXT NOT NULL,
	params_json TEXT NOT NULL DEFAULT '{}',
	snapshot_id TEXT,
	error TEXT NOT NULL DEFAULT '',
	started_at TEXT NOT NULL,
	finished_at TEXT,
	FOREIGN KEY(workflow_id) REFERENCES workflows(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_wf_started ON workflow_runs(workflow_id, started_at DESC);

CREATE TABLE IF NOT EXISTS step_runs (
	id TEXT PRIMARY KEY,
	run_id TEXT NOT NULL,
	step_id TEXT NOT NULL,
	step_type TEXT NOT NULL,
	attempt INTEGER NOT NULL,
	status TEXT NOT NULL,
	output_redacted TEXT NOT NULL DEFAULT '',
	error TEXT NOT NULL DEFAULT '',
	started_at TEXT NOT NULL,
	finished_at TEXT,
	FOREIGN KEY(run_id) REFERENCES workflow_runs(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_step_runs_run ON step_runs(run_id, started_at ASC);

CREATE TABLE IF NOT EXISTS release_snapshots (
	id TEXT PRIMARY KEY,
	workflow_id TEXT NOT NULL,
	run_id TEXT NOT NULL,
	repo_path TEXT NOT NULL,
	branch TEXT NOT NULL,
	head_sha TEXT NOT NULL,
	prev_sha TEXT NOT NULL DEFAULT '',
	dirty_count INTEGER NOT NULL,
	diff_stat TEXT NOT NULL DEFAULT '',
	commits_json TEXT NOT NULL DEFAULT '[]',
	created_at TEXT NOT NULL,
	FOREIGN KEY(workflow_id) REFERENCES workflows(id) ON DELETE CASCADE,
	FOREIGN KEY(run_id) REFERENCES workflow_runs(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_snapshots_wf_created ON release_snapshots(workflow_id, created_at DESC);

CREATE TABLE IF NOT EXISTS error_clusters (
	id TEXT PRIMARY KEY,
	workflow_id TEXT NOT NULL,
	run_id TEXT NOT NULL,
	snapshot_id TEXT NOT NULL DEFAULT '',
	server_id TEXT NOT NULL DEFAULT '',
	container_name TEXT NOT NULL DEFAULT '',
	fingerprint TEXT NOT NULL,
	template TEXT NOT NULL,
	severity TEXT NOT NULL,
	count INTEGER NOT NULL,
	sample_redacted TEXT NOT NULL,
	trace_id TEXT NOT NULL DEFAULT '',
	logger TEXT NOT NULL DEFAULT '',
	first_seen TEXT NOT NULL DEFAULT '',
	last_seen TEXT NOT NULL DEFAULT '',
	UNIQUE(run_id, fingerprint),
	FOREIGN KEY(workflow_id) REFERENCES workflows(id) ON DELETE CASCADE,
	FOREIGN KEY(run_id) REFERENCES workflow_runs(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_error_clusters_wf_run ON error_clusters(workflow_id, run_id);

CREATE VIRTUAL TABLE IF NOT EXISTS error_clusters_fts USING fts5(
	cluster_id UNINDEXED,
	container_name,
	template,
	sample_redacted
);
`

const migrationV2 = `
DROP TABLE IF EXISTS error_clusters_fts;
CREATE VIRTUAL TABLE error_clusters_fts USING fts5(
	cluster_id UNINDEXED,
	container_name,
	logger,
	trace_id,
	template,
	sample_redacted
);
INSERT INTO error_clusters_fts(cluster_id, container_name, logger, trace_id, template, sample_redacted)
SELECT id, container_name, logger, trace_id, template, sample_redacted FROM error_clusters;
`

const migrationV3 = `
CREATE TABLE IF NOT EXISTS ai_analyses (
	id TEXT PRIMARY KEY,
	workflow_id TEXT NOT NULL,
	run_id TEXT NOT NULL,
	cluster_id TEXT NOT NULL DEFAULT '',
	provider_format TEXT NOT NULL,
	model TEXT NOT NULL,
	prompt_summary TEXT NOT NULL DEFAULT '',
	result_markdown TEXT NOT NULL,
	input_tokens INTEGER NOT NULL DEFAULT 0,
	output_tokens INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	FOREIGN KEY(workflow_id) REFERENCES workflows(id) ON DELETE CASCADE,
	FOREIGN KEY(run_id) REFERENCES workflow_runs(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_ai_analyses_run ON ai_analyses(run_id, cluster_id, created_at DESC);
`

const migrationV4 = `
-- 改为外部内容 FTS5 并绑定触发器，消除删除时的全虚拟表扫描与冗余副本。
DROP TABLE IF EXISTS error_clusters_fts;
CREATE VIRTUAL TABLE error_clusters_fts USING fts5(
	container_name,
	logger,
	trace_id,
	template,
	sample_redacted,
	content='error_clusters',
	content_rowid='rowid'
);
INSERT INTO error_clusters_fts(rowid, container_name, logger, trace_id, template, sample_redacted)
SELECT rowid, container_name, logger, trace_id, template, sample_redacted FROM error_clusters;

CREATE TRIGGER IF NOT EXISTS error_clusters_ai AFTER INSERT ON error_clusters BEGIN
	INSERT INTO error_clusters_fts(rowid, container_name, logger, trace_id, template, sample_redacted)
	VALUES (new.rowid, new.container_name, new.logger, new.trace_id, new.template, new.sample_redacted);
END;
CREATE TRIGGER IF NOT EXISTS error_clusters_ad AFTER DELETE ON error_clusters BEGIN
	INSERT INTO error_clusters_fts(error_clusters_fts, rowid, container_name, logger, trace_id, template, sample_redacted)
	VALUES ('delete', old.rowid, old.container_name, old.logger, old.trace_id, old.template, old.sample_redacted);
END;
CREATE TRIGGER IF NOT EXISTS error_clusters_au AFTER UPDATE OF container_name, logger, trace_id, template, sample_redacted ON error_clusters BEGIN
	INSERT INTO error_clusters_fts(error_clusters_fts, rowid, container_name, logger, trace_id, template, sample_redacted)
	VALUES ('delete', old.rowid, old.container_name, old.logger, old.trace_id, old.template, old.sample_redacted);
	INSERT INTO error_clusters_fts(rowid, container_name, logger, trace_id, template, sample_redacted)
	VALUES (new.rowid, new.container_name, new.logger, new.trace_id, new.template, new.sample_redacted);
END;

-- 统一改为 ASC 索引以便 SQLite 反向扫描匹配 ORDER BY ..., rowid DESC（零临时 B-Tree 排序）。
DROP INDEX IF EXISTS idx_workflow_runs_wf_started;
CREATE INDEX idx_workflow_runs_wf_started ON workflow_runs(workflow_id, started_at ASC);

DROP INDEX IF EXISTS idx_snapshots_wf_created;
CREATE INDEX idx_snapshots_wf_created ON release_snapshots(workflow_id, created_at ASC);

DROP INDEX IF EXISTS idx_ai_analyses_run;
CREATE INDEX idx_ai_analyses_run_created ON ai_analyses(run_id, created_at ASC);

-- 补齐外键级联删除、全局快照排序与启动恢复部分索引。
CREATE INDEX IF NOT EXISTS idx_ai_analyses_wf ON ai_analyses(workflow_id);
CREATE INDEX IF NOT EXISTS idx_snapshots_run_id ON release_snapshots(run_id);
CREATE INDEX IF NOT EXISTS idx_snapshots_created ON release_snapshots(created_at ASC);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_running ON workflow_runs(id) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS idx_step_runs_running ON step_runs(id) WHERE status = 'running';
`

const migrationV5 = `
CREATE TABLE IF NOT EXISTS terminal_history (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	server_id TEXT NOT NULL,
	command TEXT NOT NULL,
	use_count INTEGER NOT NULL DEFAULT 1,
	last_used_at TEXT NOT NULL,
	UNIQUE(server_id, command)
);
CREATE INDEX IF NOT EXISTS idx_terminal_history_srv_used ON terminal_history(server_id, last_used_at DESC);
`

const migrationV6 = `
CREATE TABLE IF NOT EXISTS terminal_snippets (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	command TEXT NOT NULL,
	scope TEXT NOT NULL DEFAULT 'all',
	auto_run INTEGER NOT NULL DEFAULT 1,
	sort_order INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_terminal_snippets_scope_sort ON terminal_snippets(scope, sort_order ASC, created_at ASC);

CREATE TABLE IF NOT EXISTS file_bookmarks (
	id TEXT PRIMARY KEY,
	server_id TEXT NOT NULL,
	label TEXT NOT NULL,
	path TEXT NOT NULL,
	created_at TEXT NOT NULL,
	UNIQUE(server_id, path)
);
CREATE INDEX IF NOT EXISTS idx_file_bookmarks_srv_created ON file_bookmarks(server_id, created_at ASC);
`

const migrationV7 = `
ALTER TABLE ai_analyses ADD COLUMN messages_json TEXT NOT NULL DEFAULT '[]';
`

const migrationV8 = `
ALTER TABLE release_snapshots ADD COLUMN meta_json TEXT NOT NULL DEFAULT '{}';
`

const migrationV9 = `
-- 为按 run_id + severity 的聚合统计提供纯覆盖索引，避免工作流与运行列表回表全扫。
CREATE INDEX IF NOT EXISTS idx_error_clusters_run_sev ON error_clusters(run_id, severity);
`

const migrationV10 = `
-- 持久化 MySQL 控制台已存 SQL 脚本与执行历史（按主机与数据库连接隔离）。
CREATE TABLE IF NOT EXISTS db_sql_scripts (
	id TEXT PRIMARY KEY,
	server_id TEXT NOT NULL,
	conn_id TEXT NOT NULL,
	database_name TEXT NOT NULL DEFAULT '',
	name TEXT NOT NULL,
	content TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_db_sql_scripts_scope ON db_sql_scripts(server_id, conn_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS db_sql_history (
	id TEXT PRIMARY KEY,
	server_id TEXT NOT NULL,
	conn_id TEXT NOT NULL,
	database_name TEXT NOT NULL DEFAULT '',
	sql_text TEXT NOT NULL,
	duration_ms INTEGER NOT NULL DEFAULT 0,
	statement_count INTEGER NOT NULL DEFAULT 1,
	executed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_db_sql_history_scope ON db_sql_history(server_id, conn_id, executed_at DESC);
`

func applyMigration(ctx context.Context, conn *sql.DB, version int, sqlText string) error {
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	var applied int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM schema_migrations WHERE version = ?`, version).Scan(&applied); err != nil {
		return err
	}
	if applied > 0 {
		return nil
	}
	if _, err := tx.ExecContext(ctx, sqlText); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)`, version, nowUTC()); err != nil {
		return err
	}
	return tx.Commit()
}

func migrate(ctx context.Context, conn *sql.DB) error {
	if _, err := conn.ExecContext(ctx, `
		CREATE TABLE IF NOT EXISTS schema_migrations (
			version INTEGER PRIMARY KEY,
			applied_at TEXT NOT NULL
		)
	`); err != nil {
		return err
	}
	if err := applyMigration(ctx, conn, 1, migrationV1); err != nil {
		return err
	}
	if err := applyMigration(ctx, conn, 2, migrationV2); err != nil {
		return err
	}
	if err := applyMigration(ctx, conn, 3, migrationV3); err != nil {
		return err
	}
	if err := applyMigration(ctx, conn, 4, migrationV4); err != nil {
		return err
	}
	if err := applyMigration(ctx, conn, 5, migrationV5); err != nil {
		return err
	}
	if err := applyMigration(ctx, conn, 6, migrationV6); err != nil {
		return err
	}
	if err := applyMigration(ctx, conn, 7, migrationV7); err != nil {
		return err
	}
	if err := applyMigration(ctx, conn, 8, migrationV8); err != nil {
		return err
	}
	if err := applyMigration(ctx, conn, 9, migrationV9); err != nil {
		return err
	}
	return applyMigration(ctx, conn, 10, migrationV10)
}
