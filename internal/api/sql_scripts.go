package api

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"devdeck/internal/db"
)

const (
	maxSQLScriptsPerConn = 200
	maxSQLScriptNameLen  = 80
	maxSQLScriptBytes    = 1 << 20 // 单条 SQL 脚本上限 1 MiB
	maxSQLHistoryPerConn = 50
	maxSQLHistoryBytes   = 256 << 10 // 单条历史记录上限 256 KiB
)

var (
	errSQLScriptNotFound  = errors.New("SQL 脚本不存在")
	errSQLScriptInvalid   = errors.New("SQL 脚本参数无效")
	sensitiveSQLHistoryRE = regexp.MustCompile(`(?i)\b(?:identified\s+(?:with\s+\S+\s+(?:by|as)|by)\b|set\s+password\b|(?:master|source)_password\s*=|start\s+(?:replica|slave)\b[\s\S]*?\bpassword\s*=|options\s*\([^)]*\bpassword\s+'|aes_(?:encrypt|decrypt)\s*\()`)
)

func resolveSQLHistoryDatabase(explicitDB, defaultDB string) string {
	if dbName := strings.TrimSpace(explicitDB); dbName != "" {
		return dbName
	}
	return strings.TrimSpace(defaultDB)
}

// SQLScript 表示一条保存在本地 SQLite 中的 MySQL 常用 SQL 脚本。
type SQLScript struct {
	ID        string `json:"id"`
	ServerID  string `json:"serverId"`
	ConnID    string `json:"connId"`
	Database  string `json:"database"`
	Name      string `json:"name"`
	Content   string `json:"content"`
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
}

// SQLScriptInput 描述创建或更新 SQL 脚本的入参。
type SQLScriptInput struct {
	Name     string `json:"name"`
	Database string `json:"database"`
	Content  string `json:"content"`
}

// SQLHistoryEntry 表示一条持久化的 SQL 控制台执行历史。
type SQLHistoryEntry struct {
	ID             string `json:"id"`
	ServerID       string `json:"serverId"`
	ConnID         string `json:"connId"`
	Database       string `json:"database"`
	SQL            string `json:"sql"`
	DurationMs     int64  `json:"durationMs"`
	StatementCount int    `json:"statementCount"`
	ExecutedAt     string `json:"executedAt"`
}

// SQLScriptStore 基于本地 SQLite 按 (server_id, conn_id) 持久化 SQL 脚本与执行历史。
type SQLScriptStore struct {
	db *db.DB
}

func newSQLScriptStore(database *db.DB) *SQLScriptStore {
	return &SQLScriptStore{db: database}
}

func newSQLRecordID(prefix string) string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return prefix + "-" + hex.EncodeToString(b[:])
}

func nowSQLTimestamp() string {
	return time.Now().UTC().Format("2006-01-02T15:04:05.000000000Z")
}

func validateSQLScriptInput(in SQLScriptInput) (name, dbName, content string, err error) {
	name = strings.TrimSpace(in.Name)
	dbName = strings.TrimSpace(in.Database)
	content = strings.ReplaceAll(in.Content, "\r\n", "\n")

	if !utf8.ValidString(name) || !utf8.ValidString(dbName) || !utf8.ValidString(content) {
		return "", "", "", fmt.Errorf("%w: 输入包含非法 UTF-8 字符", errSQLScriptInvalid)
	}
	if name == "" {
		return "", "", "", fmt.Errorf("%w: 脚本名称不能为空", errSQLScriptInvalid)
	}
	if utf8.RuneCountInString(name) > maxSQLScriptNameLen {
		return "", "", "", fmt.Errorf("%w: 脚本名称不能超过 %d 个字符", errSQLScriptInvalid, maxSQLScriptNameLen)
	}
	if strings.ContainsAny(name, "\x00\r\n") {
		return "", "", "", fmt.Errorf("%w: 脚本名称不能包含换行或空字节", errSQLScriptInvalid)
	}
	if strings.ContainsAny(dbName, "\x00\r\n") || utf8.RuneCountInString(dbName) > 128 {
		return "", "", "", fmt.Errorf("%w: 数据库名不合法", errSQLScriptInvalid)
	}
	if strings.TrimSpace(content) == "" {
		return "", "", "", fmt.Errorf("%w: SQL 内容不能为空", errSQLScriptInvalid)
	}
	if len(content) > maxSQLScriptBytes {
		return "", "", "", fmt.Errorf("%w: SQL 内容不能超过 1 MB", errSQLScriptInvalid)
	}
	if strings.IndexByte(content, 0) >= 0 {
		return "", "", "", fmt.Errorf("%w: SQL 内容包含二进制空字节", errSQLScriptInvalid)
	}
	return name, dbName, content, nil
}

// List 返回指定数据库连接下的全部已保存 SQL 脚本（按更新时间倒序）。
func (s *SQLScriptStore) List(ctx context.Context, serverID, connID string) ([]SQLScript, error) {
	if s == nil || s.db == nil || s.db.ReadDB() == nil {
		return []SQLScript{}, nil
	}
	rows, err := s.db.ReadDB().QueryContext(ctx, `
		SELECT id, server_id, conn_id, database_name, name, content, created_at, updated_at
		FROM db_sql_scripts
		WHERE server_id = ? AND conn_id = ?
		ORDER BY updated_at DESC
	`, serverID, connID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]SQLScript, 0)
	for rows.Next() {
		var item SQLScript
		if err := rows.Scan(
			&item.ID, &item.ServerID, &item.ConnID, &item.Database,
			&item.Name, &item.Content, &item.CreatedAt, &item.UpdatedAt,
		); err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

// Create 新增一条 SQL 脚本。
func (s *SQLScriptStore) Create(ctx context.Context, serverID, connID string, in SQLScriptInput) (SQLScript, error) {
	if s == nil || s.db == nil || s.db.WriteDB() == nil {
		return SQLScript{}, db.ErrReadOnly
	}
	name, dbName, content, err := validateSQLScriptInput(in)
	if err != nil {
		return SQLScript{}, err
	}
	tx, err := s.db.WriteDB().BeginTx(ctx, nil)
	if err != nil {
		return SQLScript{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var count int
	if err := tx.QueryRowContext(ctx, `
		SELECT COUNT(1) FROM db_sql_scripts WHERE server_id = ? AND conn_id = ?
	`, serverID, connID).Scan(&count); err != nil {
		return SQLScript{}, err
	}
	if count >= maxSQLScriptsPerConn {
		return SQLScript{}, fmt.Errorf("%w: 当前连接最多保存 %d 条 SQL 脚本", errSQLScriptInvalid, maxSQLScriptsPerConn)
	}

	now := nowSQLTimestamp()
	item := SQLScript{
		ID:        newSQLRecordID("sql"),
		ServerID:  serverID,
		ConnID:    connID,
		Database:  dbName,
		Name:      name,
		Content:   content,
		CreatedAt: now,
		UpdatedAt: now,
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO db_sql_scripts(id, server_id, conn_id, database_name, name, content, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	`, item.ID, item.ServerID, item.ConnID, item.Database, item.Name, item.Content, item.CreatedAt, item.UpdatedAt); err != nil {
		return SQLScript{}, err
	}
	if err := tx.Commit(); err != nil {
		return SQLScript{}, err
	}
	return item, nil
}

// Update 覆盖更新已有 SQL 脚本的名称、归属库与内容。
func (s *SQLScriptStore) Update(ctx context.Context, serverID, connID, scriptID string, in SQLScriptInput) (SQLScript, error) {
	if s == nil || s.db == nil || s.db.WriteDB() == nil {
		return SQLScript{}, db.ErrReadOnly
	}
	scriptID = strings.TrimSpace(scriptID)
	if scriptID == "" {
		return SQLScript{}, errSQLScriptNotFound
	}
	name, dbName, content, err := validateSQLScriptInput(in)
	if err != nil {
		return SQLScript{}, err
	}

	tx, err := s.db.WriteDB().BeginTx(ctx, nil)
	if err != nil {
		return SQLScript{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var createdAt string
	err = tx.QueryRowContext(ctx, `
		SELECT created_at FROM db_sql_scripts WHERE id = ? AND server_id = ? AND conn_id = ?
	`, scriptID, serverID, connID).Scan(&createdAt)
	if errors.Is(err, sql.ErrNoRows) {
		return SQLScript{}, errSQLScriptNotFound
	}
	if err != nil {
		return SQLScript{}, err
	}

	now := nowSQLTimestamp()
	if _, err := tx.ExecContext(ctx, `
		UPDATE db_sql_scripts
		SET database_name = ?, name = ?, content = ?, updated_at = ?
		WHERE id = ? AND server_id = ? AND conn_id = ?
	`, dbName, name, content, now, scriptID, serverID, connID); err != nil {
		return SQLScript{}, err
	}
	if err := tx.Commit(); err != nil {
		return SQLScript{}, err
	}
	return SQLScript{
		ID:        scriptID,
		ServerID:  serverID,
		ConnID:    connID,
		Database:  dbName,
		Name:      name,
		Content:   content,
		CreatedAt: createdAt,
		UpdatedAt: now,
	}, nil
}

// Delete 删除指定的 SQL 脚本。
func (s *SQLScriptStore) Delete(ctx context.Context, serverID, connID, scriptID string) error {
	if s == nil || s.db == nil || s.db.WriteDB() == nil {
		return db.ErrReadOnly
	}
	res, err := s.db.WriteDB().ExecContext(ctx, `
		DELETE FROM db_sql_scripts WHERE id = ? AND server_id = ? AND conn_id = ?
	`, strings.TrimSpace(scriptID), serverID, connID)
	if err != nil {
		return err
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if affected == 0 {
		return errSQLScriptNotFound
	}
	return nil
}

// RecordHistory 记录一次成功的 SQL 执行，对连续重复语句自动去重并保留最近 50 条。
func (s *SQLScriptStore) RecordHistory(
	ctx context.Context,
	serverID, connID, databaseName, sqlText string,
	durationMs int64,
	statementCount int,
) error {
	if s == nil || s.db == nil || s.db.WriteDB() == nil {
		return nil
	}
	cleanSQL := strings.TrimSpace(strings.ReplaceAll(sqlText, "\r\n", "\n"))
	if cleanSQL == "" || !utf8.ValidString(cleanSQL) || strings.IndexByte(cleanSQL, 0) >= 0 {
		return nil
	}
	dbName := strings.TrimSpace(databaseName)
	if !utf8.ValidString(dbName) || strings.ContainsAny(dbName, "\x00\r\n") || utf8.RuneCountInString(dbName) > 128 {
		return nil
	}
	if sensitiveSQLHistoryRE.MatchString(cleanSQL) {
		return nil
	}
	if len(cleanSQL) > maxSQLHistoryBytes {
		limit := maxSQLHistoryBytes
		for limit > 0 && !utf8.RuneStart(cleanSQL[limit]) {
			limit--
		}
		cleanSQL = strings.TrimSpace(cleanSQL[:limit])
		if cleanSQL == "" {
			return nil
		}
	}
	if statementCount <= 0 {
		statementCount = 1
	}

	tx, err := s.db.WriteDB().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	now := nowSQLTimestamp()
	var lastID, lastDB, lastSQL string
	err = tx.QueryRowContext(ctx, `
		SELECT id, database_name, sql_text
		FROM db_sql_history
		WHERE server_id = ? AND conn_id = ?
		ORDER BY executed_at DESC
		LIMIT 1
	`, serverID, connID).Scan(&lastID, &lastDB, &lastSQL)
	if err == nil && lastDB == dbName && lastSQL == cleanSQL {
		if _, uErr := tx.ExecContext(ctx, `
			UPDATE db_sql_history
			SET duration_ms = ?, statement_count = ?, executed_at = ?
			WHERE id = ?
		`, durationMs, statementCount, now, lastID); uErr != nil {
			return uErr
		}
		return tx.Commit()
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}

	if _, err := tx.ExecContext(ctx, `
		INSERT INTO db_sql_history(id, server_id, conn_id, database_name, sql_text, duration_ms, statement_count, executed_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	`, newSQLRecordID("sqlh"), serverID, connID, dbName, cleanSQL, durationMs, statementCount, now); err != nil {
		return err
	}

	// 按连接维度裁剪超出上限的旧执行历史。
	if _, err := tx.ExecContext(ctx, `
		DELETE FROM db_sql_history
		WHERE server_id = ? AND conn_id = ? AND id NOT IN (
			SELECT id FROM db_sql_history
			WHERE server_id = ? AND conn_id = ?
			ORDER BY executed_at DESC
			LIMIT ?
		)
	`, serverID, connID, serverID, connID, maxSQLHistoryPerConn); err != nil {
		return err
	}
	return tx.Commit()
}

// ListHistory 返回指定数据库连接最近的 SQL 执行历史。
func (s *SQLScriptStore) ListHistory(ctx context.Context, serverID, connID string) ([]SQLHistoryEntry, error) {
	if s == nil || s.db == nil || s.db.ReadDB() == nil {
		return []SQLHistoryEntry{}, nil
	}
	rows, err := s.db.ReadDB().QueryContext(ctx, `
		SELECT id, server_id, conn_id, database_name, sql_text, duration_ms, statement_count, executed_at
		FROM db_sql_history
		WHERE server_id = ? AND conn_id = ?
		ORDER BY executed_at DESC
		LIMIT ?
	`, serverID, connID, maxSQLHistoryPerConn)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]SQLHistoryEntry, 0)
	for rows.Next() {
		var item SQLHistoryEntry
		if err := rows.Scan(
			&item.ID, &item.ServerID, &item.ConnID, &item.Database,
			&item.SQL, &item.DurationMs, &item.StatementCount, &item.ExecutedAt,
		); err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

// ClearHistory 清空指定数据库连接的 SQL 执行历史。
func (s *SQLScriptStore) ClearHistory(ctx context.Context, serverID, connID string) error {
	if s == nil || s.db == nil || s.db.WriteDB() == nil {
		return db.ErrReadOnly
	}
	_, err := s.db.WriteDB().ExecContext(ctx, `
		DELETE FROM db_sql_history WHERE server_id = ? AND conn_id = ?
	`, serverID, connID)
	return err
}

// ClearConn 删除数据库连接时同步清理其脚本与执行历史。
func (s *SQLScriptStore) ClearConn(ctx context.Context, serverID, connID string) error {
	if s == nil || s.db == nil || s.db.WriteDB() == nil {
		return nil
	}
	tx, err := s.db.WriteDB().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `DELETE FROM db_sql_scripts WHERE server_id = ? AND conn_id = ?`, serverID, connID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM db_sql_history WHERE server_id = ? AND conn_id = ?`, serverID, connID); err != nil {
		return err
	}
	return tx.Commit()
}

// ClearServer 删除主机时同步清理该主机下的全部 SQL 脚本与执行历史。
func (s *SQLScriptStore) ClearServer(ctx context.Context, serverID string) error {
	if s == nil || s.db == nil || s.db.WriteDB() == nil {
		return nil
	}
	tx, err := s.db.WriteDB().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `DELETE FROM db_sql_scripts WHERE server_id = ?`, serverID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM db_sql_history WHERE server_id = ?`, serverID); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Server) handleListDBSqlScripts(w http.ResponseWriter, r *http.Request) {
	serverID, connID, _, ok := s.requireMySQLConn(w, r)
	if !ok {
		return
	}
	if s.sqlScripts == nil {
		writeJSON(w, http.StatusOK, []SQLScript{})
		return
	}
	list, err := s.sqlScripts.List(r.Context(), serverID, connID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleCreateDBSqlScript(w http.ResponseWriter, r *http.Request) {
	serverID, connID, _, ok := s.requireMySQLConn(w, r)
	if !ok {
		return
	}
	if s.sqlScripts == nil {
		writeError(w, http.StatusServiceUnavailable, "本地脚本存储未初始化")
		return
	}
	var in SQLScriptInput
	if !decodeJSON(w, r, maxSQLScriptBytes+(64<<10), &in) {
		return
	}
	created, err := s.sqlScripts.Create(r.Context(), serverID, connID, in)
	if err != nil {
		if errors.Is(err, errSQLScriptInvalid) {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, created)
}

func (s *Server) handleUpdateDBSqlScript(w http.ResponseWriter, r *http.Request) {
	serverID, connID, _, ok := s.requireMySQLConn(w, r)
	if !ok {
		return
	}
	if s.sqlScripts == nil {
		writeError(w, http.StatusServiceUnavailable, "本地脚本存储未初始化")
		return
	}
	scriptID := strings.TrimSpace(r.PathValue("scriptId"))
	var in SQLScriptInput
	if !decodeJSON(w, r, maxSQLScriptBytes+(64<<10), &in) {
		return
	}
	updated, err := s.sqlScripts.Update(r.Context(), serverID, connID, scriptID, in)
	if err != nil {
		if errors.Is(err, errSQLScriptNotFound) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		if errors.Is(err, errSQLScriptInvalid) {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleDeleteDBSqlScript(w http.ResponseWriter, r *http.Request) {
	serverID, connID, _, ok := s.requireMySQLConn(w, r)
	if !ok {
		return
	}
	if s.sqlScripts == nil {
		writeError(w, http.StatusServiceUnavailable, "本地脚本存储未初始化")
		return
	}
	scriptID := strings.TrimSpace(r.PathValue("scriptId"))
	if err := s.sqlScripts.Delete(r.Context(), serverID, connID, scriptID); err != nil {
		if errors.Is(err, errSQLScriptNotFound) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleListDBSqlHistory(w http.ResponseWriter, r *http.Request) {
	serverID, connID, _, ok := s.requireMySQLConn(w, r)
	if !ok {
		return
	}
	if s.sqlScripts == nil {
		writeJSON(w, http.StatusOK, []SQLHistoryEntry{})
		return
	}
	list, err := s.sqlScripts.ListHistory(r.Context(), serverID, connID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleClearDBSqlHistory(w http.ResponseWriter, r *http.Request) {
	serverID, connID, _, ok := s.requireMySQLConn(w, r)
	if !ok {
		return
	}
	if s.sqlScripts == nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if err := s.sqlScripts.ClearHistory(r.Context(), serverID, connID); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
