//go:build windows

package docker

import (
	"context"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"devdeck/internal/buildinfo"
	"devdeck/internal/capped"
	"devdeck/internal/procutil"
	"github.com/Microsoft/go-winio"
)

const localPipePath = `\\.\pipe\docker_engine`

func resolveLocalStackDir(baseDir, project, requested string) (string, error) {
	baseAbs, err := filepath.Abs(baseDir)
	if err != nil {
		return "", err
	}
	if requested == "" || strings.HasPrefix(requested, "/") {
		return filepath.Join(baseAbs, project), nil
	}
	target := requested
	if !filepath.IsAbs(target) {
		target = filepath.Join(baseAbs, target)
	}
	targetAbs, err := filepath.Abs(target)
	if err != nil {
		return "", &BadInputError{Message: "非法部署目录路径"}
	}
	rel, err := filepath.Rel(baseAbs, targetAbs)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", &BadInputError{Message: fmt.Sprintf("本机部署目录必须位于 %s 下", baseAbs)}
	}
	return targetAbs, nil
}

func localStacksBaseDir() (string, error) {
	cfgDir, err := os.UserConfigDir()
	if err != nil || cfgDir == "" {
		return "", fmt.Errorf("无法定位本机配置目录: %w", err)
	}
	return filepath.Join(cfgDir, buildinfo.AppName, "stacks"), nil
}

func runLocalComposeCmd(ctx context.Context, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, "docker", args...)
	procutil.HideConsole(cmd)
	cmd.WaitDelay = 2 * time.Second
	buf := capped.New(maxSSHCmdOutputBytes)
	cmd.Stdout = buf
	cmd.Stderr = buf
	err := cmd.Run()
	return buf.String(), err
}

// ConnectLocal 通过命名管道连接 Windows 上的 Docker Desktop。
func ConnectLocal() *Client {
	c := NewClient(func(ctx context.Context, _, _ string) (net.Conn, error) {
		timeout := 5 * time.Second
		if dl, ok := ctx.Deadline(); ok {
			if rem := time.Until(dl); rem > 0 && rem < timeout {
				timeout = rem
			}
		}
		return winio.DialPipe(localPipePath, &timeout)
	}, "local-npipe", nil)
	c.execCompose = func(ctx context.Context, opts composeExecOptions) (string, error) {
		baseDir, err := localStacksBaseDir()
		if err != nil {
			return "", err
		}
		targetDir, err := resolveLocalStackDir(baseDir, opts.Project, opts.Dir)
		if err != nil {
			return "", err
		}
		if err := os.MkdirAll(targetDir, 0o700); err != nil {
			return "", err
		}
		fileName := opts.FileName
		if fileName == "" {
			fileName = "docker-compose.yml"
		}
		file := filepath.Join(targetDir, fileName)
		if err := os.WriteFile(file, []byte(opts.YAML), 0o600); err != nil {
			return "", err
		}
		var combined strings.Builder
		if opts.Pull {
			pullOut, pullErr := runLocalComposeCmd(ctx, "compose", "-f", file, "-p", opts.Project, "pull")
			combined.WriteString(pullOut)
			if pullErr != nil {
				return combined.String(), fmt.Errorf("拉取 Compose 镜像失败: %w\n%s", pullErr, strings.TrimSpace(pullOut))
			}
		}
		upOut, upErr := runLocalComposeCmd(ctx, "compose", "-f", file, "-p", opts.Project, "up", "-d", "--remove-orphans")
		combined.WriteString(upOut)
		if upErr != nil {
			return combined.String(), fmt.Errorf("部署 Compose 失败: %w\n%s", upErr, strings.TrimSpace(combined.String()))
		}
		return combined.String(), nil
	}
	c.readComposeFile = func(_ context.Context, targetPath string) (string, error) {
		baseDir, err := localStacksBaseDir()
		if err != nil {
			return "", err
		}
		baseAbs, err := filepath.Abs(baseDir)
		if err != nil {
			return "", err
		}
		if resolvedBase, sErr := filepath.EvalSymlinks(baseAbs); sErr == nil {
			baseAbs = resolvedBase
		}
		fileAbs, err := filepath.Abs(filepath.Clean(targetPath))
		if err != nil {
			return "", &BadInputError{Message: "非法编排文件路径"}
		}
		if !validComposeFileNameRe.MatchString(filepath.Base(fileAbs)) {
			return "", &BadInputError{Message: "非法编排文件后缀"}
		}
		if resolvedFile, sErr := filepath.EvalSymlinks(fileAbs); sErr == nil {
			fileAbs = resolvedFile
		}
		rel, err := filepath.Rel(baseAbs, fileAbs)
		if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
			return "", &BadInputError{Message: "出于安全保护，本机模式仅支持在线编辑通过 DevDeck 部署的编排文件"}
		}
		fi, err := os.Stat(fileAbs)
		if err != nil {
			return "", &BadInputError{Message: "本机编排文件不存在"}
		}
		if fi.Size() > MaxSFTPEditBytes {
			return "", &BadInputError{Message: "编排文件超过 2MB 上限，无法在线编辑"}
		}
		raw, err := os.ReadFile(fileAbs)
		if err != nil {
			return "", err
		}
		return string(raw), nil
	}
	c.downCompose = func(ctx context.Context, project, _, _ string) (string, error) {
		out, err := runLocalComposeCmd(ctx, "compose", "-p", project, "down", "--remove-orphans")
		if err != nil {
			return out, fmt.Errorf("下线 Compose 项目失败: %w\n%s", err, strings.TrimSpace(out))
		}
		return out, nil
	}
	return c
}
