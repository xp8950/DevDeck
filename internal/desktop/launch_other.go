//go:build !windows

package desktop

import (
	"os/exec"
	"runtime"
)

// OpenAppWindow 使用平台默认的浏览器启动器打开 url。
func OpenAppWindow(url string, _ bool) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", url)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}
