package api

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"path"
	"strings"
	"time"
	"unicode/utf8"

	"devdeck/internal/db"
	"devdeck/internal/docker"
)

const (
	maxBookmarksPerServer = 30
	maxBookmarkLabelLen   = 40
	maxBookmarkPathLen    = 512
)

var (
	errBookmarkNotFound = errors.New("书签不存在")
	errBookmarkInvalid  = errors.New("书签参数无效")
)

// FileBookmark 表示某个远程 SSH 主机在 SFTP 文件管理中置顶的常用目录书签。
type FileBookmark struct {
	ID        string `json:"id"`
	ServerID  string `json:"serverId"`
	Label     string `json:"label"`
	Path      string `json:"path"`
	CreatedAt string `json:"createdAt"`
}

// BookmarkStore 基于 SQLite 按主机持久化 SFTP 目录书签。
type BookmarkStore struct {
	db *db.DB
}

func newBookmarkStore(database *db.DB) *BookmarkStore {
	return &BookmarkStore{db: database}
}

func normalizeBookmarkPath(raw string) (string, error) {
	if strings.TrimSpace(raw) == "" {
		return "", fmt.Errorf("%w: 路径不能为空", errBookmarkInvalid)
	}
	if strings.ContainsAny(raw, "\x00\r\n") {
		return "", fmt.Errorf("%w: 路径包含非法控制字符", errBookmarkInvalid)
	}
	if !strings.HasPrefix(raw, "/") {
		return "", fmt.Errorf("%w: 书签路径须为绝对路径（以 / 开头）", errBookmarkInvalid)
	}
	cleaned := path.Clean(raw)
	if len(cleaned) > maxBookmarkPathLen {
		return "", fmt.Errorf("%w: 路径长度不能超过 %d 字节", errBookmarkInvalid, maxBookmarkPathLen)
	}
	return cleaned, nil
}

func normalizeBookmarkLabel(raw, cleanedPath string) (string, error) {
	label := strings.TrimSpace(raw)
	autoDerived := false
	if label == "" {
		autoDerived = true
		if cleanedPath == "/" {
			label = "/"
		} else {
			label = path.Base(cleanedPath)
		}
	}
	if strings.ContainsAny(label, "\x00\r\n") {
		return "", fmt.Errorf("%w: 书签名称不能包含控制字符", errBookmarkInvalid)
	}
	if utf8.RuneCountInString(label) > maxBookmarkLabelLen {
		if autoDerived {
			runes := []rune(label)
			label = string(runes[:maxBookmarkLabelLen])
		} else {
			return "", fmt.Errorf("%w: 书签名称不能超过 %d 个字符", errBookmarkInvalid, maxBookmarkLabelLen)
		}
	}
	return label, nil
}

func newBookmarkID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return "fbm-" + hex.EncodeToString(b[:])
}

func bookmarkNowUTC() string {
	return time.Now().UTC().Format("2006-01-02T15:04:05.000000000Z")
}

// List 返回指定远程 SSH 主机的所有置顶目录书签。
func (s *BookmarkStore) List(ctx context.Context, serverID string) ([]FileBookmark, error) {
	if s == nil || s.db == nil || s.db.ReadDB() == nil || serverID == "" {
		return []FileBookmark{}, nil
	}
	rows, err := s.db.ReadDB().QueryContext(ctx, `
		SELECT id, server_id, label, path, created_at
		FROM file_bookmarks
		WHERE server_id = ?
		ORDER BY created_at ASC
	`, serverID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]FileBookmark, 0)
	for rows.Next() {
		var bm FileBookmark
		if err := rows.Scan(&bm.ID, &bm.ServerID, &bm.Label, &bm.Path, &bm.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, bm)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// Add 新增或幂等更新指定主机上的目录书签。
func (s *BookmarkStore) Add(ctx context.Context, serverID, rawPath, rawLabel string) (FileBookmark, error) {
	if s == nil || s.db == nil || s.db.WriteDB() == nil {
		return FileBookmark{}, db.ErrReadOnly
	}
	if serverID == "" || serverID == docker.LocalServerID {
		return FileBookmark{}, fmt.Errorf("%w: 仅远程 SSH 主机支持目录书签", errBookmarkInvalid)
	}
	cleaned, err := normalizeBookmarkPath(rawPath)
	if err != nil {
		return FileBookmark{}, err
	}
	label, err := normalizeBookmarkLabel(rawLabel, cleaned)
	if err != nil {
		return FileBookmark{}, err
	}

	tx, err := s.db.WriteDB().BeginTx(ctx, nil)
	if err != nil {
		return FileBookmark{}, err
	}
	defer func() { _ = tx.Rollback() }()

	// 检查是否已存在同路径书签；不存在时校验每台主机上限。
	var existingID string
	err = tx.QueryRowContext(ctx, `
		SELECT id FROM file_bookmarks WHERE server_id = ? AND path = ?
	`, serverID, cleaned).Scan(&existingID)
	if errors.Is(err, sql.ErrNoRows) {
		var count int
		if cErr := tx.QueryRowContext(ctx, `
			SELECT COUNT(1) FROM file_bookmarks WHERE server_id = ?
		`, serverID).Scan(&count); cErr != nil {
			return FileBookmark{}, cErr
		}
		if count >= maxBookmarksPerServer {
			return FileBookmark{}, fmt.Errorf("%w: 单台主机最多置顶 %d 个常用目录", errBookmarkInvalid, maxBookmarksPerServer)
		}
	} else if err != nil {
		return FileBookmark{}, err
	}

	now := bookmarkNowUTC()
	id := newBookmarkID()
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO file_bookmarks(id, server_id, label, path, created_at)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(server_id, path) DO UPDATE SET label = excluded.label
	`, id, serverID, label, cleaned, now); err != nil {
		return FileBookmark{}, err
	}

	var out FileBookmark
	if err := tx.QueryRowContext(ctx, `
		SELECT id, server_id, label, path, created_at
		FROM file_bookmarks
		WHERE server_id = ? AND path = ?
	`, serverID, cleaned).Scan(&out.ID, &out.ServerID, &out.Label, &out.Path, &out.CreatedAt); err != nil {
		return FileBookmark{}, err
	}
	if err := tx.Commit(); err != nil {
		return FileBookmark{}, err
	}
	return out, nil
}

// Delete 删除指定主机上的单条书签。
func (s *BookmarkStore) Delete(ctx context.Context, serverID, bookmarkID string) error {
	if s == nil || s.db == nil || s.db.WriteDB() == nil {
		return db.ErrReadOnly
	}
	res, err := s.db.WriteDB().ExecContext(ctx, `
		DELETE FROM file_bookmarks WHERE server_id = ? AND id = ?
	`, serverID, strings.TrimSpace(bookmarkID))
	if err != nil {
		return err
	}
	aff, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if aff == 0 {
		return errBookmarkNotFound
	}
	return nil
}

// ClearServer 删除指定主机的所有书签（主机删除时清理）。
func (s *BookmarkStore) ClearServer(ctx context.Context, serverID string) error {
	if s == nil || s.db == nil || s.db.WriteDB() == nil || serverID == "" {
		return nil
	}
	_, err := s.db.WriteDB().ExecContext(ctx, `DELETE FROM file_bookmarks WHERE server_id = ?`, serverID)
	return err
}

func (s *Server) requireRemoteServerForBookmark(w http.ResponseWriter, id string) bool {
	if id == "" || id == docker.LocalServerID {
		writeErrorCode(w, http.StatusBadRequest, docker.ErrSFTPUnsupported.Error(), "sftp_unsupported")
		return false
	}
	if !s.store.Exists(id) {
		writeError(w, http.StatusNotFound, "主机不存在")
		return false
	}
	return true
}

func (s *Server) handleListFileBookmarks(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !s.requireRemoteServerForBookmark(w, id) {
		return
	}
	if s.fileBookmarks == nil {
		writeJSON(w, http.StatusOK, []FileBookmark{})
		return
	}
	list, err := s.fileBookmarks.List(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleAddFileBookmark(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !s.requireRemoteServerForBookmark(w, id) {
		return
	}
	var body struct {
		Path  string `json:"path"`
		Label string `json:"label"`
	}
	if !decodeJSON(w, r, 32<<10, &body) {
		return
	}
	if s.fileBookmarks == nil {
		writeError(w, http.StatusServiceUnavailable, "数据库尚未就绪")
		return
	}
	bm, err := s.fileBookmarks.Add(r.Context(), id, body.Path, body.Label)
	if err != nil {
		switch {
		case errors.Is(err, errBookmarkInvalid):
			writeError(w, http.StatusBadRequest, err.Error())
		case errors.Is(err, db.ErrReadOnly):
			writeError(w, http.StatusForbidden, "当前数据库处于只读模式")
		default:
			writeError(w, http.StatusInternalServerError, err.Error())
		}
		return
	}
	writeJSON(w, http.StatusCreated, bm)
}

func (s *Server) handleDeleteFileBookmark(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	bid := r.PathValue("bid")
	if !s.requireRemoteServerForBookmark(w, id) {
		return
	}
	if s.fileBookmarks == nil {
		writeError(w, http.StatusServiceUnavailable, "数据库尚未就绪")
		return
	}
	if err := s.fileBookmarks.Delete(r.Context(), id, bid); err != nil {
		switch {
		case errors.Is(err, errBookmarkNotFound):
			writeError(w, http.StatusNotFound, err.Error())
		case errors.Is(err, db.ErrReadOnly):
			writeError(w, http.StatusForbidden, "当前数据库处于只读模式")
		default:
			writeError(w, http.StatusInternalServerError, err.Error())
		}
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
