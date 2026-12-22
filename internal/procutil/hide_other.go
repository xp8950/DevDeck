//go:build !windows

// Package procutil 提供跨平台的子进程运行辅助函数。
package procutil

import "os/exec"

// HideConsole 在非 Windows 平台上无需隐藏控制台窗口。
func HideConsole(_ *exec.Cmd) {}
