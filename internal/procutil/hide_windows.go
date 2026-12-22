//go:build windows

// Package procutil 提供跨平台的子进程运行辅助函数。
package procutil

import (
	"os/exec"
	"syscall"
)

const createNoWindow = 0x08000000

// HideConsole 在 Windows 上为 GUI 宿主启动的命令行子进程隐藏控制台窗口，避免弹出黑框闪烁。
func HideConsole(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: createNoWindow,
	}
}
