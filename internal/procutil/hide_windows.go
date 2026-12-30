//go:build windows

// Package procutil 提供跨平台的子进程运行辅助函数。
package procutil

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"strconv"
	"syscall"
	"time"
	"unsafe"
)

const (
	createNoWindow          = 0x08000000
	processTerminate        = 0x0001
	processQueryLimitedInfo = 0x1000
)

// HideConsole 在 Windows 上为 GUI 宿主启动的命令行子进程隐藏控制台窗口，避免弹出黑框闪烁。
func HideConsole(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: createNoWindow,
	}
}

func snapshotChildrenMap() (map[uint32][]uint32, error) {
	snap, err := syscall.CreateToolhelp32Snapshot(syscall.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil, err
	}
	defer syscall.CloseHandle(snap)

	var pe syscall.ProcessEntry32
	pe.Size = uint32(unsafe.Sizeof(pe))
	if err := syscall.Process32First(snap, &pe); err != nil {
		return nil, err
	}

	children := make(map[uint32][]uint32, 64)
	for {
		if pe.ProcessID > 4 && pe.ProcessID != pe.ParentProcessID {
			children[pe.ParentProcessID] = append(children[pe.ParentProcessID], pe.ProcessID)
		}
		pe.Size = uint32(unsafe.Sizeof(pe))
		if err := syscall.Process32Next(snap, &pe); err != nil {
			break
		}
	}
	return children, nil
}

func collectDescendants(children map[uint32][]uint32, roots []uint32, selfPID uint32) []uint32 {
	visited := make(map[uint32]bool, len(roots)+8)
	queue := make([]uint32, 0, len(roots)+8)
	for _, r := range roots {
		if r > 4 && r != selfPID && !visited[r] {
			visited[r] = true
			queue = append(queue, r)
		}
	}
	var out []uint32
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		for _, child := range children[cur] {
			if child <= 4 || child == selfPID || visited[child] {
				continue
			}
			visited[child] = true
			out = append(out, child)
			queue = append(queue, child)
		}
	}
	return out
}

func filetimeToUint64(ft syscall.Filetime) uint64 {
	return uint64(ft.HighDateTime)<<32 | uint64(ft.LowDateTime)
}

func isChildCreatedOnOrAfterRoot(child, root syscall.Filetime) bool {
	return filetimeToUint64(child) >= filetimeToUint64(root)
}

func getProcessCreationTime(h syscall.Handle) (syscall.Filetime, bool) {
	var creation, exit, kernel, user syscall.Filetime
	if err := syscall.GetProcessTimes(h, &creation, &exit, &kernel, &user); err != nil {
		return syscall.Filetime{}, false
	}
	return creation, true
}

func openVerifiedDescendant(pid uint32, rootCreation syscall.Filetime, verifyCreation bool) (syscall.Handle, bool) {
	if verifyCreation {
		h, err := syscall.OpenProcess(processTerminate|processQueryLimitedInfo, false, pid)
		if err != nil {
			return 0, false
		}
		childCreation, ok := getProcessCreationTime(h)
		if !ok || !isChildCreatedOnOrAfterRoot(childCreation, rootCreation) {
			_ = syscall.CloseHandle(h)
			return 0, false
		}
		return h, true
	}
	h, err := syscall.OpenProcess(processTerminate, false, pid)
	if err != nil {
		return 0, false
	}
	return h, true
}

func killProcessTreeNative(proc *os.Process) error {
	if proc == nil || proc.Pid <= 0 {
		return nil
	}
	rootPID := uint32(proc.Pid)
	selfPID := uint32(os.Getpid())

	var rootCreation syscall.Filetime
	hasRootCreation := false
	if rootHandle, err := syscall.OpenProcess(processQueryLimitedInfo, false, rootPID); err == nil {
		rootCreation, hasRootCreation = getProcessCreationTime(rootHandle)
		_ = syscall.CloseHandle(rootHandle)
	}

	children1, snapErr := snapshotChildrenMap()
	if snapErr != nil {
		killCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		killCmd := exec.CommandContext(killCtx, "taskkill", "/T", "/F", "/PID", strconv.Itoa(proc.Pid))
		HideConsole(killCmd)
		if err := killCmd.Run(); err == nil {
			return nil
		}
		return proc.Kill()
	}

	// 在终止父进程前先打开并校验子孙进程创建时间，防止陈旧 ParentProcessID / PID 复用误杀更早启动的无关进程。
	desc1 := collectDescendants(children1, []uint32{rootPID}, selfPID)
	handles := make([]syscall.Handle, 0, len(desc1))
	pinnedSeeds := make([]uint32, 0, len(desc1)+1)
	pinnedSeeds = append(pinnedSeeds, rootPID)
	for _, pid := range desc1 {
		if h, ok := openVerifiedDescendant(pid, rootCreation, hasRootCreation); ok {
			handles = append(handles, h)
			pinnedSeeds = append(pinnedSeeds, pid)
		}
	}

	// 先终止根父进程阻止继续派生，再基于已持有句柄锁定的种子 PID 做补扫。
	killErr := proc.Kill()
	if errors.Is(killErr, os.ErrProcessDone) {
		killErr = nil
	}

	if children2, err2 := snapshotChildrenMap(); err2 == nil {
		for _, pid := range collectDescendants(children2, pinnedSeeds, selfPID) {
			if h, ok := openVerifiedDescendant(pid, rootCreation, hasRootCreation); ok {
				_ = syscall.TerminateProcess(h, 1)
				_ = syscall.CloseHandle(h)
			}
		}
	}

	for _, h := range handles {
		_ = syscall.TerminateProcess(h, 1)
		_ = syscall.CloseHandle(h)
	}
	return killErr
}

// PrepareCommand 配置隐藏控制台、管道排空等待上限及取消时的整棵子进程树强杀钩子。
func PrepareCommand(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	HideConsole(cmd)
	cmd.WaitDelay = 2 * time.Second
	if cmd.Cancel != nil {
		cmd.Cancel = func() error {
			return killProcessTreeNative(cmd.Process)
		}
	}
}
