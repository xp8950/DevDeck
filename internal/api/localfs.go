package api

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"devdeck/internal/docker"
	"devdeck/internal/store"
)

const (
	maxLocalUploadBatchFiles = 20000
	localUploadConcurrency   = 4
	unsafeLocalFSModeMask    = fs.ModeSymlink | fs.ModeIrregular
)

func isUnsafeLocalLinkOrIrregular(mode fs.FileMode) bool {
	return mode&unsafeLocalFSModeMask != 0
}

// LocalFSRoot 表示本机快速跳转目录（如桌面、下载、盘符）。
type LocalFSRoot struct {
	Label string `json:"label"`
	Path  string `json:"path"`
}

// LocalFSEntry 表示本机选择器中的单个文件或文件夹元数据（绝不包含文件内容）。
type LocalFSEntry struct {
	Name    string `json:"name"`
	Path    string `json:"path"`
	Size    int64  `json:"size"`
	ModTime string `json:"modTime"`
	IsDir   bool   `json:"isDir"`
}

func (s *Server) registerLocalFSRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/local/fs", s.handleLocalFSList)
	mux.HandleFunc("POST /api/servers/{id}/files/upload-local/check", s.handleLocalUploadCheck)
	mux.HandleFunc("POST /api/servers/{id}/files/upload-local/stream", s.handleLocalUploadStream)
}

func normalizeCompareLocalPath(p string) string {
	cleaned := filepath.Clean(p)
	if resolved, err := filepath.EvalSymlinks(cleaned); err == nil {
		cleaned = filepath.Clean(resolved)
	}
	if abs, err := filepath.Abs(cleaned); err == nil {
		cleaned = abs
	}
	if runtime.GOOS == "windows" {
		cleaned = strings.ToLower(cleaned)
	}
	return cleaned
}

func (s *Server) isProtectedDataDir(candidate string) bool {
	if strings.TrimSpace(s.runtime.DataDir) == "" {
		return false
	}
	target := normalizeCompareLocalPath(candidate)
	dataRoot := normalizeCompareLocalPath(s.runtime.DataDir)
	if target == dataRoot {
		return true
	}
	sep := string(filepath.Separator)
	if !strings.HasSuffix(dataRoot, sep) {
		dataRoot += sep
	}
	return strings.HasPrefix(target, dataRoot)
}

func discoverLocalRoots(dataDirCheck func(string) bool) []LocalFSRoot {
	var roots []LocalFSRoot
	seen := make(map[string]struct{})
	addRoot := func(label, p string) {
		if p == "" || dataDirCheck(p) {
			return
		}
		fi, err := os.Stat(p)
		if err != nil || !fi.IsDir() {
			return
		}
		clean := filepath.Clean(p)
		key := clean
		if runtime.GOOS == "windows" {
			key = strings.ToLower(clean)
		}
		if _, dup := seen[key]; dup {
			return
		}
		seen[key] = struct{}{}
		roots = append(roots, LocalFSRoot{Label: label, Path: clean})
	}

	if home, err := os.UserHomeDir(); err == nil && home != "" {
		addRoot("桌面", filepath.Join(home, "Desktop"))
		addRoot("下载", filepath.Join(home, "Downloads"))
		addRoot("文档", filepath.Join(home, "Documents"))
		addRoot("主目录", home)
	}

	if runtime.GOOS == "windows" {
		for ch := 'C'; ch <= 'Z'; ch++ {
			drive := fmt.Sprintf("%c:\\", ch)
			addRoot(fmt.Sprintf("%c:", ch), drive)
		}
	} else {
		addRoot("/", "/")
	}
	return roots
}

func defaultLocalStartDir(roots []LocalFSRoot) string {
	if len(roots) > 0 {
		return roots[0].Path
	}
	if wd, err := os.Getwd(); err == nil {
		return wd
	}
	return "."
}

func localParentDir(cleanDir string) string {
	parent := filepath.Dir(cleanDir)
	if parent == cleanDir {
		return ""
	}
	return parent
}

func (s *Server) handleLocalFSList(w http.ResponseWriter, r *http.Request) {
	roots := discoverLocalRoots(s.isProtectedDataDir)
	rawPath := strings.TrimSpace(r.URL.Query().Get("path"))
	if rawPath == "" {
		rawPath = defaultLocalStartDir(roots)
	}
	if strings.ContainsAny(rawPath, "\x00\r\n") {
		writeError(w, http.StatusBadRequest, "本机路径包含非法字符")
		return
	}
	absPath, err := filepath.Abs(filepath.Clean(rawPath))
	if err != nil {
		writeError(w, http.StatusBadRequest, "本机路径无效")
		return
	}
	// Windows 盘符如 "D:" 在 filepath.Clean 下可能变成 "D:."，补齐根斜杠
	if runtime.GOOS == "windows" && len(rawPath) == 2 && rawPath[1] == ':' {
		absPath = rawPath + `\`
	}
	if s.isProtectedDataDir(absPath) {
		writeError(w, http.StatusForbidden, "出于安全保护，禁止访问 DevDeck 凭据存储目录")
		return
	}

	fi, err := os.Lstat(absPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeError(w, http.StatusNotFound, "本机目录不存在")
			return
		}
		if errors.Is(err, os.ErrPermission) {
			writeError(w, http.StatusForbidden, "没有访问该本机目录的权限")
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if localParentDir(absPath) != "" && isUnsafeLocalLinkOrIrregular(fi.Mode()) {
		writeError(w, http.StatusForbidden, "不支持浏览本机符号链接或目录联接（Junction）")
		return
	}
	if !fi.IsDir() {
		writeError(w, http.StatusBadRequest, "目标本机路径不是文件夹")
		return
	}

	dirEntries, err := os.ReadDir(absPath)
	if err != nil {
		if errors.Is(err, os.ErrPermission) {
			writeError(w, http.StatusForbidden, "没有读取该本机目录的权限")
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	entries := make([]LocalFSEntry, 0, len(dirEntries))
	for _, de := range dirEntries {
		full := filepath.Join(absPath, de.Name())
		if s.isProtectedDataDir(full) {
			continue
		}
		// 跳过本机符号链接与 Windows NTFS Junction (ModeIrregular)，防止目录穿越或递归环路
		if isUnsafeLocalLinkOrIrregular(de.Type()) {
			continue
		}
		info, iErr := de.Info()
		if iErr != nil {
			continue
		}
		if isUnsafeLocalLinkOrIrregular(info.Mode()) {
			continue
		}
		if !info.IsDir() && !info.Mode().IsRegular() {
			continue
		}
		entries = append(entries, LocalFSEntry{
			Name:    de.Name(),
			Path:    full,
			Size:    info.Size(),
			ModTime: info.ModTime().UTC().Format(time.RFC3339),
			IsDir:   info.IsDir(),
		})
	}

	slices.SortFunc(entries, func(a, b LocalFSEntry) int {
		if a.IsDir != b.IsDir {
			if a.IsDir {
				return -1
			}
			return 1
		}
		if d := cmp.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name)); d != 0 {
			return d
		}
		return cmp.Compare(a.Name, b.Name)
	})

	writeJSON(w, http.StatusOK, map[string]any{
		"path":    absPath,
		"parent":  localParentDir(absPath),
		"roots":   roots,
		"entries": entries,
	})
}

type localUploadFilePlan struct {
	localPath string
	relPath   string
	size      int64
}

type localUploadPlan struct {
	topNames   []string
	files      []localUploadFilePlan
	emptyDirs  []string
	totalBytes int64
}

func (s *Server) buildLocalUploadPlan(ctx context.Context, rawPaths []string) (localUploadPlan, error) {
	if len(rawPaths) == 0 {
		return localUploadPlan{}, &docker.BadInputError{Message: "请至少选择一个本机文件或文件夹"}
	}
	if len(rawPaths) > 500 {
		return localUploadPlan{}, &docker.BadInputError{Message: "单次最多支持勾选 500 个顶层项"}
	}

	var plan localUploadPlan
	seenTopNames := make(map[string]struct{}, len(rawPaths))
	seenLocal := make(map[string]struct{}, len(rawPaths))

	var walkDir func(absDir, relPrefix string) (hadChildren bool, err error)
	walkDir = func(absDir, relPrefix string) (bool, error) {
		if err := ctx.Err(); err != nil {
			return false, err
		}
		if strings.Count(relPrefix, "/")+1 > 32 {
			return false, &docker.BadInputError{Message: fmt.Sprintf("目录 %s 嵌套层级超过 32 层上限", relPrefix)}
		}
		if s.isProtectedDataDir(absDir) {
			return false, &docker.BadInputError{Message: "禁止上传 DevDeck 凭据存储目录"}
		}
		items, err := os.ReadDir(absDir)
		if err != nil {
			return false, fmt.Errorf("读取本机目录 %s 失败: %w", relPrefix, err)
		}
		anyKept := false
		for _, item := range items {
			if isUnsafeLocalLinkOrIrregular(item.Type()) {
				continue
			}
			childAbs := filepath.Join(absDir, item.Name())
			if s.isProtectedDataDir(childAbs) {
				continue
			}
			info, iErr := item.Info()
			if iErr != nil || isUnsafeLocalLinkOrIrregular(info.Mode()) {
				continue
			}
			childRel := relPrefix + "/" + item.Name()
			if strings.Count(childRel, "/")+1 > 32 {
				return false, &docker.BadInputError{Message: fmt.Sprintf("路径 %s 嵌套层级超过 32 层上限", childRel)}
			}
			if info.IsDir() {
				anyKept = true
				subHad, wErr := walkDir(childAbs, childRel)
				if wErr != nil {
					return false, wErr
				}
				if !subHad {
					plan.emptyDirs = append(plan.emptyDirs, childRel)
				}
			} else if info.Mode().IsRegular() {
				if len(plan.files) >= maxLocalUploadBatchFiles {
					return false, &docker.BadInputError{
						Message: fmt.Sprintf("单次上传总文件数超过 %d 上限，请分批选择子目录上传", maxLocalUploadBatchFiles),
					}
				}
				anyKept = true
				plan.files = append(plan.files, localUploadFilePlan{
					localPath: childAbs,
					relPath:   childRel,
					size:      info.Size(),
				})
				plan.totalBytes += info.Size()
			}
		}
		return anyKept, nil
	}

	for _, raw := range rawPaths {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		if strings.ContainsAny(trimmed, "\x00\r\n") {
			return localUploadPlan{}, &docker.BadInputError{Message: "本机路径包含非法字符"}
		}
		abs, err := filepath.Abs(filepath.Clean(trimmed))
		if err != nil {
			return localUploadPlan{}, &docker.BadInputError{Message: "本机路径无效"}
		}
		normKey := abs
		if runtime.GOOS == "windows" {
			normKey = strings.ToLower(abs)
		}
		if _, dup := seenLocal[normKey]; dup {
			continue
		}
		seenLocal[normKey] = struct{}{}

		if s.isProtectedDataDir(abs) {
			return localUploadPlan{}, &docker.BadInputError{Message: "出于安全保护，禁止上传 DevDeck 凭据存储目录"}
		}
		fi, err := os.Lstat(abs)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return localUploadPlan{}, &docker.BadInputError{Message: fmt.Sprintf("本机路径不存在: %s", filepath.Base(abs))}
			}
			return localUploadPlan{}, fmt.Errorf("读取本机路径失败: %w", err)
		}
		if isUnsafeLocalLinkOrIrregular(fi.Mode()) {
			return localUploadPlan{}, &docker.BadInputError{Message: fmt.Sprintf("不支持直接上传本机符号链接或目录联接: %s", fi.Name())}
		}
		baseName := fi.Name()
		if baseName == "" || baseName == "." || baseName == `\` || baseName == "/" || strings.HasSuffix(baseName, ":") {
			return localUploadPlan{}, &docker.BadInputError{Message: "不支持直接上传整个磁盘根目录，请进入子目录选择"}
		}
		if _, nameCollision := seenTopNames[baseName]; nameCollision {
			return localUploadPlan{}, &docker.BadInputError{Message: fmt.Sprintf("所选项中存在同名条目: %s", baseName)}
		}
		seenTopNames[baseName] = struct{}{}
		plan.topNames = append(plan.topNames, baseName)

		if fi.IsDir() {
			hadChildren, wErr := walkDir(abs, baseName)
			if wErr != nil {
				return localUploadPlan{}, wErr
			}
			if !hadChildren {
				plan.emptyDirs = append(plan.emptyDirs, baseName)
			}
		} else if fi.Mode().IsRegular() {
			if len(plan.files) >= maxLocalUploadBatchFiles {
				return localUploadPlan{}, &docker.BadInputError{
					Message: fmt.Sprintf("单次上传总文件数超过 %d 上限", maxLocalUploadBatchFiles),
				}
			}
			plan.files = append(plan.files, localUploadFilePlan{
				localPath: abs,
				relPath:   baseName,
				size:      fi.Size(),
			})
			plan.totalBytes += fi.Size()
		}
	}

	if len(plan.files) == 0 && len(plan.emptyDirs) == 0 {
		return localUploadPlan{}, &docker.BadInputError{Message: "未检测到可上传的普通文件或文件夹"}
	}
	return plan, nil
}

func (s *Server) handleLocalUploadCheck(w http.ResponseWriter, r *http.Request) {
	var body struct {
		RemoteDir  string   `json:"remoteDir"`
		LocalPaths []string `json:"localPaths"`
	}
	if !decodeJSON(w, r, 256<<10, &body) {
		return
	}
	if strings.TrimSpace(body.RemoteDir) == "" {
		writeError(w, http.StatusBadRequest, "远端目标目录不能为空")
		return
	}

	s.withSFTPClient(w, r, 45*time.Second, func(ctx context.Context, c *docker.Client) error {
		plan, err := s.buildLocalUploadPlan(ctx, body.LocalPaths)
		if err != nil {
			return err
		}
		remoteListing, err := c.ListFiles(ctx, body.RemoteDir)
		if err != nil {
			return err
		}
		existingNames := make(map[string]struct{}, len(remoteListing.Entries))
		for _, e := range remoteListing.Entries {
			existingNames[e.Name] = struct{}{}
		}
		conflicts := make([]string, 0)
		for _, name := range plan.topNames {
			if _, ok := existingNames[name]; ok {
				conflicts = append(conflicts, name)
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"totalFiles": len(plan.files),
			"totalDirs":  len(plan.emptyDirs),
			"totalBytes": plan.totalBytes,
			"conflicts":  conflicts,
		})
		return nil
	})
}

type progressTrackingReader struct {
	ctx     context.Context
	r       io.Reader
	onBytes func(n int64)
}

func (pr *progressTrackingReader) Read(p []byte) (int, error) {
	if pr.ctx != nil {
		if err := pr.ctx.Err(); err != nil {
			return 0, err
		}
	}
	n, err := pr.r.Read(p)
	if n > 0 && pr.onBytes != nil {
		pr.onBytes(int64(n))
	}
	return n, err
}

func (s *Server) handleLocalUploadStream(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" || id == docker.LocalServerID {
		writeErrorCode(w, http.StatusBadRequest, docker.ErrSFTPUnsupported.Error(), "sftp_unsupported")
		return
	}
	var body struct {
		RemoteDir      string   `json:"remoteDir"`
		LocalPaths     []string `json:"localPaths"`
		ConflictPolicy string   `json:"conflictPolicy"` // 冲突策略："overwrite"（覆盖）或 "skip"（跳过）
	}
	if !decodeJSON(w, r, 256<<10, &body) {
		return
	}
	remoteDir := strings.TrimSpace(body.RemoteDir)
	if remoteDir == "" {
		writeError(w, http.StatusBadRequest, "远端目标目录不能为空")
		return
	}
	overwrite := strings.EqualFold(strings.TrimSpace(body.ConflictPolicy), "overwrite")

	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Minute)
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

	plan, err := s.buildLocalUploadPlan(ctx, body.LocalPaths)
	if err != nil {
		s.writeSFTPError(w, id, c, err)
		return
	}

	fl, ok := initSSE(w)
	if !ok {
		return
	}

	var (
		sseMu            sync.Mutex
		doneFiles        atomic.Int64
		doneDirs         atomic.Int64
		createdDirs      atomic.Int64
		uploadedFiles    atomic.Int64
		skippedFiles     atomic.Int64
		loadedBytes      atomic.Int64
		lastProgressNano atomic.Int64
		failuresMu       sync.Mutex
		failures         = make([]map[string]string, 0)
	)

	totalFiles := len(plan.files)
	totalDirs := len(plan.emptyDirs)
	totalBytes := plan.totalBytes

	calcPercent := func(curBytes int64, curFiles, curDirs int64) int {
		if totalBytes > 0 {
			return int(min(100, (curBytes*100)/totalBytes))
		}
		tot := int64(totalFiles + totalDirs)
		if tot <= 0 {
			return 100
		}
		return int(min(100, ((curFiles+curDirs)*100)/tot))
	}

	emitProgress := func(currentPath string, force bool) {
		if ctx.Err() != nil {
			return
		}
		now := time.Now().UnixNano()
		if !force {
			prev := lastProgressNano.Load()
			if now-prev < int64(75*time.Millisecond) || !lastProgressNano.CompareAndSwap(prev, now) {
				return
			}
		} else {
			lastProgressNano.Store(now)
		}
		cb := loadedBytes.Load()
		df := doneFiles.Load()
		dd := doneDirs.Load()
		sseMu.Lock()
		wErr := writeSSEEvent(w, fl, map[string]any{
			"type":          "progress",
			"totalFiles":    totalFiles,
			"doneFiles":     df,
			"totalDirs":     totalDirs,
			"doneDirs":      dd,
			"uploadedFiles": uploadedFiles.Load(),
			"skippedFiles":  skippedFiles.Load(),
			"totalBytes":    totalBytes,
			"loadedBytes":   cb,
			"percent":       calcPercent(cb, df, dd),
			"currentPath":   currentPath,
		})
		sseMu.Unlock()
		if wErr != nil {
			cancel()
		}
	}

	recordFail := func(rel, msg string) {
		failuresMu.Lock()
		failures = append(failures, map[string]string{"relPath": rel, "error": friendlyErrorMessage(msg)})
		failuresMu.Unlock()
	}

	emitProgress("", true)
	if ctx.Err() != nil {
		return
	}

	var (
		clientMu      sync.Mutex
		activeClient  = c
		deadTransport atomic.Bool
		deadErrMu     sync.Mutex
		deadErrMsg    string
	)
	getLiveClient := func() (*docker.Client, error) {
		if deadTransport.Load() {
			deadErrMu.Lock()
			msg := deadErrMsg
			deadErrMu.Unlock()
			return nil, errors.New(msg)
		}
		clientMu.Lock()
		defer clientMu.Unlock()
		if !activeClient.IsClosed() {
			return activeClient, nil
		}
		reconn, rErr := s.mgr.GetClient(ctx, id)
		if rErr != nil {
			deadErrMu.Lock()
			deadErrMsg = "SSH 连接已中断: " + rErr.Error()
			deadErrMu.Unlock()
			deadTransport.Store(true)
			return nil, rErr
		}
		activeClient = reconn
		return activeClient, nil
	}

	// 1. 先创建空文件夹层级
	for _, relDir := range plan.emptyDirs {
		if ctx.Err() != nil {
			return
		}
		curCli, cliErr := getLiveClient()
		if cliErr != nil {
			recordFail(relDir, cliErr.Error())
			doneDirs.Add(1)
			emitProgress(relDir, false)
			continue
		}
		if mkErr := curCli.MakeUploadDir(ctx, remoteDir, relDir); mkErr != nil {
			if ctx.Err() == nil {
				s.maybeInvalidateClient(id, curCli, mkErr)
			}
			recordFail(relDir, mkErr.Error())
		} else {
			createdDirs.Add(1)
		}
		doneDirs.Add(1)
		emitProgress(relDir, false)
	}

	// 2. 4 并发流式上传本机文件到远端 SFTP
	if totalFiles > 0 {
		workers := min(localUploadConcurrency, totalFiles)
		jobs := make(chan localUploadFilePlan, totalFiles)
		for _, fp := range plan.files {
			jobs <- fp
		}
		close(jobs)

		var wg sync.WaitGroup
		for range workers {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for item := range jobs {
					if ctx.Err() != nil {
						return
					}
					curCli, cliErr := getLiveClient()
					if cliErr != nil {
						recordFail(item.relPath, cliErr.Error())
						doneFiles.Add(1)
						emitProgress(item.relPath, false)
						continue
					}
					lf, oErr := os.Open(item.localPath)
					if oErr != nil {
						recordFail(item.relPath, oErr.Error())
						doneFiles.Add(1)
						emitProgress(item.relPath, false)
						continue
					}
					var itemCounted int64
					pr := &progressTrackingReader{
						ctx: ctx,
						r:   lf,
						onBytes: func(n int64) {
							itemCounted += n
							loadedBytes.Add(n)
							emitProgress(item.relPath, false)
						},
					}
					_, upErr := curCli.UploadFileStream(ctx, remoteDir, item.relPath, pr, overwrite)
					_ = lf.Close()
					if upErr != nil {
						if !overwrite && errors.Is(upErr, docker.ErrFileExists) {
							// 跳过已存在文件时将该文件字节计入总进度，使百分比平滑推进到 100%
							if rem := item.size - itemCounted; rem > 0 {
								loadedBytes.Add(rem)
							}
							skippedFiles.Add(1)
						} else if ctx.Err() == nil {
							s.maybeInvalidateClient(id, curCli, upErr)
							recordFail(item.relPath, upErr.Error())
						}
					} else {
						if rem := item.size - itemCounted; rem > 0 {
							loadedBytes.Add(rem)
						}
						uploadedFiles.Add(1)
					}
					doneFiles.Add(1)
					emitProgress(item.relPath, false)
				}
			}()
		}
		wg.Wait()
	}

	if ctx.Err() != nil {
		return
	}
	emitProgress("", true)
	if ctx.Err() != nil {
		return
	}

	failuresMu.Lock()
	failedCopy := failures
	failuresMu.Unlock()

	sseMu.Lock()
	_ = writeSSEEvent(w, fl, map[string]any{
		"type":             "done",
		"uploaded":         uploadedFiles.Load(),
		"skipped":          skippedFiles.Load(),
		"emptyDirsCreated": createdDirs.Load(),
		"failed":           failedCopy,
	})
	sseMu.Unlock()
}
