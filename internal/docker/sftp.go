package docker

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/pkg/sftp"
)

// MaxSFTPEditBytes 限制在线文本读取与保存的单个文件上限（2 MiB）。
const MaxSFTPEditBytes int64 = 2 << 20

const (
	maxRecursiveDeleteDepth = 64
	maxSFTPDeleteWorkers    = 8
	maxUploadPathDepth      = 32
	maxUploadRelLen         = 1024
	maxListSymlinkResolves  = 128
)

var (
	// ErrSFTPUnsupported 表示当前主机连接不支持 SFTP（例如本机 local 引擎）。
	ErrSFTPUnsupported = errors.New("文件管理仅支持远程 SSH 主机")
	// ErrFileNotFound 表示远端文件或目录不存在。
	ErrFileNotFound = errors.New("远端路径不存在")
	// ErrFileExists 表示目标文件或目录已存在。
	ErrFileExists = errors.New("目标路径已存在")
	// ErrPermissionDenied 表示远端 SSH 用户没有访问或修改权限。
	ErrPermissionDenied = errors.New("没有足够的权限执行该操作")
)

// FileEntry 表示远端宿主机目录中的单个文件或目录条目。
type FileEntry struct {
	Name       string `json:"name"`
	Path       string `json:"path"`
	Size       int64  `json:"size"`
	Mode       string `json:"mode"`
	ModeOctal  string `json:"modeOctal"`
	ModTime    string `json:"modTime"`
	IsDir      bool   `json:"isDir"`
	IsSymlink  bool   `json:"isSymlink"`
	IsLinkDir  bool   `json:"isLinkDir"`
	LinkTarget string `json:"linkTarget,omitempty"`
}

// FileListResult 返回目录内容以及归一化后的当前路径、父目录与家目录。
type FileListResult struct {
	Path    string      `json:"path"`
	Parent  string      `json:"parent"`
	Home    string      `json:"home"`
	Entries []FileEntry `json:"entries"`
}

// FileReadResult 返回在线文本预览内容与保护标记。
type FileReadResult struct {
	Path      string `json:"path"`
	Size      int64  `json:"size"`
	Mode      string `json:"mode"`
	ModeOctal string `json:"modeOctal"`
	ModTime   string `json:"modTime"`
	Content   string `json:"content"`
	Truncated bool   `json:"truncated"`
	IsBinary  bool   `json:"isBinary"`
	Writable  bool   `json:"writable"`
}

// FileWriteResult 返回文本保存结果及可选备份文件路径。
type FileWriteResult struct {
	Path       string `json:"path"`
	Size       int64  `json:"size"`
	ModTime    string `json:"modTime"`
	BackupPath string `json:"backupPath,omitempty"`
}

// FileDeleteFailure 描述批量删除中单个路径的失败原因与可选错误码。
type FileDeleteFailure struct {
	Path  string `json:"path"`
	Error string `json:"error"`
	Code  string `json:"code,omitempty"`
}

// FileDeleteBatchResult 返回批量删除成功的路径列表及失败明细。
type FileDeleteBatchResult struct {
	Deleted []string            `json:"deleted"`
	Failed  []FileDeleteFailure `json:"failed"`
}

// SetSFTPOpener 绑定按需建立 SFTP 会话的工厂函数（兼容无上下文签名，内部委托 SetSFTPOpenerContext）。
func (c *Client) SetSFTPOpener(fn func() (*sftp.Client, error)) {
	if fn == nil {
		c.SetSFTPOpenerContext(nil)
		return
	}
	c.SetSFTPOpenerContext(func(_ context.Context) (*sftp.Client, error) {
		return fn()
	})
}

// SetSFTPOpenerContext 绑定支持上下文取消透传的按需 SFTP 会话工厂函数。
func (c *Client) SetSFTPOpenerContext(fn func(ctx context.Context) (*sftp.Client, error)) {
	c.sftpMu.Lock()
	old := c.sftpClient
	c.sftpClient = nil
	c.openSFTP = fn
	c.sftpMu.Unlock()
	if old != nil {
		_ = old.Close()
	}
}

func (c *Client) touchSFTP() {
	if c == nil {
		return
	}
	now := time.Now().UnixNano()
	c.sftpLastUsed.Store(now)
	c.lastUsed.Store(now)
}

func (c *Client) beginSFTP() func() {
	if c == nil {
		return func() {}
	}
	c.sftpActive.Add(1)
	c.touchSFTP()
	var once sync.Once
	return func() {
		once.Do(func() {
			c.touchSFTP()
			c.sftpActive.Add(-1)
		})
	}
}

// evictIdleSFTP 在无在途 SFTP 操作且空闲超时时仅关闭并摘除 sftpClient，保留 openSFTP 工厂确保下次透明重连。
func (c *Client) evictIdleSFTP(maxIdle time.Duration) bool {
	if c == nil || maxIdle <= 0 || c.sftpActive.Load() > 0 {
		return false
	}
	c.sftpMu.Lock()
	if c.sftpClient == nil || c.sftpConnecting != nil || c.sftpActive.Load() > 0 {
		c.sftpMu.Unlock()
		return false
	}
	last := c.sftpLastUsed.Load()
	if last > 0 && time.Since(time.Unix(0, last)) < maxIdle {
		c.sftpMu.Unlock()
		return false
	}
	sc := c.sftpClient
	c.sftpClient = nil
	c.sftpMu.Unlock()
	_ = sc.Close()
	return true
}

// SupportsSFTP 判断当前客户端是否具备 SFTP 宿主机文件操作能力。
func (c *Client) SupportsSFTP() bool {
	c.sftpMu.Lock()
	defer c.sftpMu.Unlock()
	return c.openSFTP != nil
}

func (c *Client) closeSFTP() {
	c.sftpMu.Lock()
	c.openSFTP = nil
	sc := c.sftpClient
	c.sftpClient = nil
	c.sftpMu.Unlock()
	if sc != nil {
		_ = sc.Close()
	}
}

func (c *Client) getSFTP(ctx context.Context) (*sftp.Client, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		c.sftpMu.Lock()
		if c.IsClosed() {
			c.sftpMu.Unlock()
			return nil, fmt.Errorf("SSH 连接已关闭: %w", os.ErrClosed)
		}
		if c.openSFTP == nil {
			c.sftpMu.Unlock()
			return nil, ErrSFTPUnsupported
		}
		if c.sftpClient != nil {
			sc := c.sftpClient
			c.sftpMu.Unlock()
			c.touchSFTP()
			return sc, nil
		}
		if ch := c.sftpConnecting; ch != nil {
			c.sftpMu.Unlock()
			select {
			case <-ch:
				continue
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		ch := make(chan struct{})
		c.sftpConnecting = ch
		opener := c.openSFTP
		c.sftpMu.Unlock()

		// 不在持有 sftpMu 时执行阻塞握手；defer 确保即使 opener panic 也不会永久阻塞等待者。
		var (
			sc  *sftp.Client
			err error
		)
		func() {
			defer func() {
				c.sftpMu.Lock()
				c.sftpConnecting = nil
				close(ch)
				c.sftpMu.Unlock()
			}()
			sc, err = opener(ctx)
		}()
		if err != nil {
			return nil, err
		}
		c.sftpMu.Lock()
		if c.openSFTP == nil || c.IsClosed() {
			c.sftpMu.Unlock()
			_ = sc.Close()
			if c.IsClosed() {
				return nil, fmt.Errorf("SSH 连接已关闭: %w", os.ErrClosed)
			}
			return nil, ErrSFTPUnsupported
		}
		c.sftpClient = sc
		c.sftpMu.Unlock()
		c.touchSFTP()
		return sc, nil
	}
}

func (c *Client) resetSFTP(failed *sftp.Client) {
	c.sftpMu.Lock()
	if c.sftpClient == failed {
		c.sftpClient = nil
	}
	c.sftpMu.Unlock()
	if failed != nil {
		_ = failed.Close()
	}
}

func isSFTPBrokenErr(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	if errors.Is(err, sftp.ErrSSHFxConnectionLost) ||
		errors.Is(err, io.EOF) ||
		errors.Is(err, io.ErrUnexpectedEOF) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "connection lost") ||
		strings.Contains(msg, "broken pipe") ||
		strings.Contains(msg, "closed network connection") ||
		strings.Contains(msg, "connection reset") ||
		strings.Contains(msg, "file already closed")
}

func isNotExistErr(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, sftp.ErrSSHFxNoSuchFile) {
		return true
	}
	var statusErr *sftp.StatusError
	return errors.As(err, &statusErr) && statusErr.Code == 2
}

// watchClose 在 ctx 取消时主动关闭原始连接句柄（如 net.Conn），返回的 stop 函数幂等可重复调用。
func watchClose(ctx context.Context, closer io.Closer) func() {
	if ctx == nil || ctx.Done() == nil || closer == nil {
		return func() {}
	}
	stop := context.AfterFunc(ctx, func() {
		_ = closer.Close()
	})
	return func() { stop() }
}

// watchStalledSFTP 监控阻塞的 SFTP 文件读写：pkg/sftp 的 File.Close 会竞争 f.mu，无法打断卡在远端
// 挂载点 D 状态下的 File.Read/Write；若 ctx 取消超过宽限期仍未完成，直接重置底层 sftp.Client 释放通道。
func (c *Client) watchStalledSFTP(ctx context.Context, sc *sftp.Client) func() {
	if ctx == nil || ctx.Done() == nil || sc == nil {
		return func() {}
	}
	var (
		mu      sync.Mutex
		stopped bool
		timer   *time.Timer
	)
	stopAfter := context.AfterFunc(ctx, func() {
		mu.Lock()
		defer mu.Unlock()
		if stopped {
			return
		}
		timer = time.AfterFunc(2*time.Second, func() {
			mu.Lock()
			done := stopped
			mu.Unlock()
			if !done {
				c.resetSFTP(sc)
			}
		})
	})
	return func() {
		stopAfter()
		mu.Lock()
		stopped = true
		if timer != nil {
			timer.Stop()
		}
		mu.Unlock()
	}
}

type uploadSourceReader struct {
	r   io.Reader
	err error
}

func (u *uploadSourceReader) Read(p []byte) (int, error) {
	n, err := u.r.Read(p)
	if err != nil && !errors.Is(err, io.EOF) && u.err == nil {
		u.err = err
	}
	return n, err
}

// withSFTP 获取 SFTP 会话；若为幂等只读操作且遇到通道断开，自动重建会话重试一次。
func (c *Client) withSFTP(ctx context.Context, retryable bool, fn func(sc *sftp.Client) error) error {
	if ctx == nil {
		ctx = context.Background()
	}
	done := c.beginSFTP()
	defer done()

	for attempt := 0; attempt < 2; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		sc, err := c.getSFTP(ctx)
		if err != nil {
			return err
		}
		err = fn(sc)
		if err == nil {
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if isSFTPBrokenErr(err) {
			c.resetSFTP(sc)
			if retryable && attempt == 0 {
				continue
			}
		}
		return err
	}
	return ErrSFTPUnsupported
}

func normalizeSFTPError(err error, action string) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, ErrSFTPUnsupported) ||
		errors.Is(err, ErrFileNotFound) ||
		errors.Is(err, ErrFileExists) ||
		errors.Is(err, ErrPermissionDenied) ||
		IsBadInput(err) {
		return err
	}
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, sftp.ErrSSHFxNoSuchFile) {
		return fmt.Errorf("%s: %w", action, ErrFileNotFound)
	}
	if errors.Is(err, os.ErrExist) {
		return fmt.Errorf("%s: %w", action, ErrFileExists)
	}
	if errors.Is(err, os.ErrPermission) || errors.Is(err, sftp.ErrSSHFxPermissionDenied) {
		return fmt.Errorf("%s: %w", action, ErrPermissionDenied)
	}
	var statusErr *sftp.StatusError
	if errors.As(err, &statusErr) {
		switch statusErr.Code {
		case 2: // 文件不存在（SSH_FX_NO_SUCH_FILE）
			return fmt.Errorf("%s: %w", action, ErrFileNotFound)
		case 3: // 权限不足（SSH_FX_PERMISSION_DENIED）
			return fmt.Errorf("%s: %w", action, ErrPermissionDenied)
		}
	}
	return fmt.Errorf("%s: %w", action, err)
}

func validateRemotePath(raw string) (string, error) {
	if strings.ContainsAny(raw, "\x00\r\n") {
		return "", &BadInputError{Message: "路径包含非法控制字符"}
	}
	// 保留远端 POSIX 路径中的合法尾随空格与反斜杠；换行或空字节已在上一步拒绝。
	return raw, nil
}

func resolveRemotePath(sc *sftp.Client, raw string) (cleaned string, home string, err error) {
	p, err := validateRemotePath(raw)
	if err != nil {
		return "", "", err
	}
	home, homeErr := sc.Getwd()
	if homeErr != nil || !strings.HasPrefix(home, "/") {
		home = "/"
	} else {
		home = path.Clean(home)
	}
	if p == "" || p == "~" {
		return home, home, nil
	}
	if strings.HasPrefix(p, "~/") {
		return path.Clean(path.Join(home, p[2:])), home, nil
	}
	if !strings.HasPrefix(p, "/") {
		return path.Clean(path.Join(home, p)), home, nil
	}
	return path.Clean(p), home, nil
}

func validateFileName(name string) (string, error) {
	if name == "" || name == "." || name == ".." {
		return "", &BadInputError{Message: "文件名无效"}
	}
	if strings.ContainsAny(name, "/\\\x00\r\n") {
		return "", &BadInputError{Message: "文件名不能包含路径分隔符或控制字符"}
	}
	return name, nil
}

func formatModeOctal(m os.FileMode) string {
	raw := uint32(m.Perm())
	if m&os.ModeSetuid != 0 {
		raw |= 0o4000
	}
	if m&os.ModeSetgid != 0 {
		raw |= 0o2000
	}
	if m&os.ModeSticky != 0 {
		raw |= 0o1000
	}
	return fmt.Sprintf("%04o", raw)
}

func buildFileEntry(sc *sftp.Client, fullPath string, fi os.FileInfo) FileEntry {
	return buildFileEntryWithOptions(sc, fullPath, fi, true)
}

func buildFileEntryWithOptions(sc *sftp.Client, fullPath string, fi os.FileInfo, resolveSymlink bool) FileEntry {
	isSymlink := fi.Mode()&fs.ModeSymlink != 0
	isDir := fi.IsDir()
	entry := FileEntry{
		Name:      fi.Name(),
		Path:      fullPath,
		Size:      fi.Size(),
		Mode:      fi.Mode().String(),
		ModeOctal: formatModeOctal(fi.Mode()),
		ModTime:   fi.ModTime().UTC().Format(time.RFC3339),
		IsDir:     isDir,
		IsSymlink: isSymlink,
	}
	if isSymlink && resolveSymlink {
		if target, err := sc.ReadLink(fullPath); err == nil {
			entry.LinkTarget = target
		}
		// 断链或无权限目标仅跳过目录判定，不能影响整个目录列表返回。
		if targetInfo, err := sc.Stat(fullPath); err == nil && targetInfo.IsDir() {
			entry.IsLinkDir = true
		}
	}
	return entry
}

func sortFileEntries(entries []FileEntry) {
	sort.Slice(entries, func(i, j int) bool {
		aDir := entries[i].IsDir || entries[i].IsLinkDir
		bDir := entries[j].IsDir || entries[j].IsLinkDir
		if aDir != bDir {
			return aDir
		}
		al := strings.ToLower(entries[i].Name)
		bl := strings.ToLower(entries[j].Name)
		if al != bl {
			return al < bl
		}
		return entries[i].Name < entries[j].Name
	})
}

func randomSuffix() string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func isUnsupportedErr(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, sftp.ErrSSHFxOpUnsupported) {
		return true
	}
	return strings.Contains(strings.ToLower(err.Error()), "unsupported")
}

func shouldFallbackSwapRename(err error) bool {
	if err == nil {
		return false
	}
	if isUnsupportedErr(err) || errors.Is(err, os.ErrExist) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "already exists")
}

// replaceFile 优先使用原子 PosixRename；若远端 SFTP 不支持该扩展或普通 Rename 拒绝覆盖已存在文件，则通过临时备份槽位安全交换。
func replaceFile(sc *sftp.Client, tmpPath, targetPath string, targetExists bool) error {
	if err := sc.PosixRename(tmpPath, targetPath); err == nil {
		return nil
	} else if !shouldFallbackSwapRename(err) {
		return err
	}
	if !targetExists {
		return sc.Rename(tmpPath, targetPath)
	}
	swapPath := path.Join(path.Dir(targetPath), ".devdeck-swap-"+randomSuffix())
	if err := sc.Rename(targetPath, swapPath); err != nil {
		return err
	}
	if err := sc.Rename(tmpPath, targetPath); err != nil {
		if rbErr := sc.Rename(swapPath, targetPath); rbErr != nil {
			return fmt.Errorf("覆盖目标失败（%w），且回滚原文件失败（%v），原文件已暂存为 %s", err, rbErr, swapPath)
		}
		return err
	}
	_ = sc.Remove(swapPath)
	return nil
}

// applyInitialMode 在写入正文之前设置文件权限；对受限权限文件（例如 0600/0640）若 Chmod 失败则直接报错，防止敏感内容按默认 umask 落盘。
func applyInitialMode(sc *sftp.Client, filePath string, mode os.FileMode) error {
	perm := mode.Perm()
	if perm == 0 {
		return nil
	}
	if err := sc.Chmod(filePath, perm); err != nil {
		if perm&0o007 == 0 {
			return fmt.Errorf("无法保持受限文件权限 %04o: %w", perm, err)
		}
	}
	return nil
}

func (c *Client) copyRemoteFile(ctx context.Context, sc *sftp.Client, srcPath, dstPath string, mode os.FileMode) error {
	src, err := sc.Open(srcPath)
	if err != nil {
		return err
	}
	stopWatch := c.watchStalledSFTP(ctx, sc)
	defer func() {
		stopWatch()
		_ = src.Close()
	}()
	// 通过随机临时文件 + 原子替换写入备份，避免目标位置预先存在符号链接时被覆写。
	tmpPath := path.Join(path.Dir(dstPath), ".devdeck-bak-"+randomSuffix())
	dst, err := sc.OpenFile(tmpPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return err
	}
	if err := applyInitialMode(sc, tmpPath, mode); err != nil {
		_ = dst.Close()
		_ = sc.Remove(tmpPath)
		return err
	}
	if _, err := io.Copy(dst, src); err != nil {
		_ = dst.Close()
		_ = sc.Remove(tmpPath)
		return err
	}
	if err := dst.Close(); err != nil {
		_ = sc.Remove(tmpPath)
		return err
	}
	dstExists := false
	if _, statErr := sc.Lstat(dstPath); statErr == nil {
		dstExists = true
	} else if !isNotExistErr(statErr) {
		_ = sc.Remove(tmpPath)
		return statErr
	}
	if err := replaceFile(sc, tmpPath, dstPath, dstExists); err != nil {
		_ = sc.Remove(tmpPath)
		return err
	}
	return nil
}

func looksBinary(data []byte, truncated bool) bool {
	if bytes.IndexByte(data, 0) != -1 {
		return true
	}
	check := data
	if truncated && len(check) > 0 {
		// 若在 2 MiB 边界恰好切开多字节 UTF-8 字符，去掉末尾不完整的起始字节及续字节再校验。
		trim := 0
		for trim < 3 && len(check) > trim && (check[len(check)-1-trim]&0xC0) == 0x80 {
			trim++
		}
		if (trim >= len(check) || utf8.RuneStart(check[len(check)-1-trim])) && len(check)-trim > 0 && !utf8.Valid(check[len(check)-1-trim:]) {
			check = check[:len(check)-1-trim]
		}
	}
	return !utf8.Valid(check)
}

// ListFiles 列出远端目录内容（目录及目录软链优先，按名称忽略大小写排序）。
func (c *Client) ListFiles(ctx context.Context, rawPath string) (FileListResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	var out FileListResult
	err := c.withSFTP(ctx, true, func(sc *sftp.Client) error {
		target, home, err := resolveRemotePath(sc, rawPath)
		if err != nil {
			return err
		}
		fi, err := sc.Stat(target)
		if err != nil {
			return normalizeSFTPError(err, "读取目录信息失败")
		}
		if !fi.IsDir() {
			return &BadInputError{Code: "not_dir", Message: "目标路径不是目录"}
		}
		items, err := sc.ReadDirContext(ctx, target)
		if err != nil {
			return normalizeSFTPError(err, "读取目录列表失败")
		}
		entries := make([]FileEntry, 0, len(items))
		resolvedSymlinks := 0
		for _, item := range items {
			if err := ctx.Err(); err != nil {
				return err
			}
			resolveLink := false
			if item.Mode()&fs.ModeSymlink != 0 {
				if resolvedSymlinks < maxListSymlinkResolves {
					resolvedSymlinks++
					resolveLink = true
				}
			}
			entries = append(entries, buildFileEntryWithOptions(sc, path.Join(target, item.Name()), item, resolveLink))
		}
		sortFileEntries(entries)
		parent := ""
		if target != "/" {
			parent = path.Dir(target)
		}
		out = FileListResult{
			Path:    target,
			Parent:  parent,
			Home:    home,
			Entries: entries,
		}
		return nil
	})
	return out, normalizeSFTPError(err, "列出目录失败")
}

type sftpReadCloser struct {
	file     *sftp.File
	stop     func()
	release  func()
	once     sync.Once
	closeErr error
}

func (r *sftpReadCloser) Read(p []byte) (int, error) { return r.file.Read(p) }
func (r *sftpReadCloser) Close() error {
	r.once.Do(func() {
		if r.stop != nil {
			r.stop()
		}
		r.closeErr = r.file.Close()
		if r.release != nil {
			r.release()
		}
	})
	return r.closeErr
}

// OpenFileRead 以只读流式方式打开远端普通文件（供 HTTP 流式下载使用）。
func (c *Client) OpenFileRead(ctx context.Context, rawPath string) (io.ReadCloser, os.FileInfo, string, error) {
	var (
		rc       io.ReadCloser
		fi       os.FileInfo
		resolved string
	)
	streamRelease := c.beginSFTP()
	transferred := false
	defer func() {
		if !transferred {
			streamRelease()
		}
	}()

	err := c.withSFTP(ctx, true, func(sc *sftp.Client) error {
		target, _, err := resolveRemotePath(sc, rawPath)
		if err != nil {
			return err
		}
		stat, err := sc.Stat(target)
		if err != nil {
			return normalizeSFTPError(err, "读取文件信息失败")
		}
		if stat.IsDir() {
			return &BadInputError{Code: "target_is_dir", Message: "暂不支持直接下载目录"}
		}
		if !stat.Mode().IsRegular() {
			return &BadInputError{Message: "仅支持下载普通文件"}
		}
		f, err := sc.Open(target)
		if err != nil {
			return normalizeSFTPError(err, "打开远端文件失败")
		}
		rc = &sftpReadCloser{
			file:    f,
			stop:    c.watchStalledSFTP(ctx, sc),
			release: streamRelease,
		}
		fi = stat
		resolved = target
		transferred = true
		return nil
	})
	if err != nil {
		return nil, nil, "", normalizeSFTPError(err, "打开文件失败")
	}
	return rc, fi, resolved, nil
}

// ReadTextFile 读取最多 2 MiB 的文本内容并检测二进制/截断状态。
func (c *Client) ReadTextFile(ctx context.Context, rawPath string, maxBytes int64) (FileReadResult, error) {
	if maxBytes <= 0 || maxBytes > MaxSFTPEditBytes {
		maxBytes = MaxSFTPEditBytes
	}
	var out FileReadResult
	err := c.withSFTP(ctx, true, func(sc *sftp.Client) error {
		target, _, err := resolveRemotePath(sc, rawPath)
		if err != nil {
			return err
		}
		fi, err := sc.Stat(target)
		if err != nil {
			return normalizeSFTPError(err, "读取文件信息失败")
		}
		if fi.IsDir() {
			return &BadInputError{Code: "target_is_dir", Message: "目标路径是目录，无法作为文本预览"}
		}
		f, err := sc.Open(target)
		if err != nil {
			return normalizeSFTPError(err, "打开文件失败")
		}
		stop := c.watchStalledSFTP(ctx, sc)
		defer func() {
			stop()
			_ = f.Close()
		}()

		data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return normalizeSFTPError(err, "读取文件内容失败")
		}
		truncated := int64(len(data)) > maxBytes
		if truncated {
			data = data[:maxBytes]
		}
		isBin := looksBinary(data, truncated)
		res := FileReadResult{
			Path:      target,
			Size:      fi.Size(),
			Mode:      fi.Mode().String(),
			ModeOctal: formatModeOctal(fi.Mode()),
			ModTime:   fi.ModTime().UTC().Format(time.RFC3339),
			Truncated: truncated,
			IsBinary:  isBin,
			Writable:  !isBin && !truncated,
		}
		if !isBin {
			res.Content = string(data)
		}
		out = res
		return nil
	})
	return out, normalizeSFTPError(err, "读取文件失败")
}

func resolveSymlinkTarget(sc *sftp.Client, start string) (string, error) {
	cur := start
	for hop := 0; hop < 8; hop++ {
		fi, err := sc.Lstat(cur)
		if err != nil {
			if isNotExistErr(err) {
				return cur, nil
			}
			return "", err
		}
		if fi.Mode()&fs.ModeSymlink == 0 {
			return cur, nil
		}
		linkTarget, err := sc.ReadLink(cur)
		if err != nil {
			return "", err
		}
		if !strings.HasPrefix(linkTarget, "/") {
			linkTarget = path.Join(path.Dir(cur), linkTarget)
		}
		cur = path.Clean(linkTarget)
	}
	return "", &BadInputError{Message: "软链层级过深或存在循环引用"}
}

// WriteTextFile 以同目录临时文件原子写入文本内容，支持保存前生成 .bak 备份并保留原权限；遇到软链时解析到真实目标写入。
func (c *Client) WriteTextFile(ctx context.Context, rawPath, content string, backup bool) (FileWriteResult, error) {
	if int64(len(content)) > MaxSFTPEditBytes {
		return FileWriteResult{}, &BadInputError{Message: "保存内容超过 2 MiB 上限"}
	}
	var out FileWriteResult
	err := c.withSFTP(ctx, false, func(sc *sftp.Client) error {
		target, _, err := resolveRemotePath(sc, rawPath)
		if err != nil {
			return err
		}
		if target == "/" {
			return &BadInputError{Message: "不能写入根目录"}
		}
		var (
			exists bool
			mode   os.FileMode = 0o644
		)
		if fi, statErr := sc.Lstat(target); statErr == nil {
			if fi.Mode()&fs.ModeSymlink != 0 {
				resolved, rpErr := resolveSymlinkTarget(sc, target)
				if rpErr != nil {
					return normalizeSFTPError(rpErr, "解析软链目标失败")
				}
				if resolved == "/" {
					return &BadInputError{Message: "不能写入根目录"}
				}
				target = resolved
				if rfi, rStatErr := sc.Stat(target); rStatErr == nil {
					if rfi.IsDir() {
						return &BadInputError{Code: "target_is_dir", Message: "软链目标为目录，无法写入文本"}
					}
					exists = true
					mode = rfi.Mode().Perm()
				} else if !isNotExistErr(rStatErr) {
					return normalizeSFTPError(rStatErr, "检查软链目标失败")
				}
			} else if fi.IsDir() {
				return &BadInputError{Code: "target_is_dir", Message: "目标路径是目录，无法写入文本"}
			} else {
				exists = true
				mode = fi.Mode().Perm()
			}
		} else if !isNotExistErr(statErr) {
			return normalizeSFTPError(statErr, "检查目标文件失败")
		}

		backupPath := ""
		if backup && exists {
			backupPath = target + ".bak"
			if err := c.copyRemoteFile(ctx, sc, target, backupPath, mode); err != nil {
				return normalizeSFTPError(err, "创建 .bak 备份失败")
			}
		}

		tmpPath := path.Join(path.Dir(target), ".devdeck-tmp-"+randomSuffix())
		f, err := sc.OpenFile(tmpPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
		if err != nil {
			return normalizeSFTPError(err, "创建临时文件失败")
		}
		stop := c.watchStalledSFTP(ctx, sc)
		defer stop()
		if err := applyInitialMode(sc, tmpPath, mode); err != nil {
			_ = f.Close()
			_ = sc.Remove(tmpPath)
			return normalizeSFTPError(err, "设置临时文件权限失败")
		}
		if _, err := io.WriteString(f, content); err != nil {
			_ = f.Close()
			_ = sc.Remove(tmpPath)
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return normalizeSFTPError(err, "写入临时文件失败")
		}
		if err := f.Close(); err != nil {
			_ = sc.Remove(tmpPath)
			return normalizeSFTPError(err, "关闭临时文件失败")
		}
		if err := replaceFile(sc, tmpPath, target, exists); err != nil {
			_ = sc.Remove(tmpPath)
			return normalizeSFTPError(err, "替换目标文件失败")
		}
		stat, err := sc.Stat(target)
		modTime := time.Now().UTC().Format(time.RFC3339)
		size := int64(len(content))
		if err == nil {
			modTime = stat.ModTime().UTC().Format(time.RFC3339)
			size = stat.Size()
		}
		out = FileWriteResult{
			Path:       target,
			Size:       size,
			ModTime:    modTime,
			BackupPath: backupPath,
		}
		return nil
	})
	return out, normalizeSFTPError(err, "保存文件失败")
}

func validateUploadRelPath(raw string) ([]string, error) {
	if raw == "" || len(raw) > maxUploadRelLen {
		return nil, &BadInputError{Message: "上传文件路径无效或过长"}
	}
	if strings.ContainsAny(raw, "\\\x00\r\n") || strings.HasPrefix(raw, "/") || strings.HasSuffix(raw, "/") {
		return nil, &BadInputError{Message: "上传相对路径格式非法"}
	}
	parts := strings.Split(raw, "/")
	if len(parts) > maxUploadPathDepth {
		return nil, &BadInputError{Message: "上传目录层级过深"}
	}
	for _, seg := range parts {
		if _, err := validateFileName(seg); err != nil {
			return nil, &BadInputError{Message: "上传路径包含非法目录或文件名"}
		}
	}
	return parts, nil
}

func ensureUploadParentDirs(ctx context.Context, sc *sftp.Client, baseDir string, segments []string) error {
	cur := baseDir
	for _, seg := range segments {
		if err := ctx.Err(); err != nil {
			return err
		}
		cur = path.Join(cur, seg)
		fi, err := sc.Lstat(cur)
		if err == nil {
			if fi.Mode()&fs.ModeSymlink != 0 {
				return &BadInputError{Message: "上传路径中存在符号链接，已拒绝穿越写入"}
			}
			if !fi.IsDir() {
				return &BadInputError{Message: "上传路径中已存在同名文件，无法创建子目录"}
			}
			continue
		}
		if !isNotExistErr(err) {
			return normalizeSFTPError(err, "检查上传子目录失败")
		}
		if mkErr := sc.Mkdir(cur); mkErr != nil {
			// 并发上传同一新建子目录时可能触发竞态，二次 Lstat 区分合法目录与符号链接/普通文件冲突。
			if fi2, statErr := sc.Lstat(cur); statErr == nil {
				if fi2.Mode()&fs.ModeSymlink != 0 {
					return &BadInputError{Message: "上传路径中存在符号链接，已拒绝穿越写入"}
				}
				if !fi2.IsDir() {
					return &BadInputError{Message: "上传路径中已存在同名文件，无法创建子目录"}
				}
				continue
			}
			return normalizeSFTPError(mkErr, "创建上传子目录失败")
		}
	}
	return nil
}

// MakeUploadDir 在基准目录 rawDir 下按安全相对路径创建嵌套目录（用于拖拽空文件夹上传）。
// 逐级使用 Lstat 拒绝符号链接穿越与同名文件冲突；若目标已是合法真实目录则幂等成功。
func (c *Client) MakeUploadDir(ctx context.Context, rawDir, rawRelPath string) error {
	segments, err := validateUploadRelPath(rawRelPath)
	if err != nil {
		return err
	}
	err = c.withSFTP(ctx, false, func(sc *sftp.Client) error {
		dir, _, err := resolveRemotePath(sc, rawDir)
		if err != nil {
			return err
		}
		dirInfo, err := sc.Stat(dir)
		if err != nil {
			return normalizeSFTPError(err, "读取目标目录失败")
		}
		if !dirInfo.IsDir() {
			return &BadInputError{Code: "not_dir", Message: "上传目标不是目录"}
		}
		return ensureUploadParentDirs(ctx, sc, dir, segments)
	})
	return normalizeSFTPError(err, "创建上传目录失败")
}

// UploadFileStream 流式上传单个文件到指定远端目录（支持嵌套相对路径并自动创建子目录），默认拒绝覆盖已存在文件（返回 ErrFileExists）。
func (c *Client) UploadFileStream(ctx context.Context, rawDir, rawRelPath string, r io.Reader, overwrite bool) (FileEntry, error) {
	segments, err := validateUploadRelPath(rawRelPath)
	if err != nil {
		return FileEntry{}, err
	}
	parents := segments[:len(segments)-1]
	leafName := segments[len(segments)-1]

	var out FileEntry
	err = c.withSFTP(ctx, false, func(sc *sftp.Client) error {
		dir, _, err := resolveRemotePath(sc, rawDir)
		if err != nil {
			return err
		}
		dirInfo, err := sc.Stat(dir)
		if err != nil {
			return normalizeSFTPError(err, "读取目标目录失败")
		}
		if !dirInfo.IsDir() {
			return &BadInputError{Code: "not_dir", Message: "上传目标不是目录"}
		}
		if len(parents) > 0 {
			if err := ensureUploadParentDirs(ctx, sc, dir, parents); err != nil {
				return err
			}
		}
		parentDir := dir
		for _, seg := range parents {
			parentDir = path.Join(parentDir, seg)
		}
		target := path.Join(parentDir, leafName)
		var (
			exists bool
			mode   os.FileMode = 0o644
		)
		if fi, lstatErr := sc.Lstat(target); lstatErr == nil {
			if fi.IsDir() {
				return &BadInputError{Message: "同名目录已存在，无法覆盖"}
			}
			if !overwrite {
				return ErrFileExists
			}
			exists = true
			if fi.Mode()&fs.ModeSymlink == 0 {
				mode = fi.Mode().Perm()
			}
		} else if !isNotExistErr(lstatErr) {
			return normalizeSFTPError(lstatErr, "检查目标文件失败")
		}

		tmpPath := path.Join(parentDir, ".devdeck-up-"+randomSuffix())
		f, err := sc.OpenFile(tmpPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
		if err != nil {
			return normalizeSFTPError(err, "创建上传临时文件失败")
		}
		stop := c.watchStalledSFTP(ctx, sc)
		defer stop()
		if err := applyInitialMode(sc, tmpPath, mode); err != nil {
			_ = f.Close()
			_ = sc.Remove(tmpPath)
			return normalizeSFTPError(err, "设置上传临时文件权限失败")
		}
		src := &uploadSourceReader{r: r}
		if _, err := io.Copy(f, src); err != nil {
			_ = f.Close()
			_ = sc.Remove(tmpPath)
			if ctx.Err() != nil {
				return ctx.Err()
			}
			// 区分本地 HTTP 上传流中断（如 XHR abort / 截断）与远端 SFTP 通道故障，避免误关共享 sftp.Client。
			if src.err != nil {
				return &BadInputError{Message: "上传传输已中断"}
			}
			return normalizeSFTPError(err, "传输上传内容失败")
		}
		if err := f.Close(); err != nil {
			_ = sc.Remove(tmpPath)
			return normalizeSFTPError(err, "完成上传写入失败")
		}
		if !overwrite {
			// SFTP v3 Rename 不覆盖已存在目标，防止并发上传在 Lstat 与落盘间隙绕过 overwrite=false。
			if err := sc.Rename(tmpPath, target); err != nil {
				_ = sc.Remove(tmpPath)
				if _, statErr := sc.Lstat(target); statErr == nil {
					return ErrFileExists
				}
				return normalizeSFTPError(err, "落盘上传文件失败")
			}
		} else if err := replaceFile(sc, tmpPath, target, exists); err != nil {
			_ = sc.Remove(tmpPath)
			return normalizeSFTPError(err, "落盘上传文件失败")
		}
		fi, err := sc.Lstat(target)
		if err != nil {
			return normalizeSFTPError(err, "获取上传后文件信息失败")
		}
		out = buildFileEntry(sc, target, fi)
		return nil
	})
	return out, normalizeSFTPError(err, "上传文件失败")
}

// MakeDir 创建远端目录（支持多级创建）；若目录或文件已存在则返回 ErrFileExists。
func (c *Client) MakeDir(ctx context.Context, rawPath string) error {
	err := c.withSFTP(ctx, false, func(sc *sftp.Client) error {
		target, _, err := resolveRemotePath(sc, rawPath)
		if err != nil {
			return err
		}
		if target == "/" {
			return ErrFileExists
		}
		if _, statErr := sc.Lstat(target); statErr == nil {
			return ErrFileExists
		} else if !isNotExistErr(statErr) {
			return normalizeSFTPError(statErr, "检查目录失败")
		}
		return sc.MkdirAll(target)
	})
	return normalizeSFTPError(err, "创建目录失败")
}

// RenameFile 重命名或移动远端路径，拒绝覆盖已存在目标及将目录移入自身子目录。
func (c *Client) RenameFile(ctx context.Context, rawFrom, rawTo string) error {
	err := c.withSFTP(ctx, false, func(sc *sftp.Client) error {
		from, _, err := resolveRemotePath(sc, rawFrom)
		if err != nil {
			return err
		}
		to, _, err := resolveRemotePath(sc, rawTo)
		if err != nil {
			return err
		}
		if from == "/" || to == "/" {
			return &BadInputError{Message: "不允许移动或覆盖根目录"}
		}
		if from == to {
			return nil
		}
		srcInfo, err := sc.Lstat(from)
		if err != nil {
			return normalizeSFTPError(err, "检查源路径失败")
		}
		if srcInfo.IsDir() && strings.HasPrefix(to, from+"/") {
			return &BadInputError{Message: "不能将目录移动到自身子目录内"}
		}
		if _, err := sc.Lstat(to); err == nil {
			return ErrFileExists
		} else if !isNotExistErr(err) {
			return normalizeSFTPError(err, "检查目标路径失败")
		}
		return sc.Rename(from, to)
	})
	return normalizeSFTPError(err, "重命名失败")
}

func parseOctalPerm(raw string) (os.FileMode, bool, error) {
	s := strings.TrimSpace(raw)
	clearSpecial := false
	if len(s) == 4 {
		if s[0] != '0' {
			return 0, false, &BadInputError{Message: "权限须为 3 位八进制数（如 644、755），或以 0 开头的 4 位八进制数（如 0755）"}
		}
		clearSpecial = true
		s = s[1:]
	}
	if len(s) != 3 {
		return 0, false, &BadInputError{Message: "权限须为 3 位八进制数（如 644、755、600）"}
	}
	for i := 0; i < 3; i++ {
		if s[i] < '0' || s[i] > '7' {
			return 0, false, &BadInputError{Message: "权限每位须为 0–7 之间的八进制数字"}
		}
	}
	v, err := strconv.ParseUint(s, 8, 32)
	if err != nil || v > 0o777 {
		return 0, false, &BadInputError{Message: "权限值超出 000–777 范围"}
	}
	return os.FileMode(v), clearSpecial, nil
}

// ChmodFile 修改远端文件或目录的 POSIX rwx 权限位（禁止修改根目录或符号链接），并返回更新后的条目信息。
// 传入 3 位八进制（如 "755"）时保留目标原有特殊位（setuid/setgid/sticky）；传入以 0 开头的 4 位（如 "0755"）时显式清除特殊位。
func (c *Client) ChmodFile(ctx context.Context, rawPath, modeOctal string) (FileEntry, error) {
	if strings.TrimSpace(rawPath) == "" {
		return FileEntry{}, &BadInputError{Message: "文件路径不能为空"}
	}
	perm, clearSpecial, err := parseOctalPerm(modeOctal)
	if err != nil {
		return FileEntry{}, err
	}
	var out FileEntry
	err = c.withSFTP(ctx, false, func(sc *sftp.Client) error {
		target, _, err := resolveRemotePath(sc, rawPath)
		if err != nil {
			return err
		}
		if target == "/" {
			return &BadInputError{Message: "禁止修改根目录 / 的权限"}
		}
		fi, err := sc.Lstat(target)
		if err != nil {
			return normalizeSFTPError(err, "检查目标路径失败")
		}
		if fi.Mode()&fs.ModeSymlink != 0 {
			return &BadInputError{Message: "不支持直接修改符号链接的权限"}
		}
		targetMode := perm
		if !clearSpecial {
			targetMode |= fi.Mode() & (os.ModeSetuid | os.ModeSetgid | os.ModeSticky)
		}
		if err := sc.Chmod(target, targetMode); err != nil {
			return err
		}
		updated, err := sc.Lstat(target)
		if err != nil {
			return normalizeSFTPError(err, "读取更新后权限失败")
		}
		out = buildFileEntry(sc, target, updated)
		return nil
	})
	return out, normalizeSFTPError(err, "修改权限失败")
}

func shouldFallbackFromSSHDelete(err error, output string) bool {
	if err == nil {
		return false
	}
	lower := strings.ToLower(output + " " + err.Error())
	if strings.Contains(lower, "permission denied") ||
		strings.Contains(lower, "operation not permitted") ||
		strings.Contains(lower, "read-only file system") ||
		strings.Contains(lower, "device or resource busy") {
		return false
	}
	return strings.Contains(lower, "sftp connections only") ||
		strings.Contains(lower, "sftp only") ||
		strings.Contains(lower, "subsystem") ||
		strings.Contains(lower, "command not found") ||
		strings.Contains(lower, "rm: not found") ||
		strings.Contains(lower, "exec request failed") ||
		strings.Contains(lower, "channel open failed") ||
		strings.Contains(lower, "rejected") ||
		strings.Contains(lower, "unable to open session") ||
		strings.Contains(lower, "no shell") ||
		strings.Contains(lower, "shell access")
}

// fastDeleteDirSSH 在确认目标为真实目录（非软链、非根目录）后，通过远端 rm -rf -- 在服务端本地快速递归清理。
// 遇到纯 SFTP 账号或禁用 shell 执行环境时返回 handled=false，由调用方平滑回退至 SFTP 递归删除。
func (c *Client) fastDeleteDirSSH(ctx context.Context, target string) (handled bool, err error) {
	if c.runCmd == nil {
		return false, nil
	}
	if !strings.HasPrefix(target, "/") || target == "/" || strings.HasSuffix(target, "/") || strings.ContainsAny(target, "\x00\r\n") {
		return true, &BadInputError{Message: "非法删除路径"}
	}
	cmd := "rm -rf -- " + shellSingleQuote(target)
	out, cmdErr := c.runCmd(ctx, cmd)
	if cmdErr == nil {
		return true, nil
	}
	if ctx.Err() != nil {
		return true, ctx.Err()
	}
	if shouldFallbackFromSSHDelete(cmdErr, out) {
		return false, nil
	}
	msg := strings.TrimSpace(out)
	if msg == "" {
		msg = cmdErr.Error()
	}
	lowerMsg := strings.ToLower(msg + " " + cmdErr.Error())
	if strings.Contains(lowerMsg, "permission denied") || strings.Contains(lowerMsg, "operation not permitted") {
		return true, fmt.Errorf("%w: 删除目录 %s 失败: %s", ErrPermissionDenied, target, msg)
	}
	return true, fmt.Errorf("删除目录 %s 失败: %s", target, msg)
}

func removeFilesConcurrently(ctx context.Context, sc *sftp.Client, files []string) error {
	if len(files) == 0 {
		return nil
	}
	if len(files) == 1 {
		if err := sc.Remove(files[0]); err != nil && !isNotExistErr(err) {
			return fmt.Errorf("删除 %s 失败: %w", files[0], err)
		}
		return nil
	}
	workers := maxSFTPDeleteWorkers
	if len(files) < workers {
		workers = len(files)
	}
	workCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	jobs := make(chan string, len(files))
	for _, f := range files {
		jobs <- f
	}
	close(jobs)

	var (
		wg       sync.WaitGroup
		errOnce  sync.Once
		firstErr error
	)
	recordErr := func(err error) {
		errOnce.Do(func() {
			firstErr = err
			cancel()
		})
	}
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for target := range jobs {
				if workCtx.Err() != nil {
					return
				}
				if err := sc.Remove(target); err != nil && !isNotExistErr(err) {
					recordErr(fmt.Errorf("删除 %s 失败: %w", target, err))
					return
				}
			}
		}()
	}
	wg.Wait()
	if firstErr != nil {
		return firstErr
	}
	return ctx.Err()
}

func deleteDirChildren(ctx context.Context, sc *sftp.Client, target string, items []os.FileInfo, nextDepth int) error {
	leafFiles := make([]string, 0, len(items))
	subDirs := make([]os.FileInfo, 0)
	for _, item := range items {
		child := path.Join(target, item.Name())
		m := item.Mode()
		if m != 0 && (m&fs.ModeSymlink != 0 || m&fs.ModeDir == 0) {
			leafFiles = append(leafFiles, child)
		} else {
			subDirs = append(subDirs, item)
		}
	}
	if err := removeFilesConcurrently(ctx, sc, leafFiles); err != nil {
		return err
	}
	for _, item := range subDirs {
		child := path.Join(target, item.Name())
		m := item.Mode()
		if err := deleteRecursiveNoFollow(ctx, sc, child, m, m != 0, nextDepth); err != nil {
			return err
		}
	}
	return nil
}

func deleteRecursiveNoFollow(
	ctx context.Context,
	sc *sftp.Client,
	target string,
	knownMode os.FileMode,
	hasMode bool,
	depth int,
) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if depth > maxRecursiveDeleteDepth {
		return &BadInputError{Message: "目录层级过深，已终止递归删除"}
	}
	mode := knownMode
	if !hasMode || mode == 0 {
		fi, err := sc.Lstat(target)
		if err != nil {
			if depth > 0 && isNotExistErr(err) {
				return nil
			}
			return fmt.Errorf("检查 %s 失败: %w", target, err)
		}
		mode = fi.Mode()
	}
	// 仅依据 Lstat/READDIR 返回的文件类型位判定，遇到软链只删链接本身，绝不穿透进入目标目录。
	if mode&fs.ModeSymlink != 0 || mode&fs.ModeDir == 0 {
		if err := sc.Remove(target); err != nil {
			if depth > 0 && isNotExistErr(err) {
				return nil
			}
			return fmt.Errorf("删除 %s 失败: %w", target, err)
		}
		return nil
	}
	items, err := sc.ReadDirContext(ctx, target)
	if err != nil {
		if depth > 0 && isNotExistErr(err) {
			return nil
		}
		return fmt.Errorf("读取目录 %s 失败: %w", target, err)
	}
	if err := deleteDirChildren(ctx, sc, target, items, depth+1); err != nil {
		return err
	}
	if err := sc.RemoveDirectory(target); err != nil {
		if depth > 0 && isNotExistErr(err) {
			return nil
		}
		return fmt.Errorf("删除目录 %s 失败: %w", target, err)
	}
	return nil
}

// deleteSinglePath 在 SFTP 连接上删除单个路径；若在任何破坏性操作前检测到通道断开，自动重建会话重试一次。
func (c *Client) deleteSinglePath(
	ctx context.Context,
	rawPath string,
	recursive bool,
) error {
	if ctx == nil {
		ctx = context.Background()
	}
	done := c.beginSFTP()
	defer done()

	for attempt := 0; attempt < 2; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		sc, gErr := c.getSFTP(ctx)
		if gErr != nil {
			return gErr
		}
		target, _, rErr := resolveRemotePath(sc, rawPath)
		if rErr != nil {
			if isSFTPBrokenErr(rErr) {
				c.resetSFTP(sc)
				if attempt == 0 {
					continue
				}
			}
			return rErr
		}
		if target == "/" {
			return &BadInputError{Message: "禁止删除根目录 /"}
		}
		fi, sErr := sc.Lstat(target)
		if sErr != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if isSFTPBrokenErr(sErr) {
				c.resetSFTP(sc)
				if attempt == 0 {
					continue
				}
			}
			return normalizeSFTPError(sErr, "检查目标路径失败")
		}
		if fi.Mode()&fs.ModeSymlink != 0 || !fi.IsDir() {
			if rmErr := sc.Remove(target); rmErr != nil {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				if isSFTPBrokenErr(rmErr) {
					c.resetSFTP(sc)
				}
				return rmErr
			}
			return nil
		}
		if recursive && c.runCmd != nil {
			handled, fastErr := c.fastDeleteDirSSH(ctx, target)
			if handled {
				if fastErr != nil {
					if ctx.Err() != nil {
						return ctx.Err()
					}
					if isSFTPBrokenErr(fastErr) {
						c.resetSFTP(sc)
					}
					return fastErr
				}
				return nil
			}
		}
		items, rdErr := sc.ReadDirContext(ctx, target)
		if rdErr != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if isSFTPBrokenErr(rdErr) {
				c.resetSFTP(sc)
				if attempt == 0 {
					continue
				}
			}
			return normalizeSFTPError(rdErr, "读取目录内容失败")
		}
		if len(items) > 0 && !recursive {
			return &BadInputError{Code: "dir_not_empty", Message: "目录非空，请确认是否递归删除"}
		}
		if dErr := deleteDirChildren(ctx, sc, target, items, 1); dErr != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if isSFTPBrokenErr(dErr) {
				c.resetSFTP(sc)
			}
			return dErr
		}
		if rmDirErr := sc.RemoveDirectory(target); rmDirErr != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if isSFTPBrokenErr(rmDirErr) {
				c.resetSFTP(sc)
			}
			return rmDirErr
		}
		return nil
	}
	return ErrSFTPUnsupported
}

// DeleteFile 删除远端文件、软链或目录；拒绝删除根目录，非空目录须显式传入 recursive=true。
func (c *Client) DeleteFile(ctx context.Context, rawPath string, recursive bool) error {
	return normalizeSFTPError(c.deleteSinglePath(ctx, rawPath, recursive), "删除失败")
}
