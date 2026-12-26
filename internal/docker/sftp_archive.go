package docker

import (
	"archive/tar"
	"archive/zip"
	"bufio"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"slices"
	"strings"
	"time"

	"github.com/pkg/sftp"
)

const (
	maxArchiveBatchItems   = 500
	maxExtractEntries      = 20000
	maxExtractTotalBytes   = 4 << 30 // 4 GiB 解压总容量上限（防压缩炸弹）
	maxExtractSingleBytes  = 1 << 30 // 单文件 1 GiB 解压上限
	directSFTPTarThreshold = 64 << 20
	zeroPadChunk           = 8192
)

type archiveKind int

const (
	archiveUnknown archiveKind = iota
	archiveZip
	archiveTar
	archiveTarGz
)

func detectArchiveKind(filePath string) archiveKind {
	lower := strings.ToLower(strings.TrimSpace(filePath))
	switch {
	case strings.HasSuffix(lower, ".tar.gz"), strings.HasSuffix(lower, ".tgz"):
		return archiveTarGz
	case strings.HasSuffix(lower, ".tar"):
		return archiveTar
	case strings.HasSuffix(lower, ".zip"):
		return archiveZip
	default:
		return archiveUnknown
	}
}

func normalizeArchiveItemNames(rawNames []string) ([]string, error) {
	if len(rawNames) == 0 {
		return nil, &BadInputError{Message: "请至少选择一个文件或文件夹"}
	}
	if len(rawNames) > maxArchiveBatchItems {
		return nil, &BadInputError{Message: fmt.Sprintf("单次最多支持打包 %d 项", maxArchiveBatchItems)}
	}
	seen := make(map[string]struct{}, len(rawNames))
	out := make([]string, 0, len(rawNames))
	for _, raw := range rawNames {
		name, err := validateFileName(strings.TrimSpace(raw))
		if err != nil {
			return nil, err
		}
		if _, dup := seen[name]; dup {
			continue
		}
		seen[name] = struct{}{}
		out = append(out, name)
	}
	if len(out) == 0 {
		return nil, &BadInputError{Message: "请至少选择一个有效的文件或文件夹"}
	}
	return out, nil
}

func buildQuotedShellList(names []string) string {
	parts := make([]string, len(names))
	for i, n := range names {
		parts[i] = shellSingleQuote(n)
	}
	return strings.Join(parts, " ")
}

func shouldFallbackFromSSHTar(err error, extraOut ...string) bool {
	if err == nil {
		return false
	}
	combined := strings.Join(extraOut, " ")
	lower := strings.ToLower(combined + " " + err.Error())
	return shouldFallbackFromSSHDelete(err, combined) ||
		strings.Contains(lower, "tar: not found") ||
		strings.Contains(lower, "gzip: not found")
}

// PrepareArchiveDownload 在输出 HTTP 响应头前校验远端目录与目标项存在性，并返回流式 .tar.gz 写入器。
// 优先采用远端 SSH `tar -czf -` 零落盘直传，不可用时无缝回退至纯 Go SFTP 流式打包。
func (c *Client) PrepareArchiveDownload(
	ctx context.Context,
	rawDir string,
	rawNames []string,
) (filename string, streamFn func(w io.Writer) error, err error) {
	names, err := normalizeArchiveItemNames(rawNames)
	if err != nil {
		return "", nil, err
	}

	var resolvedDir string
	err = c.withSFTP(ctx, true, func(sc *sftp.Client) error {
		dir, _, rErr := resolveRemotePath(sc, rawDir)
		if rErr != nil {
			return rErr
		}
		dirInfo, sErr := sc.Stat(dir)
		if sErr != nil {
			return normalizeSFTPError(sErr, "读取所在目录失败")
		}
		if !dirInfo.IsDir() {
			return &BadInputError{Code: "not_dir", Message: "所在路径不是目录"}
		}
		for _, name := range names {
			if _, lErr := sc.Lstat(path.Join(dir, name)); lErr != nil {
				return normalizeSFTPError(lErr, fmt.Sprintf("检查 %s 失败", name))
			}
		}
		resolvedDir = dir
		return nil
	})
	if err != nil {
		return "", nil, normalizeSFTPError(err, "准备打包下载失败")
	}

	if len(names) == 1 {
		lower := strings.ToLower(names[0])
		if strings.HasSuffix(lower, ".tar.gz") || strings.HasSuffix(lower, ".tgz") {
			filename = names[0] + "-archive.tar.gz"
		} else {
			filename = names[0] + ".tar.gz"
		}
	} else {
		base := path.Base(resolvedDir)
		if base == "" || base == "/" || base == "." {
			base = "files"
		}
		filename = fmt.Sprintf("%s-%s.tar.gz", base, time.Now().Format("20060102-150405"))
	}

	streamFn = func(w io.Writer) error {
		if c.openCmdStream != nil {
			script := fmt.Sprintf("tar -czf - -C %s -- %s", shellSingleQuote(resolvedDir), buildQuotedShellList(names))
			rc, openErr := c.openCmdStream(ctx, wrapPOSIXShell(script))
			if openErr == nil {
				first := make([]byte, 32<<10)
				n, readErr := rc.Read(first)
				if n == 0 && readErr != nil && !errors.Is(readErr, io.EOF) && shouldFallbackFromSSHTar(readErr) {
					_ = rc.Close()
				} else {
					defer rc.Close()
					if n > 0 {
						if _, wErr := w.Write(first[:n]); wErr != nil {
							return wErr
						}
					}
					if readErr != nil {
						if errors.Is(readErr, io.EOF) {
							return nil
						}
						return readErr
					}
					_, copyErr := io.Copy(w, rc)
					return copyErr
				}
			} else if !shouldFallbackFromSSHTar(openErr) {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				return openErr
			}
		}
		return c.streamTarGzViaSFTP(ctx, resolvedDir, names, w)
	}
	return filename, streamFn, nil
}

func (c *Client) streamTarGzViaSFTP(ctx context.Context, baseDir string, names []string, w io.Writer) error {
	return c.withSFTP(ctx, false, func(sc *sftp.Client) error {
		gz := gzip.NewWriter(w)
		tw := tar.NewWriter(gz)

		zeros := make([]byte, zeroPadChunk)
		var walkEntry func(absPath, relPath string, depth int) error
		walkEntry = func(absPath, relPath string, depth int) error {
			if err := ctx.Err(); err != nil {
				return err
			}
			if depth > maxRecursiveDeleteDepth {
				return &BadInputError{Message: "目录层级过深，已终止打包"}
			}
			fi, err := sc.Lstat(absPath)
			if err != nil {
				return normalizeSFTPError(err, "读取打包条目失败")
			}
			mode := fi.Mode()
			switch {
			case mode&fs.ModeSymlink != 0:
				linkTarget, lErr := sc.ReadLink(absPath)
				if lErr != nil {
					return normalizeSFTPError(lErr, "读取软链目标失败")
				}
				hdr := &tar.Header{
					Typeflag: tar.TypeSymlink,
					Name:     relPath,
					Linkname: linkTarget,
					Mode:     0o777,
					ModTime:  fi.ModTime(),
				}
				return tw.WriteHeader(hdr)

			case fi.IsDir():
				hdr := &tar.Header{
					Typeflag: tar.TypeDir,
					Name:     strings.TrimSuffix(relPath, "/") + "/",
					Mode:     int64(mode.Perm()),
					ModTime:  fi.ModTime(),
				}
				if hdr.Mode == 0 {
					hdr.Mode = 0o755
				}
				if err := tw.WriteHeader(hdr); err != nil {
					return err
				}
				children, rErr := sc.ReadDirContext(ctx, absPath)
				if rErr != nil {
					return normalizeSFTPError(rErr, "读取子目录失败")
				}
				slices.SortFunc(children, func(a, b os.FileInfo) int {
					return strings.Compare(a.Name(), b.Name())
				})
				for _, child := range children {
					if err := walkEntry(path.Join(absPath, child.Name()), relPath+"/"+child.Name(), depth+1); err != nil {
						return err
					}
				}
				return nil

			case mode.IsRegular():
				f, oErr := sc.Open(absPath)
				if oErr != nil {
					return normalizeSFTPError(oErr, "打开待打包文件失败")
				}
				stop := c.watchStalledSFTP(ctx, sc)
				expected := fi.Size()
				hdr := &tar.Header{
					Typeflag: tar.TypeReg,
					Name:     relPath,
					Size:     expected,
					Mode:     int64(mode.Perm()),
					ModTime:  fi.ModTime(),
				}
				if hdr.Mode == 0 {
					hdr.Mode = 0o644
				}
				if wErr := tw.WriteHeader(hdr); wErr != nil {
					stop()
					_ = f.Close()
					return wErr
				}
				copied, cErr := io.Copy(tw, io.LimitReader(f, expected))
				stop()
				_ = f.Close()
				if cErr != nil {
					return cErr
				}
				// 若远端活跃文件在读取期间被截断变短，补齐零字节保证 tar 帧边界完整。
				for rem := expected - copied; rem > 0; {
					chunk := int(min(rem, int64(len(zeros))))
					if _, pErr := tw.Write(zeros[:chunk]); pErr != nil {
						return pErr
					}
					rem -= int64(chunk)
				}
				return nil

			default:
				// 跳过 socket / FIFO / 设备节点
				return nil
			}
		}

		for _, name := range names {
			if err := walkEntry(path.Join(baseDir, name), name, 0); err != nil {
				return err
			}
		}
		if err := tw.Close(); err != nil {
			return err
		}
		return gz.Close()
	})
}

// CreateRemoteArchive 将指定目录下的多项文件或子目录在远端原地打包为 .tar.gz 备份文件。
func (c *Client) CreateRemoteArchive(
	ctx context.Context,
	rawDir string,
	rawNames []string,
	rawArchiveName string,
	overwrite bool,
) (FileEntry, error) {
	names, err := normalizeArchiveItemNames(rawNames)
	if err != nil {
		return FileEntry{}, err
	}
	arcName := strings.TrimSpace(rawArchiveName)
	if arcName == "" {
		return FileEntry{}, &BadInputError{Message: "压缩包文件名不能为空"}
	}
	lowerArc := strings.ToLower(arcName)
	if !strings.HasSuffix(lowerArc, ".tar.gz") && !strings.HasSuffix(lowerArc, ".tgz") {
		arcName += ".tar.gz"
	}
	if _, err := validateFileName(arcName); err != nil {
		return FileEntry{}, err
	}
	if slices.Contains(names, arcName) {
		return FileEntry{}, &BadInputError{Message: "压缩包文件名不能与待打包项同名"}
	}

	var out FileEntry
	err = c.withSFTP(ctx, false, func(sc *sftp.Client) error {
		dir, _, rErr := resolveRemotePath(sc, rawDir)
		if rErr != nil {
			return rErr
		}
		dirInfo, sErr := sc.Stat(dir)
		if sErr != nil {
			return normalizeSFTPError(sErr, "读取所在目录失败")
		}
		if !dirInfo.IsDir() {
			return &BadInputError{Code: "not_dir", Message: "所在路径不是目录"}
		}
		for _, n := range names {
			if _, lErr := sc.Lstat(path.Join(dir, n)); lErr != nil {
				return normalizeSFTPError(lErr, fmt.Sprintf("检查 %s 失败", n))
			}
		}

		target := path.Join(dir, arcName)
		targetExists := false
		if fi, lErr := sc.Lstat(target); lErr == nil {
			if fi.IsDir() {
				return &BadInputError{Message: "同名目录已存在，无法覆盖"}
			}
			if !overwrite {
				return ErrFileExists
			}
			targetExists = true
		} else if !isNotExistErr(lErr) {
			return normalizeSFTPError(lErr, "检查目标压缩包失败")
		}

		tmpPath := path.Join(dir, ".devdeck-arc-"+randomSuffix()+".tar.gz")
		createdViaSSH := false
		if c.runCmd != nil {
			qTmp := shellSingleQuote(tmpPath)
			script := fmt.Sprintf(
				"set -e; trap 'rm -f -- %s' INT TERM; tar -czf %s -C %s -- %s",
				qTmp, qTmp, shellSingleQuote(dir), buildQuotedShellList(names),
			)
			cmdOut, cmdErr := c.runCmd(ctx, wrapPOSIXShell(script))
			if cmdErr == nil {
				createdViaSSH = true
			} else {
				_ = sc.Remove(tmpPath)
				if ctx.Err() != nil {
					return ctx.Err()
				}
				if !shouldFallbackFromSSHDelete(cmdErr, cmdOut) && !shouldFallbackFromSSHTar(cmdErr, cmdOut) {
					msg := strings.TrimSpace(cmdOut)
					if msg == "" {
						msg = cmdErr.Error()
					}
					return fmt.Errorf("远端打包失败: %s", msg)
				}
			}
		}

		if !createdViaSSH {
			f, oErr := sc.OpenFile(tmpPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
			if oErr != nil {
				return normalizeSFTPError(oErr, "创建临时压缩包失败")
			}
			stop := c.watchStalledSFTP(ctx, sc)
			sErr := c.streamTarGzViaSFTP(ctx, dir, names, f)
			stop()
			closeErr := f.Close()
			if sErr != nil || closeErr != nil {
				_ = sc.Remove(tmpPath)
				if sErr != nil {
					return sErr
				}
				return closeErr
			}
		}

		if err := replaceFile(sc, tmpPath, target, targetExists); err != nil {
			_ = sc.Remove(tmpPath)
			return normalizeSFTPError(err, "落盘压缩包失败")
		}
		fi, statErr := sc.Lstat(target)
		if statErr != nil {
			return normalizeSFTPError(statErr, "读取压缩包信息失败")
		}
		out = buildFileEntry(sc, target, fi)
		return nil
	})
	return out, normalizeSFTPError(err, "创建压缩包失败")
}

func validateArchiveMemberPath(rawName string) (segments []string, isDir bool, skipRoot bool, err error) {
	if rawName == "" || strings.ContainsAny(rawName, "\x00\r\n") {
		return nil, false, false, &BadInputError{Message: "压缩包内包含非法控制字符路径"}
	}
	s := strings.ReplaceAll(rawName, "\\", "/")
	if strings.HasPrefix(s, "/") || (len(s) >= 2 && s[1] == ':') {
		return nil, false, false, &BadInputError{Message: "压缩包内包含绝对路径，已拒绝越界解压"}
	}
	for strings.HasPrefix(s, "./") {
		s = s[2:]
	}
	isDir = strings.HasSuffix(s, "/")
	s = strings.TrimRight(s, "/")
	if s == "" || s == "." {
		return nil, true, true, nil
	}
	if len(s) > maxUploadRelLen {
		return nil, false, false, &BadInputError{Message: "压缩包内路径过长"}
	}
	parts := strings.Split(s, "/")
	if len(parts) > maxUploadPathDepth {
		return nil, false, false, &BadInputError{Message: "压缩包内目录层级过深"}
	}
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." {
			return nil, false, false, &BadInputError{Message: "压缩包内包含 .. 越界路径（Zip-Slip），已拒绝解压"}
		}
		if _, vErr := validateFileName(seg); vErr != nil {
			return nil, false, false, &BadInputError{Message: "压缩包内包含非法文件名"}
		}
	}
	return parts, isDir, false, nil
}

func verifyNoSymlinkChainAndCheckConflict(
	sc *sftp.Client,
	targetDir string,
	segments []string,
	isDir bool,
	overwrite bool,
	checkedDirs map[string]bool,
) error {
	cur := targetDir
	// 逐级检查已有父目录绝不能是符号链接
	for i := 0; i < len(segments)-1; i++ {
		cur = path.Join(cur, segments[i])
		if ok, seen := checkedDirs[cur]; seen {
			if !ok {
				return &BadInputError{Message: "解压路径与已有文件或符号链接冲突"}
			}
			continue
		}
		fi, err := sc.Lstat(cur)
		if err != nil {
			if isNotExistErr(err) {
				// 父目录尚不存在，后续所有子级也无需重复 Lstat
				return nil
			}
			return normalizeSFTPError(err, "检查解压目标子目录失败")
		}
		if fi.Mode()&fs.ModeSymlink != 0 || !fi.IsDir() {
			checkedDirs[cur] = false
			return &BadInputError{Message: "解压路径中存在符号链接或同名普通文件，已拒绝写入"}
		}
		checkedDirs[cur] = true
	}

	leafPath := path.Join(cur, segments[len(segments)-1])
	fi, err := sc.Lstat(leafPath)
	if err != nil {
		if isNotExistErr(err) {
			return nil
		}
		return normalizeSFTPError(err, "检查解压目标文件失败")
	}
	if fi.Mode()&fs.ModeSymlink != 0 {
		return &BadInputError{Message: "解压目标位置存在符号链接，已拒绝覆盖"}
	}
	if isDir {
		if !fi.IsDir() {
			return &BadInputError{Message: fmt.Sprintf("目标位置 %s 已存在同名文件，无法创建目录", segments[len(segments)-1])}
		}
		return nil
	}
	if fi.IsDir() {
		return &BadInputError{Message: fmt.Sprintf("目标位置 %s 已存在同名目录，无法覆盖为文件", segments[len(segments)-1])}
	}
	if !overwrite {
		return ErrFileExists
	}
	return nil
}

func writeExtractedFileSFTP(
	ctx context.Context,
	c *Client,
	sc *sftp.Client,
	targetDir string,
	segments []string,
	perm os.FileMode,
	r io.Reader,
	maxBytes int64,
	limitErrMsg string,
) (int64, error) {
	parents := segments[:len(segments)-1]
	if len(parents) > 0 {
		if err := ensureUploadParentDirs(ctx, sc, targetDir, parents); err != nil {
			return 0, err
		}
	}
	parentDir := targetDir
	for _, seg := range parents {
		parentDir = path.Join(parentDir, seg)
	}
	target := path.Join(parentDir, segments[len(segments)-1])

	exists := false
	if fi, err := sc.Lstat(target); err == nil {
		if fi.IsDir() || fi.Mode()&fs.ModeSymlink != 0 {
			return 0, &BadInputError{Message: "解压目标与已有目录或符号链接冲突"}
		}
		exists = true
	} else if !isNotExistErr(err) {
		return 0, normalizeSFTPError(err, "检查解压目标文件失败")
	}

	mode := perm.Perm()
	if mode == 0 {
		mode = 0o644
	} else {
		// 仅保留安全的读写与可执行位
		if mode&0o111 != 0 {
			mode = 0o755
		} else {
			mode = 0o644
		}
	}

	tmpPath := path.Join(parentDir, ".devdeck-ext-"+randomSuffix())
	f, err := sc.OpenFile(tmpPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return 0, normalizeSFTPError(err, "创建解压临时文件失败")
	}
	stop := c.watchStalledSFTP(ctx, sc)
	defer stop()

	if err := applyInitialMode(sc, tmpPath, mode); err != nil {
		_ = f.Close()
		_ = sc.Remove(tmpPath)
		return 0, err
	}
	limit := max(0, maxBytes)
	written, copyErr := io.Copy(f, io.LimitReader(r, limit+1))
	closeErr := f.Close()
	if copyErr != nil || closeErr != nil || written > limit {
		_ = sc.Remove(tmpPath)
		if written > limit {
			if limitErrMsg == "" {
				limitErrMsg = "压缩包内单个文件超出 1 GiB 安全解压上限"
			}
			return 0, &BadInputError{Message: limitErrMsg}
		}
		if copyErr != nil {
			if errors.Is(copyErr, zip.ErrFormat) ||
				errors.Is(copyErr, zip.ErrChecksum) ||
				errors.Is(copyErr, zip.ErrAlgorithm) ||
				errors.Is(copyErr, gzip.ErrChecksum) ||
				errors.Is(copyErr, gzip.ErrHeader) ||
				errors.Is(copyErr, io.ErrUnexpectedEOF) {
				return 0, &BadInputError{Message: "压缩包数据损坏或声明大小与实际解压内容不符，已中止解压"}
			}
			return 0, copyErr
		}
		return 0, closeErr
	}
	if err := replaceFile(sc, tmpPath, target, exists); err != nil {
		_ = sc.Remove(tmpPath)
		return 0, normalizeSFTPError(err, "落盘解压文件失败")
	}
	return written, nil
}

// ExtractRemoteArchive 在远端目录安全解压 .zip / .tar.gz / .tgz / .tar 压缩包。
// 解压写入前完整预检所有条目，拒绝 .. 路径穿越（Zip-Slip / Tar-Slip）、绝对路径、符号链接/硬链接及压缩炸弹。
func (c *Client) ExtractRemoteArchive(
	ctx context.Context,
	rawArchivePath string,
	rawTargetDir string,
	overwrite bool,
) (int, error) {
	kind := detectArchiveKind(rawArchivePath)
	if kind == archiveUnknown {
		return 0, &BadInputError{Message: "仅支持解压 .tar.gz、.tgz、.tar 或 .zip 格式压缩包"}
	}

	var extracted int
	err := c.withSFTP(ctx, false, func(sc *sftp.Client) error {
		archivePath, _, rErr := resolveRemotePath(sc, rawArchivePath)
		if rErr != nil {
			return rErr
		}
		arcInfo, sErr := sc.Stat(archivePath)
		if sErr != nil {
			return normalizeSFTPError(sErr, "读取压缩包信息失败")
		}
		if arcInfo.IsDir() || !arcInfo.Mode().IsRegular() {
			return &BadInputError{Message: "目标路径不是有效的压缩包文件"}
		}

		targetDir := path.Dir(archivePath)
		if strings.TrimSpace(rawTargetDir) != "" {
			td, _, tdErr := resolveRemotePath(sc, rawTargetDir)
			if tdErr != nil {
				return tdErr
			}
			targetDir = td
		}
		tdInfo, tdStatErr := sc.Lstat(targetDir)
		if tdStatErr != nil {
			return normalizeSFTPError(tdStatErr, "读取解压目标目录失败")
		}
		if tdInfo.Mode()&fs.ModeSymlink != 0 || !tdInfo.IsDir() {
			return &BadInputError{Message: "解压目标目录无效或为符号链接"}
		}

		if kind == archiveZip {
			n, zErr := c.extractZipViaSFTP(ctx, sc, archivePath, arcInfo.Size(), targetDir, overwrite)
			extracted = n
			return zErr
		}

		if arcInfo.Size() > directSFTPTarThreshold && c.runCmd != nil && c.openCmdStream != nil {
			n, sshHandled, tErr := c.extractLargeTarViaSSH(ctx, sc, archivePath, targetDir, overwrite)
			if sshHandled {
				extracted = n
				return tErr
			}
		}
		n, tErr := c.extractTarViaSFTP(ctx, sc, archivePath, kind == archiveTarGz, targetDir, overwrite)
		extracted = n
		return tErr
	})
	return extracted, normalizeSFTPError(err, "解压失败")
}

func (c *Client) extractZipViaSFTP(
	ctx context.Context,
	sc *sftp.Client,
	archivePath string,
	archiveSize int64,
	targetDir string,
	overwrite bool,
) (int, error) {
	return c.extractZipViaSFTPWithLimits(
		ctx,
		sc,
		archivePath,
		archiveSize,
		targetDir,
		overwrite,
		maxExtractSingleBytes,
		maxExtractTotalBytes,
	)
}

func (c *Client) extractZipViaSFTPWithLimits(
	ctx context.Context,
	sc *sftp.Client,
	archivePath string,
	archiveSize int64,
	targetDir string,
	overwrite bool,
	maxSingleBytes int64,
	maxTotalBytes int64,
) (int, error) {
	f, err := sc.Open(archivePath)
	if err != nil {
		return 0, normalizeSFTPError(err, "打开 .zip 压缩包失败")
	}
	stop := c.watchStalledSFTP(ctx, sc)
	defer func() {
		stop()
		_ = f.Close()
	}()

	zr, err := zip.NewReader(f, archiveSize)
	if err != nil {
		return 0, &BadInputError{Message: "解析 .zip 压缩包失败，文件可能已损坏"}
	}
	if len(zr.File) > maxExtractEntries {
		return 0, &BadInputError{Message: fmt.Sprintf("压缩包条目数超出 %d 上限", maxExtractEntries)}
	}

	type parsedZipItem struct {
		zf       *zip.File
		segments []string
		isDir    bool
	}
	items := make([]parsedZipItem, 0, len(zr.File))
	checkedDirs := make(map[string]bool)
	var totalBytes uint64

	// Pass 1：全量预检路径越界、软链与同名冲突，任何一项违规均保证零写入返回。
	for _, zf := range zr.File {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		mode := zf.Mode()
		if mode&fs.ModeSymlink != 0 {
			return 0, &BadInputError{Message: "压缩包包含符号链接条目，出于安全考虑已拒绝解压"}
		}
		if !zf.FileInfo().IsDir() && !mode.IsRegular() {
			return 0, &BadInputError{Message: "压缩包包含非常规设备/特殊文件条目，已拒绝解压"}
		}
		segs, isDir, skipRoot, vErr := validateArchiveMemberPath(zf.Name)
		if vErr != nil {
			return 0, vErr
		}
		if skipRoot {
			continue
		}
		if zf.FileInfo().IsDir() {
			isDir = true
		}
		if !isDir {
			if zf.UncompressedSize64 > uint64(maxSingleBytes) {
				return 0, &BadInputError{Message: "压缩包内单个文件超出 1 GiB 安全解压上限"}
			}
			totalBytes += zf.UncompressedSize64
			if totalBytes > uint64(maxTotalBytes) {
				return 0, &BadInputError{Message: "压缩包解压总大小超出 4 GiB 安全上限"}
			}
		}
		if cErr := verifyNoSymlinkChainAndCheckConflict(sc, targetDir, segs, isDir, overwrite, checkedDirs); cErr != nil {
			return 0, cErr
		}
		items = append(items, parsedZipItem{zf: zf, segments: segs, isDir: isDir})
	}

	// Pass 2：按序安全落盘，同时按实际解压写出字节数强制扣减全局总预算（防止伪造 ZIP Central Directory UncompressedSize 绕过总大小上限）
	count := 0
	remainingTotal := maxTotalBytes
	for _, item := range items {
		if err := ctx.Err(); err != nil {
			return count, err
		}
		if item.isDir {
			if err := ensureUploadParentDirs(ctx, sc, targetDir, item.segments); err != nil {
				return count, err
			}
			continue
		}
		rc, oErr := item.zf.Open()
		if oErr != nil {
			return count, fmt.Errorf("读取压缩包成员失败: %w", oErr)
		}
		fileCap := maxSingleBytes
		limitMsg := "压缩包内单个文件超出 1 GiB 安全解压上限"
		if remainingTotal < fileCap {
			fileCap = remainingTotal
			limitMsg = "压缩包解压总大小超出 4 GiB 安全上限"
		}
		written, wErr := writeExtractedFileSFTP(ctx, c, sc, targetDir, item.segments, item.zf.Mode(), rc, fileCap, limitMsg)
		_ = rc.Close()
		if wErr != nil {
			return count, wErr
		}
		remainingTotal -= written
		count++
	}
	return count, nil
}

func openTarStream(sc *sftp.Client, archivePath string, gzCompressed bool) (tr *tar.Reader, closeAll func(), err error) {
	f, oErr := sc.Open(archivePath)
	if oErr != nil {
		return nil, nil, normalizeSFTPError(oErr, "打开 tar 压缩包失败")
	}
	if !gzCompressed {
		return tar.NewReader(f), func() { _ = f.Close() }, nil
	}
	gz, gErr := gzip.NewReader(f)
	if gErr != nil {
		_ = f.Close()
		return nil, nil, &BadInputError{Message: "解析 gzip 压缩流失败，文件可能已损坏"}
	}
	return tar.NewReader(gz), func() {
		_ = gz.Close()
		_ = f.Close()
	}, nil
}

func (c *Client) extractTarViaSFTP(
	ctx context.Context,
	sc *sftp.Client,
	archivePath string,
	gzCompressed bool,
	targetDir string,
	overwrite bool,
) (int, error) {
	// Pass 1：扫描全部 tar Header，验证零越界、零软硬链接及冲突检查
	tr1, close1, err := openTarStream(sc, archivePath, gzCompressed)
	if err != nil {
		return 0, err
	}
	stop1 := c.watchStalledSFTP(ctx, sc)
	checkedDirs := make(map[string]bool)
	entriesSeen := 0
	var totalBytes int64
	for {
		if err := ctx.Err(); err != nil {
			stop1()
			close1()
			return 0, err
		}
		hdr, rErr := tr1.Next()
		if errors.Is(rErr, io.EOF) {
			break
		}
		if rErr != nil {
			stop1()
			close1()
			return 0, &BadInputError{Message: "解析 tar 归档头失败，文件可能已损坏"}
		}
		if hdr.Typeflag == tar.TypeXGlobalHeader || hdr.Typeflag == tar.TypeXHeader {
			continue
		}
		entriesSeen++
		if entriesSeen > maxExtractEntries {
			stop1()
			close1()
			return 0, &BadInputError{Message: fmt.Sprintf("压缩包条目数超出 %d 上限", maxExtractEntries)}
		}
		switch hdr.Typeflag {
		case tar.TypeSymlink, tar.TypeLink:
			stop1()
			close1()
			return 0, &BadInputError{Message: "压缩包包含符号链接或硬链接条目，出于安全考虑已拒绝解压"}
		case tar.TypeDir, tar.TypeReg, tar.TypeRegA:
		default:
			stop1()
			close1()
			return 0, &BadInputError{Message: "压缩包包含非常规设备/特殊文件条目，已拒绝解压"}
		}
		segs, isDir, skipRoot, vErr := validateArchiveMemberPath(hdr.Name)
		if vErr != nil {
			stop1()
			close1()
			return 0, vErr
		}
		if skipRoot {
			continue
		}
		if hdr.Typeflag == tar.TypeDir {
			isDir = true
		}
		if !isDir {
			if hdr.Size < 0 || hdr.Size > maxExtractSingleBytes {
				stop1()
				close1()
				return 0, &BadInputError{Message: "压缩包内单个文件超出 1 GiB 安全解压上限"}
			}
			totalBytes += hdr.Size
			if totalBytes > maxExtractTotalBytes {
				stop1()
				close1()
				return 0, &BadInputError{Message: "压缩包解压总大小超出 4 GiB 安全上限"}
			}
		}
		if cErr := verifyNoSymlinkChainAndCheckConflict(sc, targetDir, segs, isDir, overwrite, checkedDirs); cErr != nil {
			stop1()
			close1()
			return 0, cErr
		}
	}
	stop1()
	close1()

	// Pass 2：执行原子写入
	tr2, close2, err := openTarStream(sc, archivePath, gzCompressed)
	if err != nil {
		return 0, err
	}
	stop2 := c.watchStalledSFTP(ctx, sc)
	defer func() {
		stop2()
		close2()
	}()

	count := 0
	remainingTotal := int64(maxExtractTotalBytes)
	for {
		if err := ctx.Err(); err != nil {
			return count, err
		}
		hdr, rErr := tr2.Next()
		if errors.Is(rErr, io.EOF) {
			break
		}
		if rErr != nil {
			return count, fmt.Errorf("读取 tar 数据流失败: %w", rErr)
		}
		if hdr.Typeflag == tar.TypeXGlobalHeader || hdr.Typeflag == tar.TypeXHeader {
			continue
		}
		segs, isDir, skipRoot, vErr := validateArchiveMemberPath(hdr.Name)
		if vErr != nil {
			return count, vErr
		}
		if skipRoot {
			continue
		}
		if hdr.Typeflag == tar.TypeDir || isDir {
			if err := ensureUploadParentDirs(ctx, sc, targetDir, segs); err != nil {
				return count, err
			}
			continue
		}
		fileCap := int64(maxExtractSingleBytes)
		limitMsg := "压缩包内单个文件超出 1 GiB 安全解压上限"
		if remainingTotal < fileCap {
			fileCap = remainingTotal
			limitMsg = "压缩包解压总大小超出 4 GiB 安全上限"
		}
		written, err := writeExtractedFileSFTP(ctx, c, sc, targetDir, segs, hdr.FileInfo().Mode(), tr2, fileCap, limitMsg)
		if err != nil {
			return count, err
		}
		remainingTotal -= written
		count++
	}
	return count, nil
}

func (c *Client) extractLargeTarViaSSH(
	ctx context.Context,
	sc *sftp.Client,
	archivePath string,
	targetDir string,
	overwrite bool,
) (count int, handled bool, err error) {
	const tvfMarker = "===DEVDECK_TVF==="
	// 1) 先用 tar -tf 输出逐行路径；2) 再用 tar --numeric-owner -tvf 校验零软硬链接/设备文件以及单文件 <=1GiB / 总计 <=4GiB（大小列非纯数字时 fail closed exit 45，防止含空格用户名移位绕过）。
	qArc := shellSingleQuote(archivePath)
	checkScript := fmt.Sprintf(
		"LC_ALL=C tar -tf %s && printf '%s\\n' && { LC_ALL=C tar --numeric-owner -tvf %s || printf '===DEVDECK_TAR_ERR===\\n'; } | awk '$0==\"===DEVDECK_TAR_ERR===\"{exit 45} {c=substr($1,1,1); if((c!=\"-\" && c!=\"d\") || / link to /){exit 42}; if(index($2,\"/\")>0){if($3!~/^[0-9]+$/){exit 45}; sz=$3+0}else{if($5!~/^[0-9]+$/){exit 45}; sz=$5+0}; if(sz>%d){exit 43}; tot+=sz; if(tot>%d){exit 44}}'",
		qArc,
		tvfMarker,
		qArc,
		int64(maxExtractSingleBytes),
		int64(maxExtractTotalBytes),
	)
	rc, openErr := c.openCmdStream(ctx, wrapPOSIXShell(checkScript))
	if openErr != nil {
		if shouldFallbackFromSSHTar(openErr) {
			return 0, false, nil
		}
		return 0, true, openErr
	}
	scn := bufio.NewScanner(rc)
	scn.Buffer(make([]byte, 0, 64<<10), 256<<10)
	checkedDirs := make(map[string]bool)
	entries := 0
	fileCount := 0
	afterMarker := false
	for scn.Scan() {
		line := strings.TrimSuffix(scn.Text(), "\r")
		if line == "" {
			continue
		}
		if line == tvfMarker {
			afterMarker = true
			continue
		}
		if afterMarker {
			continue
		}
		// GNU tar 在 LC_ALL=C 下会把非 ASCII UTF-8（如中文路径）或控制字符转义为 \xxx，直接回退到纯 Go SFTP 解析原始 tar 头以确保软链与冲突校验绝对精确。
		if strings.ContainsRune(line, '\\') {
			_ = rc.Close()
			return 0, false, nil
		}
		entries++
		if entries > maxExtractEntries {
			_ = rc.Close()
			return 0, true, &BadInputError{Message: fmt.Sprintf("压缩包条目数超出 %d 上限", maxExtractEntries)}
		}
		segs, isDir, skipRoot, vErr := validateArchiveMemberPath(line)
		if vErr != nil {
			_ = rc.Close()
			return 0, true, vErr
		}
		if skipRoot {
			continue
		}
		if !isDir {
			fileCount++
		}
		if cErr := verifyNoSymlinkChainAndCheckConflict(sc, targetDir, segs, isDir, overwrite, checkedDirs); cErr != nil {
			_ = rc.Close()
			return 0, true, cErr
		}
	}
	checkErr := scn.Err()
	if closeErr := rc.Close(); checkErr == nil {
		checkErr = closeErr
	}
	if checkErr != nil {
		msg := checkErr.Error()
		switch {
		case strings.Contains(msg, "status 42"), strings.Contains(msg, "exit 42"):
			return 0, true, &BadInputError{Message: "压缩包包含符号链接、硬链接或特殊设备条目，已拒绝解压"}
		case strings.Contains(msg, "status 43"), strings.Contains(msg, "exit 43"):
			return 0, true, &BadInputError{Message: "压缩包内单个文件超出 1 GiB 安全解压上限"}
		case strings.Contains(msg, "status 44"), strings.Contains(msg, "exit 44"):
			return 0, true, &BadInputError{Message: "压缩包解压总大小超出 4 GiB 安全上限"}
		case shouldFallbackFromSSHTar(checkErr):
			return 0, false, nil
		default:
			lowerMsg := strings.ToLower(msg)
			if strings.Contains(lowerMsg, "unrecognized option") ||
				strings.Contains(lowerMsg, "unknown option") ||
				strings.Contains(lowerMsg, "invalid option") ||
				strings.Contains(lowerMsg, "illegal option") {
				return 0, false, nil
			}
			return 0, true, &BadInputError{Message: "校验 tar 压缩包失败，文件可能已损坏"}
		}
	}

	keepFlag := ""
	if !overwrite {
		keepFlag = "-k "
	}
	extScript := fmt.Sprintf(
		"LC_ALL=C tar -xf %s %s--no-same-owner --no-same-permissions -C %s",
		qArc,
		keepFlag,
		shellSingleQuote(targetDir),
	)
	out, cmdErr := c.runCmd(ctx, wrapPOSIXShell(extScript))
	if cmdErr != nil {
		lower := strings.ToLower(out + " " + cmdErr.Error())
		if strings.Contains(lower, "unrecognized option") ||
			strings.Contains(lower, "unknown option") ||
			strings.Contains(lower, "invalid option") ||
			strings.Contains(lower, "illegal option") {
			return 0, false, nil
		}
		msg := strings.TrimSpace(out)
		if msg == "" {
			msg = cmdErr.Error()
		}
		return 0, true, fmt.Errorf("远端 tar 解压失败: %s", msg)
	}
	return fileCount, true, nil
}
