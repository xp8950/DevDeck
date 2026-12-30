//go:build windows

package desktop

import (
	"os"
	"os/exec"
	"path/filepath"

	"devdeck/internal/procutil"
)

func candidateBrowsers() []string {
	var paths []string
	add := func(envKey string, rest ...string) {
		if base := os.Getenv(envKey); base != "" {
			paths = append(paths, filepath.Join(append([]string{base}, rest...)...))
		}
	}
	add("ProgramFiles(x86)", "Microsoft", "Edge", "Application", "msedge.exe")
	add("ProgramFiles", "Microsoft", "Edge", "Application", "msedge.exe")
	add("ProgramFiles", "Google", "Chrome", "Application", "chrome.exe")
	add("ProgramFiles(x86)", "Google", "Chrome", "Application", "chrome.exe")
	add("LOCALAPPDATA", "Google", "Chrome", "Application", "chrome.exe")
	return paths
}

// OpenAppWindow 以 --app 模式启动 Edge 或 Chrome 使界面呈现类似桌面窗口的效果，
// 若均未找到则回退到系统默认浏览器。
func OpenAppWindow(url string, useBrowserTab bool) error {
	if !useBrowserTab {
		for _, bin := range candidateBrowsers() {
			if _, err := os.Stat(bin); err == nil {
				cmd := exec.Command(bin, "--app="+url, "--window-size=1440,900")
				if err := cmd.Start(); err == nil {
					_ = cmd.Process.Release()
					return nil
				}
			}
		}
	}
	cmd := exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	procutil.HideConsole(cmd)
	if err := cmd.Start(); err != nil {
		return err
	}
	_ = cmd.Process.Release()
	return nil
}
