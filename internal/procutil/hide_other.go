//go:build !windows

// Package procutil 提供跨平台的子进程运行辅助函数。
package procutil

import (
	"os/exec"
	"time"
)

// HideConsole 在非 Windows 平台上无需隐藏控制台窗口。
func HideConsole(_ *exec.Cmd) {}

// PrepareCommand 配置子进程取消后的管道排空等待上限。
func PrepareCommand(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	cmd.WaitDelay = 2 * time.Second
}
