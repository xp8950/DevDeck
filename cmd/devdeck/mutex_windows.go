//go:build windows

package main

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

const (
	defaultMutexName  = `Local\DevDeckSingleInstanceMutex`
	errorAlreadyExist = syscall.Errno(183)
	mbIconError       = 0x00000010
)

var (
	kernel32        = syscall.NewLazyDLL("kernel32.dll")
	procCreateMutex = kernel32.NewProc("CreateMutexW")
	procCloseHandle = kernel32.NewProc("CloseHandle")

	user32         = syscall.NewLazyDLL("user32.dll")
	procMessageBox = user32.NewProc("MessageBoxW")
)

func mutexNameForDataDir(dataDir string) string {
	if samePath(dataDir, defaultDataDir()) {
		return defaultMutexName
	}
	absTarget, err := filepath.Abs(dataDir)
	if err != nil {
		absTarget = dataDir
	}
	sum := sha256.Sum256([]byte(strings.ToLower(filepath.Clean(absTarget))))
	return `Local\DevDeck-` + hex.EncodeToString(sum[:8])
}

func acquireInstanceMutex(dataDir string) (release func(), alreadyRunning bool, err error) {
	name, err := syscall.UTF16PtrFromString(mutexNameForDataDir(dataDir))
	if err != nil {
		return func() {}, false, err
	}
	handle, _, callErr := procCreateMutex.Call(0, 0, uintptr(unsafe.Pointer(name)))
	if handle == 0 {
		return func() {}, false, callErr
	}
	if errors.Is(callErr, errorAlreadyExist) {
		_, _, _ = procCloseHandle.Call(handle)
		return func() {}, true, nil
	}
	return func() {
		_, _, _ = procCloseHandle.Call(handle)
	}, false, nil
}

func notifyFatalError(title, msg string) {
	tPtr, err1 := syscall.UTF16PtrFromString(title)
	mPtr, err2 := syscall.UTF16PtrFromString(msg)
	if err1 != nil || err2 != nil {
		return
	}
	_, _, _ = procMessageBox.Call(0, uintptr(unsafe.Pointer(mPtr)), uintptr(unsafe.Pointer(tPtr)), mbIconError)
}
