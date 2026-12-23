package terminal

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"devdeck/internal/db"
)

const (
	maxSnippetsTotal  = 100
	maxSnippetNameLen = 40
	maxSnippetCmdLen  = 1024
)

var (
	// ErrSnippetNotFound 表示指定的自定义快捷命令片段不存在。
	ErrSnippetNotFound = errors.New("快捷命令不存在")
	// ErrSnippetInvalid 表示快捷命令入参不合法或超出上限。
	ErrSnippetInvalid = errors.New("快捷命令参数无效")
)

// Snippet 表示一条用户自定义的终端快捷命令片段。
type Snippet struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Command   string `json:"command"`
	Scope     string `json:"scope"`
	AutoRun   bool   `json:"autoRun"`
	SortOrder int    `json:"sortOrder"`
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
}

// SnippetInput 描述创建或更新快捷命令片段的入参。
type SnippetInput struct {
	Name    string `json:"name"`
	Command string `json:"command"`
	Scope   string `json:"scope"`
	AutoRun bool   `json:"autoRun"`
}

// SnippetStore 基于 SQLite 持久化全局自定义终端快捷命令片段。
type SnippetStore struct {
	db *db.DB
}

// NewSnippetStore 创建自定义终端快捷命令存储。
func NewSnippetStore(database *db.DB) *SnippetStore {
	return &SnippetStore{db: database}
}

func validateSnippetInput(in SnippetInput) (name, cmd, scope string, err error) {
	name = strings.TrimSpace(in.Name)
	// 仅裁剪前导空白，保留尾随空格以支持“仅填充”前缀命令（如 "docker logs -f "）。
	cmd = strings.TrimLeft(in.Command, " \t")
	scope = strings.TrimSpace(in.Scope)
	if scope == "" {
		scope = "all"
	}
	if name == "" {
		return "", "", "", fmt.Errorf("%w: 名称不能为空", ErrSnippetInvalid)
	}
	if utf8.RuneCountInString(name) > maxSnippetNameLen {
		return "", "", "", fmt.Errorf("%w: 名称不能超过 %d 个字符", ErrSnippetInvalid, maxSnippetNameLen)
	}
	if strings.ContainsAny(name, "\x00\r\n") {
		return "", "", "", fmt.Errorf("%w: 名称不能包含控制字符", ErrSnippetInvalid)
	}
	if strings.TrimSpace(cmd) == "" {
		return "", "", "", fmt.Errorf("%w: 命令内容不能为空", ErrSnippetInvalid)
	}
	if len(cmd) > maxSnippetCmdLen {
		return "", "", "", fmt.Errorf("%w: 命令长度不能超过 %d 字节", ErrSnippetInvalid, maxSnippetCmdLen)
	}
	if strings.ContainsAny(cmd, "\x00\r\n") {
		return "", "", "", fmt.Errorf("%w: 命令不能包含换行或空字节", ErrSnippetInvalid)
	}
	switch scope {
	case "host", "container", "all":
	default:
		return "", "", "", fmt.Errorf("%w: 作用域须为 host、container 或 all", ErrSnippetInvalid)
	}
	return name, cmd, scope, nil
}

func newSnippetID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return "snp-" + hex.EncodeToString(b[:])
}

func boolToInt(v bool) int {
	if v {
		return 1
	}
	return 0
}

// List 返回指定作用域的自定义快捷命令（scope 为 host/container 时同时包含 all；为空或 all 时返回全部记录）。
func (s *SnippetStore) List(ctx context.Context, scope string) ([]Snippet, error) {
	if s == nil || s.db == nil || s.db.ReadDB() == nil {
		return []Snippet{}, nil
	}
	var (
		rows *sql.Rows
		err  error
	)
	switch strings.TrimSpace(scope) {
	case "host", "container":
		rows, err = s.db.ReadDB().QueryContext(ctx, `
			SELECT id, name, command, scope, auto_run, sort_order, created_at, updated_at
			FROM terminal_snippets
			WHERE scope = ? OR scope = 'all'
			ORDER BY sort_order ASC, created_at ASC
		`, strings.TrimSpace(scope))
	case "", "all":
		rows, err = s.db.ReadDB().QueryContext(ctx, `
			SELECT id, name, command, scope, auto_run, sort_order, created_at, updated_at
			FROM terminal_snippets
			ORDER BY sort_order ASC, created_at ASC
		`)
	default:
		return nil, fmt.Errorf("%w: 不支持的 scope: %s", ErrSnippetInvalid, scope)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]Snippet, 0)
	for rows.Next() {
		var (
			item    Snippet
			autoInt int
		)
		if err := rows.Scan(
			&item.ID,
			&item.Name,
			&item.Command,
			&item.Scope,
			&autoInt,
			&item.SortOrder,
			&item.CreatedAt,
			&item.UpdatedAt,
		); err != nil {
			return nil, err
		}
		item.AutoRun = autoInt != 0
		out = append(out, item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// Create 新增一条自定义快捷命令片段（单事务保证上限与递增 sort_order）。
func (s *SnippetStore) Create(ctx context.Context, in SnippetInput) (Snippet, error) {
	if s == nil || s.db == nil || s.db.WriteDB() == nil {
		return Snippet{}, db.ErrReadOnly
	}
	name, cmd, scope, err := validateSnippetInput(in)
	if err != nil {
		return Snippet{}, err
	}
	tx, err := s.db.WriteDB().BeginTx(ctx, nil)
	if err != nil {
		return Snippet{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var count, maxSort int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(1), COALESCE(MAX(sort_order), -1) FROM terminal_snippets`).Scan(&count, &maxSort); err != nil {
		return Snippet{}, err
	}
	if count >= maxSnippetsTotal {
		return Snippet{}, fmt.Errorf("%w: 最多保存 %d 条自定义快捷命令", ErrSnippetInvalid, maxSnippetsTotal)
	}
	now := nowUTC()
	item := Snippet{
		ID:        newSnippetID(),
		Name:      name,
		Command:   cmd,
		Scope:     scope,
		AutoRun:   in.AutoRun,
		SortOrder: maxSort + 1,
		CreatedAt: now,
		UpdatedAt: now,
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO terminal_snippets(id, name, command, scope, auto_run, sort_order, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	`, item.ID, item.Name, item.Command, item.Scope, boolToInt(item.AutoRun), item.SortOrder, item.CreatedAt, item.UpdatedAt); err != nil {
		return Snippet{}, err
	}
	if err := tx.Commit(); err != nil {
		return Snippet{}, err
	}
	return item, nil
}

// Update 更新指定 ID 的快捷命令片段（单事务防止并发删除导致回读 500）。
func (s *SnippetStore) Update(ctx context.Context, id string, in SnippetInput) (Snippet, error) {
	if s == nil || s.db == nil || s.db.WriteDB() == nil {
		return Snippet{}, db.ErrReadOnly
	}
	id = strings.TrimSpace(id)
	if id == "" {
		return Snippet{}, ErrSnippetNotFound
	}
	name, cmd, scope, err := validateSnippetInput(in)
	if err != nil {
		return Snippet{}, err
	}
	tx, err := s.db.WriteDB().BeginTx(ctx, nil)
	if err != nil {
		return Snippet{}, err
	}
	defer func() { _ = tx.Rollback() }()

	now := nowUTC()
	res, err := tx.ExecContext(ctx, `
		UPDATE terminal_snippets
		SET name = ?, command = ?, scope = ?, auto_run = ?, updated_at = ?
		WHERE id = ?
	`, name, cmd, scope, boolToInt(in.AutoRun), now, id)
	if err != nil {
		return Snippet{}, err
	}
	aff, err := res.RowsAffected()
	if err != nil {
		return Snippet{}, err
	}
	if aff == 0 {
		return Snippet{}, ErrSnippetNotFound
	}
	var (
		out     Snippet
		autoInt int
	)
	if err := tx.QueryRowContext(ctx, `
		SELECT id, name, command, scope, auto_run, sort_order, created_at, updated_at
		FROM terminal_snippets WHERE id = ?
	`, id).Scan(&out.ID, &out.Name, &out.Command, &out.Scope, &autoInt, &out.SortOrder, &out.CreatedAt, &out.UpdatedAt); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Snippet{}, ErrSnippetNotFound
		}
		return Snippet{}, err
	}
	if err := tx.Commit(); err != nil {
		return Snippet{}, err
	}
	out.AutoRun = autoInt != 0
	return out, nil
}

// Delete 删除指定 ID 的快捷命令片段。
func (s *SnippetStore) Delete(ctx context.Context, id string) error {
	if s == nil || s.db == nil || s.db.WriteDB() == nil {
		return db.ErrReadOnly
	}
	res, err := s.db.WriteDB().ExecContext(ctx, `DELETE FROM terminal_snippets WHERE id = ?`, strings.TrimSpace(id))
	if err != nil {
		return err
	}
	aff, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if aff == 0 {
		return ErrSnippetNotFound
	}
	return nil
}
