package api

import (
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
	"time"

	"devdeck/internal/docker"
	"devdeck/internal/store"
)

func (s *Server) registerFileRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/servers/{id}/files", s.handleFileList)
	mux.HandleFunc("GET /api/servers/{id}/files/download", s.handleFileDownload)
	mux.HandleFunc("GET /api/servers/{id}/files/archive", s.handleFileArchiveDownload)
	mux.HandleFunc("POST /api/servers/{id}/files/compress", s.handleFileCompress)
	mux.HandleFunc("POST /api/servers/{id}/files/extract", s.handleFileExtract)
	mux.HandleFunc("GET /api/servers/{id}/files/read", s.handleFileRead)
	mux.HandleFunc("PUT /api/servers/{id}/files/write", s.handleFileWrite)
	mux.HandleFunc("POST /api/servers/{id}/files/upload", s.handleFileUpload)
	mux.HandleFunc("POST /api/servers/{id}/files/mkdir", s.handleFileMkdir)
	mux.HandleFunc("POST /api/servers/{id}/files/rename", s.handleFileRename)
	mux.HandleFunc("POST /api/servers/{id}/files/chmod", s.handleFileChmod)
	mux.HandleFunc("POST /api/servers/{id}/files/delete", s.handleFileDeleteBatch)
	mux.HandleFunc("DELETE /api/servers/{id}/files", s.handleFileDelete)
	mux.HandleFunc("GET /api/servers/{id}/files/bookmarks", s.handleListFileBookmarks)
	mux.HandleFunc("POST /api/servers/{id}/files/bookmarks", s.handleAddFileBookmark)
	mux.HandleFunc("DELETE /api/servers/{id}/files/bookmarks/{bid}", s.handleDeleteFileBookmark)
}

func (s *Server) writeSFTPError(w http.ResponseWriter, serverID string, c *docker.Client, err error) {
	var badInput *docker.BadInputError
	switch {
	case errors.Is(err, docker.ErrSFTPUnsupported):
		writeErrorCode(w, http.StatusBadRequest, err.Error(), "sftp_unsupported")
	case errors.As(err, &badInput):
		writeErrorCode(w, http.StatusBadRequest, badInput.Message, badInput.Code)
	case errors.Is(err, docker.ErrFileNotFound):
		writeError(w, http.StatusNotFound, err.Error())
	case errors.Is(err, docker.ErrFileExists):
		writeError(w, http.StatusConflict, err.Error())
	case errors.Is(err, docker.ErrPermissionDenied):
		writeError(w, http.StatusForbidden, err.Error())
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		writeError(w, http.StatusGatewayTimeout, "操作已取消或超时")
	default:
		s.maybeInvalidateClient(serverID, c, err)
		writeError(w, http.StatusBadGateway, err.Error())
	}
}

// withSFTPClient 解析目标 SSH 主机并校验 SFTP 可用性（本机引擎直接返回 400）。
func (s *Server) withSFTPClient(
	w http.ResponseWriter,
	r *http.Request,
	timeout time.Duration,
	fn func(ctx context.Context, c *docker.Client) error,
) {
	id := r.PathValue("id")
	if id == "" || id == docker.LocalServerID {
		writeErrorCode(w, http.StatusBadRequest, docker.ErrSFTPUnsupported.Error(), "sftp_unsupported")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), timeout)
	defer cancel()
	c, err := s.mgr.GetClient(ctx, id)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "主机不存在")
			return
		}
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	if !c.SupportsSFTP() {
		writeErrorCode(w, http.StatusBadRequest, docker.ErrSFTPUnsupported.Error(), "sftp_unsupported")
		return
	}
	if err := fn(ctx, c); err != nil {
		s.writeSFTPError(w, id, c, err)
	}
}

func (s *Server) handleFileList(w http.ResponseWriter, r *http.Request) {
	dirPath := r.URL.Query().Get("path")
	s.withSFTPClient(w, r, 30*time.Second, func(ctx context.Context, c *docker.Client) error {
		res, err := c.ListFiles(ctx, dirPath)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, res)
		return nil
	})
}

func (s *Server) handleFileDownload(w http.ResponseWriter, r *http.Request) {
	filePath := r.URL.Query().Get("path")
	if strings.TrimSpace(filePath) == "" {
		writeError(w, http.StatusBadRequest, "缺少文件路径参数 path")
		return
	}
	s.withSFTPClient(w, r, 30*time.Minute, func(ctx context.Context, c *docker.Client) error {
		rc, fi, resolved, err := c.OpenFileRead(ctx, filePath)
		if err != nil {
			return err
		}
		defer rc.Close()

		filename := path.Base(resolved)
		if filename == "" || filename == "/" || filename == "." {
			filename = "download"
		}
		cd := mime.FormatMediaType("attachment", map[string]string{"filename": filename})
		if cd == "" {
			cd = `attachment; filename="download"`
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Disposition", cd)
		if fi != nil && fi.Size() >= 0 {
			w.Header().Set("Content-Length", strconv.FormatInt(fi.Size(), 10))
		}
		tw := &trackingResponseWriter{ResponseWriter: w}
		if _, err := io.Copy(tw, rc); err != nil {
			if !tw.wrote {
				w.Header().Del("Content-Type")
				w.Header().Del("Cache-Control")
				w.Header().Del("Content-Disposition")
				w.Header().Del("Content-Length")
				return err
			}
			s.abortStreamedDownload(r, tw, r.PathValue("id"), c, fmt.Sprintf("SFTP 流式下载中断 (%s)", resolved), err)
		}
		return nil
	})
}

func (s *Server) handleFileArchiveDownload(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	singlePath := strings.TrimSpace(q.Get("path"))
	dir := strings.TrimSpace(q.Get("dir"))
	items := q["item"]

	if singlePath != "" && dir == "" && len(items) == 0 {
		cleaned := strings.TrimRight(singlePath, "/")
		if cleaned == "" || cleaned == "/" {
			writeError(w, http.StatusBadRequest, "不支持直接打包下载整个根目录 /")
			return
		}
		dir = path.Dir(cleaned)
		items = []string{path.Base(cleaned)}
	}
	if dir == "" || len(items) == 0 {
		writeError(w, http.StatusBadRequest, "缺少待打包目录 dir 或文件项 item")
		return
	}

	s.withSFTPClient(w, r, 60*time.Minute, func(ctx context.Context, c *docker.Client) error {
		filename, streamFn, err := c.PrepareArchiveDownload(ctx, dir, items)
		if err != nil {
			return err
		}
		cd := mime.FormatMediaType("attachment", map[string]string{"filename": filename})
		if cd == "" {
			cd = `attachment; filename="archive.tar.gz"`
		}
		w.Header().Set("Content-Type", "application/gzip")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Disposition", cd)

		tw := &trackingResponseWriter{ResponseWriter: w}
		if err := streamFn(tw); err != nil {
			if !tw.wrote {
				w.Header().Del("Content-Type")
				w.Header().Del("Cache-Control")
				w.Header().Del("Content-Disposition")
				return err
			}
			s.abortStreamedDownload(r, tw, r.PathValue("id"), c, fmt.Sprintf("流式打包下载中断 (%s)", dir), err)
		}
		return nil
	})
}

func (s *Server) handleFileCompress(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Dir         string   `json:"dir"`
		Names       []string `json:"names"`
		ArchiveName string   `json:"archiveName"`
		Overwrite   bool     `json:"overwrite"`
	}
	if !decodeJSON(w, r, 128<<10, &body) {
		return
	}
	if strings.TrimSpace(body.Dir) == "" {
		writeError(w, http.StatusBadRequest, "所在目录 dir 不能为空")
		return
	}
	s.withSFTPClient(w, r, 30*time.Minute, func(ctx context.Context, c *docker.Client) error {
		entry, err := c.CreateRemoteArchive(ctx, body.Dir, body.Names, body.ArchiveName, body.Overwrite)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusCreated, entry)
		return nil
	})
}

func (s *Server) handleFileExtract(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Path      string `json:"path"`
		TargetDir string `json:"targetDir"`
		Overwrite bool   `json:"overwrite"`
	}
	if !decodeJSON(w, r, 64<<10, &body) {
		return
	}
	if strings.TrimSpace(body.Path) == "" {
		writeError(w, http.StatusBadRequest, "压缩包路径 path 不能为空")
		return
	}
	s.withSFTPClient(w, r, 30*time.Minute, func(ctx context.Context, c *docker.Client) error {
		count, err := c.ExtractRemoteArchive(ctx, body.Path, body.TargetDir, body.Overwrite)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"status":    "ok",
			"extracted": count,
		})
		return nil
	})
}

func (s *Server) handleFileRead(w http.ResponseWriter, r *http.Request) {
	filePath := r.URL.Query().Get("path")
	if strings.TrimSpace(filePath) == "" {
		writeError(w, http.StatusBadRequest, "缺少文件路径参数 path")
		return
	}
	s.withSFTPClient(w, r, 30*time.Second, func(ctx context.Context, c *docker.Client) error {
		res, err := c.ReadTextFile(ctx, filePath, docker.MaxSFTPEditBytes)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, res)
		return nil
	})
}

func (s *Server) handleFileWrite(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Path    string `json:"path"`
		Content string `json:"content"`
		Backup  bool   `json:"backup"`
	}
	// JSON 封装比 2 MiB 纯文本更大，留出转义字符余量。
	if !decodeJSON(w, r, 6<<20, &body) {
		return
	}
	if strings.TrimSpace(body.Path) == "" {
		writeError(w, http.StatusBadRequest, "文件路径不能为空")
		return
	}
	s.withSFTPClient(w, r, 30*time.Second, func(ctx context.Context, c *docker.Client) error {
		res, err := c.WriteTextFile(ctx, body.Path, body.Content, body.Backup)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, res)
		return nil
	})
}

func (s *Server) handleFileUpload(w http.ResponseWriter, r *http.Request) {
	dir := r.URL.Query().Get("dir")
	relPath := r.URL.Query().Get("relPath")
	overwrite := queryBool(r, "overwrite")
	s.withSFTPClient(w, r, 30*time.Minute, func(ctx context.Context, c *docker.Client) error {
		mr, err := r.MultipartReader()
		if err != nil {
			return &docker.BadInputError{Message: "请求须为 multipart/form-data 文件上传格式"}
		}
		var uploaded []docker.FileEntry
		for {
			if err := ctx.Err(); err != nil {
				return err
			}
			part, err := mr.NextPart()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				return &docker.BadInputError{Message: "上传表单解析失败或连接已中断"}
			}
			if part.FormName() == "dir" && dir == "" {
				b, _ := io.ReadAll(io.LimitReader(part, 4096))
				dir = string(b)
				_ = part.Close()
				continue
			}
			if part.FormName() == "relPath" && relPath == "" {
				b, _ := io.ReadAll(io.LimitReader(part, 4096))
				relPath = string(b)
				_ = part.Close()
				continue
			}
			if part.FileName() == "" {
				_ = part.Close()
				continue
			}
			targetRel := part.FileName()
			if relPath != "" {
				if len(uploaded) > 0 {
					_ = part.Close()
					return &docker.BadInputError{Message: "指定 relPath 时单次请求仅支持上传单个文件"}
				}
				targetRel = relPath
			}
			pr := &trackingReader{r: part}
			entry, upErr := c.UploadFileStream(ctx, dir, targetRel, pr, overwrite)
			_ = part.Close()
			if upErr != nil {
				if pr.readErr != nil {
					return &docker.BadInputError{Message: "上传传输已中断"}
				}
				return upErr
			}
			uploaded = append(uploaded, entry)
		}
		if len(uploaded) == 0 {
			return &docker.BadInputError{Message: "未检测到待上传的文件内容"}
		}
		writeJSON(w, http.StatusCreated, map[string]any{"entries": uploaded})
		return nil
	})
}

func (s *Server) handleFileMkdir(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Path    string `json:"path"`
		Dir     string `json:"dir"`
		RelPath string `json:"relPath"`
	}
	if !decodeJSON(w, r, 64<<10, &body) {
		return
	}
	if body.RelPath != "" {
		if strings.TrimSpace(body.Dir) == "" {
			writeError(w, http.StatusBadRequest, "基准目录 dir 不能为空")
			return
		}
		s.withSFTPClient(w, r, 30*time.Second, func(ctx context.Context, c *docker.Client) error {
			if err := c.MakeUploadDir(ctx, body.Dir, body.RelPath); err != nil {
				return err
			}
			writeJSON(w, http.StatusCreated, map[string]string{
				"status":  "ok",
				"path":    path.Join(body.Dir, body.RelPath),
				"relPath": body.RelPath,
			})
			return nil
		})
		return
	}
	if strings.TrimSpace(body.Path) == "" {
		writeError(w, http.StatusBadRequest, "目录路径不能为空")
		return
	}
	s.withSFTPClient(w, r, 30*time.Second, func(ctx context.Context, c *docker.Client) error {
		if err := c.MakeDir(ctx, body.Path); err != nil {
			return err
		}
		writeJSON(w, http.StatusCreated, map[string]string{"status": "ok", "path": body.Path})
		return nil
	})
}

func (s *Server) handleFileRename(w http.ResponseWriter, r *http.Request) {
	var body struct {
		From string `json:"from"`
		To   string `json:"to"`
	}
	if !decodeJSON(w, r, 64<<10, &body) {
		return
	}
	if strings.TrimSpace(body.From) == "" || strings.TrimSpace(body.To) == "" {
		writeError(w, http.StatusBadRequest, "源路径与目标路径均不能为空")
		return
	}
	s.withSFTPClient(w, r, 30*time.Second, func(ctx context.Context, c *docker.Client) error {
		if err := c.RenameFile(ctx, body.From, body.To); err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "from": body.From, "to": body.To})
		return nil
	})
}

func (s *Server) handleFileChmod(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Path string `json:"path"`
		Mode string `json:"mode"`
	}
	if !decodeJSON(w, r, 64<<10, &body) {
		return
	}
	if strings.TrimSpace(body.Path) == "" || strings.TrimSpace(body.Mode) == "" {
		writeError(w, http.StatusBadRequest, "文件路径与权限值均不能为空")
		return
	}
	s.withSFTPClient(w, r, 30*time.Second, func(ctx context.Context, c *docker.Client) error {
		entry, err := c.ChmodFile(ctx, body.Path, body.Mode)
		if err != nil {
			return err
		}
		writeJSON(w, http.StatusOK, entry)
		return nil
	})
}

func (s *Server) handleFileDelete(w http.ResponseWriter, r *http.Request) {
	rawTarget := r.URL.Query().Get("path")
	if strings.TrimSpace(rawTarget) == "" {
		writeError(w, http.StatusBadRequest, "缺少待删除路径参数 path")
		return
	}
	recursive := queryBool(r, "recursive")
	s.withSFTPClient(w, r, 30*time.Minute, func(ctx context.Context, c *docker.Client) error {
		if err := c.DeleteFile(ctx, rawTarget, recursive); err != nil {
			return err
		}
		w.WriteHeader(http.StatusNoContent)
		return nil
	})
}

func (s *Server) handleFileDeleteBatch(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Paths     []string `json:"paths"`
		Recursive bool     `json:"recursive"`
	}
	if !decodeJSON(w, r, 256<<10, &body) {
		return
	}
	if len(body.Paths) == 0 {
		writeError(w, http.StatusBadRequest, "请至少选择一个待删除路径")
		return
	}
	if len(body.Paths) > 500 {
		writeError(w, http.StatusBadRequest, "单次最多支持批量删除 500 项")
		return
	}
	serverID := r.PathValue("id")
	s.withSFTPClient(w, r, 30*time.Minute, func(ctx context.Context, c *docker.Client) error {
		res := docker.FileDeleteBatchResult{
			Deleted: make([]string, 0, len(body.Paths)),
			Failed:  make([]docker.FileDeleteFailure, 0),
		}
		seen := make(map[string]struct{}, len(body.Paths))
		for _, raw := range body.Paths {
			if strings.TrimSpace(raw) == "" {
				continue
			}
			dedupKey := raw
			if strings.HasPrefix(raw, "/") {
				dedupKey = path.Clean(raw)
			} else if raw != "~" {
				dedupKey = strings.TrimRight(raw, "/")
			}
			if _, dup := seen[dedupKey]; dup {
				continue
			}
			seen[dedupKey] = struct{}{}

			if err := ctx.Err(); err != nil {
				res.Failed = append(res.Failed, docker.FileDeleteFailure{
					Path:  dedupKey,
					Error: "操作已取消或超时",
				})
				continue
			}
			if err := c.DeleteFile(ctx, raw, body.Recursive); err != nil {
				if ctx.Err() == nil {
					s.maybeInvalidateClient(serverID, c, err)
				}
				var badInput *docker.BadInputError
				code := ""
				msg := friendlyError(err)
				if errors.As(err, &badInput) {
					code = badInput.Code
					msg = friendlyErrorMessage(badInput.Message)
				}
				res.Failed = append(res.Failed, docker.FileDeleteFailure{
					Path:  dedupKey,
					Error: msg,
					Code:  code,
				})
				continue
			}
			res.Deleted = append(res.Deleted, dedupKey)
		}
		writeJSON(w, http.StatusOK, res)
		return nil
	})
}

type trackingReader struct {
	r       io.Reader
	readErr error
}

func (tr *trackingReader) Read(p []byte) (int, error) {
	n, err := tr.r.Read(p)
	if err != nil && !errors.Is(err, io.EOF) && tr.readErr == nil {
		tr.readErr = err
	}
	return n, err
}
