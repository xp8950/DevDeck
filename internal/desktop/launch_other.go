//go:build !windows

package desktop

import (
	"os/exec"
	"runtime"
)

// FocusExistingWindow 非 Windows 平台暂不接管原生窗口置顶。
func FocusExistingWindow(_ int) bool {
	return false
}

// NotifyWorkflowAlert 非 Windows 平台暂不发送系统托盘通知。
func NotifyWorkflowAlert(_, _, _, _ string) {}

// RunAppWindow 非 Windows 平台默认回退至外部浏览器启动。
func RunAppWindow(_ WindowConfig) (bool, error) {
	return false, nil
}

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
