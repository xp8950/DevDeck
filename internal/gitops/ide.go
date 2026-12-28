package gitops

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"

	"devdeck/internal/procutil"
)

// OpenIDEResult 描述在本地编辑器中打开源码文件的结果。
type OpenIDEResult struct {
	Editor string `json:"editor"`
	Path   string `json:"path"`
	Line   int    `json:"line"`
}

type ideCandidate struct {
	label string
	kind  string // jetbrains | vscode
	bin   string
}

// OpenInIDE 在严格校验目标文件位于 repoPath 目录内后，调用本地 IntelliJ IDEA / GoLand / VS Code 定位到指定行。
func OpenInIDE(repoPath, relPath string, line int, preferredEditor string) (OpenIDEResult, error) {
	cleanRepo, err := validateRepo(repoPath)
	if err != nil {
		return OpenIDEResult{}, err
	}
	cleanRel, err := sanitizeRelRepoPath(relPath)
	if err != nil {
		return OpenIDEResult{}, err
	}
	target := filepath.Join(cleanRepo, filepath.FromSlash(cleanRel))
	relCheck, err := filepath.Rel(cleanRepo, target)
	if err != nil || relCheck == ".." || strings.HasPrefix(relCheck, ".."+string(filepath.Separator)) || filepath.IsAbs(relCheck) {
		return OpenIDEResult{}, errors.New("目标源码路径越界")
	}
	info, err := os.Stat(target)
	if err != nil || !info.Mode().IsRegular() {
		return OpenIDEResult{}, fmt.Errorf("本地工作区未找到文件 %s（可能本地当前检出在未包含该文件的其他分支）", cleanRel)
	}
	canonTarget, err := canonicalPath(target)
	if err != nil {
		return OpenIDEResult{}, err
	}
	relCanon, err := filepath.Rel(cleanRepo, canonTarget)
	if err != nil || relCanon == ".." || strings.HasPrefix(relCanon, ".."+string(filepath.Separator)) || filepath.IsAbs(relCanon) {
		return OpenIDEResult{}, errors.New("目标源码软链越界，已拒绝打开")
	}
	if line <= 0 {
		line = 1
	}

	cand, err := detectLocalIDE(strings.ToLower(filepath.Ext(cleanRel)), strings.ToLower(strings.TrimSpace(preferredEditor)))
	if err != nil {
		return OpenIDEResult{}, err
	}

	var cmd *exec.Cmd
	if cand.kind == "jetbrains" {
		cmd = exec.Command(cand.bin, "--line", strconv.Itoa(line), canonTarget)
	} else {
		cmd = exec.Command(cand.bin, "-g", fmt.Sprintf("%s:%d", canonTarget, line))
	}
	procutil.HideConsole(cmd)
	if err := cmd.Start(); err != nil {
		return OpenIDEResult{}, fmt.Errorf("启动 %s 失败: %w", cand.label, err)
	}
	go func() {
		_ = cmd.Wait()
	}()

	return OpenIDEResult{
		Editor: cand.label,
		Path:   cleanRel,
		Line:   line,
	}, nil
}

func detectLocalIDE(ext, preferred string) (ideCandidate, error) {
	jbList := discoverJetBrainsIDEs(ext)
	vsList := discoverVSCode()

	var ordered []ideCandidate
	switch preferred {
	case "vscode", "code":
		ordered = append(ordered, vsList...)
		ordered = append(ordered, jbList...)
	case "idea", "jetbrains":
		ordered = append(ordered, jbList...)
		ordered = append(ordered, vsList...)
	default:
		if ext == ".ts" || ext == ".tsx" || ext == ".js" || ext == ".jsx" || ext == ".vue" || ext == ".css" {
			// 前端项目若未装 IDEA/WebStorm，VS Code 同样顺手；若装了 IDEA 也优先检查
			ordered = append(ordered, jbList...)
			ordered = append(ordered, vsList...)
		} else {
			ordered = append(ordered, jbList...)
			ordered = append(ordered, vsList...)
		}
	}

	if len(ordered) == 0 {
		return ideCandidate{}, errors.New("未在本机检测到 IntelliJ IDEA、GoLand 或 VS Code，请手动复制文件路径打开")
	}
	return ordered[0], nil
}

func discoverJetBrainsIDEs(ext string) []ideCandidate {
	var out []ideCandidate
	addIfExec := func(label, p string) {
		if p == "" {
			return
		}
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			for _, ex := range out {
				if samePath(ex.bin, p) {
					return
				}
			}
			out = append(out, ideCandidate{label: label, kind: "jetbrains", bin: p})
		}
	}

	if runtime.GOOS == "windows" {
		type productSpec struct {
			label   string
			exe     string
			globs   []string
			forExts []string
		}
		localApp := os.Getenv("LOCALAPPDATA")
		progFiles := os.Getenv("ProgramFiles")
		specs := []productSpec{
			{
				label:   "GoLand",
				exe:     "goland64.exe",
				forExts: []string{".go"},
				globs: []string{
					filepath.Join(localApp, "Programs", "GoLand*", "bin", "goland64.exe"),
					filepath.Join(localApp, "JetBrains", "Toolbox", "apps", "Goland", "*", "*", "bin", "goland64.exe"),
					filepath.Join(progFiles, "JetBrains", "GoLand*", "bin", "goland64.exe"),
					`D:\Program Files\JetBrains\GoLand*\bin\goland64.exe`,
				},
			},
			{
				label: "IntelliJ IDEA",
				exe:   "idea64.exe",
				globs: []string{
					filepath.Join(localApp, "Programs", "IntelliJ IDEA*", "bin", "idea64.exe"),
					filepath.Join(localApp, "JetBrains", "Toolbox", "apps", "IDEA-*", "*", "*", "bin", "idea64.exe"),
					filepath.Join(progFiles, "JetBrains", "IntelliJ IDEA*", "bin", "idea64.exe"),
					`D:\Program Files\JetBrains\IntelliJ IDEA*\bin\idea64.exe`,
					`D:\IntelliJ IDEA*\bin\idea64.exe`,
					`C:\IntelliJ IDEA*\bin\idea64.exe`,
				},
			},
			{
				label:   "WebStorm",
				exe:     "webstorm64.exe",
				forExts: []string{".ts", ".tsx", ".js", ".jsx", ".vue"},
				globs: []string{
					filepath.Join(localApp, "Programs", "WebStorm*", "bin", "webstorm64.exe"),
					filepath.Join(progFiles, "JetBrains", "WebStorm*", "bin", "webstorm64.exe"),
					`D:\Program Files\JetBrains\WebStorm*\bin\webstorm64.exe`,
				},
			},
		}

		for _, sp := range specs {
			if len(sp.forExts) > 0 && !slices.Contains(sp.forExts, ext) {
				continue
			}
			if lp, err := exec.LookPath(sp.exe); err == nil {
				addIfExec(sp.label, lp)
			}
			for _, pattern := range sp.globs {
				matches, err := filepath.Glob(pattern)
				if err != nil || len(matches) == 0 {
					continue
				}
				slices.Sort(matches)
				for i := len(matches) - 1; i >= 0; i-- {
					addIfExec(sp.label, matches[i])
				}
			}
		}
		return out
	}

	for _, item := range []struct{ label, cmd string }{
		{"GoLand", "goland"},
		{"IntelliJ IDEA", "idea"},
	} {
		if lp, err := exec.LookPath(item.cmd); err == nil {
			addIfExec(item.label, lp)
		}
	}
	return out
}

func discoverVSCode() []ideCandidate {
	var out []ideCandidate
	addIfExec := func(p string) {
		if p == "" {
			return
		}
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			out = append(out, ideCandidate{label: "VS Code", kind: "vscode", bin: p})
		}
	}
	if runtime.GOOS == "windows" {
		if lp, err := exec.LookPath("code.cmd"); err == nil {
			addIfExec(lp)
		}
		localApp := os.Getenv("LOCALAPPDATA")
		progFiles := os.Getenv("ProgramFiles")
		for _, p := range []string{
			filepath.Join(localApp, "Programs", "Microsoft VS Code", "bin", "code.cmd"),
			filepath.Join(progFiles, "Microsoft VS Code", "bin", "code.cmd"),
			`D:\Program Files\Microsoft VS Code\bin\code.cmd`,
			`D:\Microsoft VS Code\bin\code.cmd`,
		} {
			addIfExec(p)
		}
		return out
	}
	if lp, err := exec.LookPath("code"); err == nil {
		addIfExec(lp)
	}
	return out
}
