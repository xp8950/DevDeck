// Package terminal 提供宿主机终端命令历史、自定义快捷命令片段存储与敏感命令过滤。
package terminal

import (
	"context"
	"regexp"
	"strings"
	"time"

	"devdeck/internal/db"
)

const (
	maxCommandLen       = 512
	maxHistoryPerServer = 300
	defaultListLimit    = 80
)

var (
	secretPatterns = []*regexp.Regexp{
		regexp.MustCompile(`(?i)(?:^|[^A-Za-z0-9])(?:[A-Za-z0-9_]*[_-])?(?:password|passwd|pwd|secret|token|(?:api|access|private|secret|signing|encryption|master|app|ssh|jwt|lbs)[_-]?key|passphrase|authorization|cookie|set-cookie|session(?:id)?)\s*[:=]`),
		regexp.MustCompile(`(?i)(?:^|[^A-Za-z0-9_])(?:pg|mysql|redis|db|admin|root|user|api|auth|access|refresh|client|proxy)?(?:password|passwd|pwd|pass|secret|token|apikey)\s*[:=]`),
		regexp.MustCompile(`(?i)(?:^|[^A-Za-z0-9_])(?:[A-Za-z0-9_]*[_-])?(?:pass|auth)\s*[:=]`),
		regexp.MustCompile(`(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}`),
		regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b`),
		regexp.MustCompile(`\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|npm_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|LTAI[A-Za-z0-9]{12,})\b`),
		regexp.MustCompile(`(?i)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----`),
		regexp.MustCompile(`[a-zA-Z][a-zA-Z0-9+.-]*://[^:\s/@]+:[^@\s/]+@`),
		regexp.MustCompile(`(?i)(?:echo|printf)\s+[^\n|]*\|\s*docker\s+login\b`),
		regexp.MustCompile(`(?i)\bdocker\s+login\b[^\n;|&]*(?:\s-p\s*|\s--password(?:=|\s+))`),
		regexp.MustCompile(`(?i)\b(?:mysql|mysqldump|mariadb|mariadb-dump)\b[^\n;|&]*(?:\s(?-i:-p)\S|\s--password(?:=|\s+))`),
		regexp.MustCompile(`(?i)\bredis-cli\b[^\n;|&]*(?:\s-a\s+|\s--pass(?:=|\s+))`),
		regexp.MustCompile(`(?i)\bcurl\b[^\n;|&]*(?:\s(?-i:-[uU])\s*|\s--(?:user|proxy-user|oauth2-bearer)(?:=|\s+))`),
		regexp.MustCompile(`(?i)\b(?:wget\b[^\n;|&]*\s--password(?:\s+|=)|aws\s+configure\s+set\s+aws_secret_access_key\s+)`),
		regexp.MustCompile(`(?i)\bsshpass\b`),
	}
)

// HistoryEntry 表示单条持久化的终端历史命令。
type HistoryEntry struct {
	Command    string `json:"command"`
	UseCount   int    `json:"useCount"`
	LastUsedAt string `json:"lastUsedAt"`
}

// ShouldSkipHistory 判断命令是否应被历史记录忽略（空行、前导空格、过长或含敏感凭据）。
func ShouldSkipHistory(raw string) bool {
	if raw == "" || strings.HasPrefix(raw, " ") || strings.HasPrefix(raw, "\t") {
		return true
	}
	if strings.ContainsAny(raw, "\x00\r\n") {
		return true
	}
	cmd := strings.TrimSpace(raw)
	if len(cmd) < 2 || len(cmd) > maxCommandLen {
		return true
	}
	for _, re := range secretPatterns {
		if re.MatchString(cmd) {
			return true
		}
	}
	return false
}

// HistoryStore 按主机维度持久化终端命令历史，供实时命令补全使用。
type HistoryStore struct {
	db *db.DB
}

// NewHistoryStore 创建基于 SQLite 的终端历史存储。
func NewHistoryStore(database *db.DB) *HistoryStore {
	return &HistoryStore{db: database}
}

func nowUTC() string {
	return time.Now().UTC().Format("2006-01-02T15:04:05.000000000Z")
}

// Record 记录一条非敏感命令并按主机维护使用次数与最大条数上限。
func (s *HistoryStore) Record(ctx context.Context, serverID, rawCmd string) (bool, error) {
	if s == nil || s.db == nil {
		return false, nil
	}
	if s.db.WriteDB() == nil {
		return false, db.ErrReadOnly
	}
	if serverID == "" {
		return false, nil
	}
	if ShouldSkipHistory(rawCmd) {
		return false, nil
	}
	cmd := strings.TrimSpace(rawCmd)
	now := nowUTC()

	tx, err := s.db.WriteDB().BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `
		INSERT INTO terminal_history(server_id, command, use_count, last_used_at)
		VALUES (?, ?, 1, ?)
		ON CONFLICT(server_id, command) DO UPDATE SET
			use_count = use_count + 1,
			last_used_at = excluded.last_used_at
	`, serverID, cmd, now); err != nil {
		return false, err
	}

	if _, err := tx.ExecContext(ctx, `
		DELETE FROM terminal_history
		WHERE server_id = ? AND id NOT IN (
			SELECT id FROM terminal_history
			WHERE server_id = ?
			ORDER BY last_used_at DESC, id DESC
			LIMIT ?
		)
	`, serverID, serverID, maxHistoryPerServer); err != nil {
		return false, err
	}

	if err := tx.Commit(); err != nil {
		return false, err
	}
	return true, nil
}

// List 返回指定主机的命令历史，优先按使用频次和最近使用时间排序。
func (s *HistoryStore) List(ctx context.Context, serverID, query string, limit int) ([]HistoryEntry, error) {
	if s == nil || s.db == nil || s.db.ReadDB() == nil || serverID == "" {
		return []HistoryEntry{}, nil
	}
	if limit <= 0 {
		limit = defaultListLimit
	}
	if limit > maxHistoryPerServer {
		limit = maxHistoryPerServer
	}
	q := strings.ToLower(strings.TrimSpace(query))

	var (
		rows interface {
			Next() bool
			Scan(...any) error
			Err() error
			Close() error
		}
		err error
	)
	if q == "" {
		rows, err = s.db.ReadDB().QueryContext(ctx, `
			SELECT command, use_count, last_used_at
			FROM terminal_history
			WHERE server_id = ?
			ORDER BY use_count DESC, last_used_at DESC
			LIMIT ?
		`, serverID, limit)
	} else {
		like := "%" + escapeLike(q) + "%"
		rows, err = s.db.ReadDB().QueryContext(ctx, `
			SELECT command, use_count, last_used_at
			FROM terminal_history
			WHERE server_id = ? AND LOWER(command) LIKE ? ESCAPE '\'
			ORDER BY use_count DESC, last_used_at DESC
			LIMIT ?
		`, serverID, like, limit)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]HistoryEntry, 0)
	for rows.Next() {
		var e HistoryEntry
		if err := rows.Scan(&e.Command, &e.UseCount, &e.LastUsedAt); err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// Delete 删除指定主机的单条历史命令。
func (s *HistoryStore) Delete(ctx context.Context, serverID, command string) error {
	if s == nil || s.db == nil {
		return nil
	}
	if s.db.WriteDB() == nil {
		return db.ErrReadOnly
	}
	_, err := s.db.WriteDB().ExecContext(ctx, `
		DELETE FROM terminal_history WHERE server_id = ? AND command = ?
	`, serverID, strings.TrimSpace(command))
	return err
}

// Clear 清空指定主机的全部命令历史。
func (s *HistoryStore) Clear(ctx context.Context, serverID string) error {
	if s == nil || s.db == nil {
		return nil
	}
	if s.db.WriteDB() == nil {
		return db.ErrReadOnly
	}
	_, err := s.db.WriteDB().ExecContext(ctx, `
		DELETE FROM terminal_history WHERE server_id = ?
	`, serverID)
	return err
}

// PurgeSensitive 清理历史上误入库的敏感命令（例如旧版本规则未覆盖的 *_AUTH=）。
func (s *HistoryStore) PurgeSensitive(ctx context.Context) (int, error) {
	if s == nil || s.db == nil {
		return 0, nil
	}
	if s.db.WriteDB() == nil {
		return 0, db.ErrReadOnly
	}
	rows, err := s.db.ReadDB().QueryContext(ctx, `SELECT id, command FROM terminal_history`)
	if err != nil {
		return 0, err
	}
	var toDelete []int64
	for rows.Next() {
		var (
			id  int64
			cmd string
		)
		if err := rows.Scan(&id, &cmd); err != nil {
			_ = rows.Close()
			return 0, err
		}
		if ShouldSkipHistory(cmd) {
			toDelete = append(toDelete, id)
		}
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return 0, err
	}
	_ = rows.Close()

	if len(toDelete) == 0 {
		return 0, nil
	}
	tx, err := s.db.WriteDB().BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()
	stmt, err := tx.PrepareContext(ctx, `DELETE FROM terminal_history WHERE id = ?`)
	if err != nil {
		return 0, err
	}
	defer func() { _ = stmt.Close() }()
	for _, id := range toDelete {
		if _, err := stmt.ExecContext(ctx, id); err != nil {
			return 0, err
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return len(toDelete), nil
}

func escapeLike(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return r.Replace(s)
}
