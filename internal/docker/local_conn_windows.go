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
	c.execShell = func(ctx context.Context, project, dir, yamlContent string) (string, error) {
		cfgDir, err := os.UserConfigDir()
		if err != nil || cfgDir == "" {
			return "", fmt.Errorf("无法定位本机配置目录: %w", err)
		}
		baseDir := filepath.Join(cfgDir, buildinfo.AppName, "stacks")
		targetDir, err := resolveLocalStackDir(baseDir, project, dir)
		if err != nil {
			return "", err
		}
		if err := os.MkdirAll(targetDir, 0o700); err != nil {
			return "", err
		}
		file := filepath.Join(targetDir, "docker-compose.yml")
		if err := os.WriteFile(file, []byte(yamlContent), 0o600); err != nil {
			return "", err
		}
		cmd := exec.CommandContext(ctx, "docker", "compose", "-f", file, "-p", project, "up", "-d")
		procutil.HideConsole(cmd)
		cmd.WaitDelay = 2 * time.Second
		buf := capped.New(maxSSHCmdOutputBytes)
		cmd.Stdout = buf
		cmd.Stderr = buf
		if err := cmd.Run(); err != nil {
			out := buf.String()
			return out, fmt.Errorf("部署 Compose 失败: %w\n%s", err, strings.TrimSpace(out))
		}
		return buf.String(), nil
	}
	return c
}
