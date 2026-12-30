package docker

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"net/http"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

// StackSummary 按 com.docker.compose.project 聚合同一 Compose 项目下的容器。
type StackSummary struct {
	Name       string             `json:"name"`
	WorkingDir string             `json:"workingDir"`
	ConfigFile string             `json:"configFile"`
	Total      int                `json:"total"`
	Running    int                `json:"running"`
	Abnormal   int                `json:"abnormal"`
	Containers []ContainerSummary `json:"containers"`
}

// ComposeDeployInput 定义通过 SSH 或本地 `docker compose` 部署或更新 YAML 编排项目的参数。
type ComposeDeployInput struct {
	Name       string `json:"name"`
	YAML       string `json:"yaml"`
	WorkingDir string `json:"workingDir"`
	ConfigFile string `json:"configFile,omitempty"`
	Pull       bool   `json:"pull,omitempty"`
}

// StackConfigResult 返回已存在 Compose 项目的主 YAML 配置文本与定位路径。
type StackConfigResult struct {
	Name       string `json:"name"`
	WorkingDir string `json:"workingDir"`
	ConfigFile string `json:"configFile"`
	ConfigPath string `json:"configPath"`
	YAML       string `json:"yaml"`
}

type composeExecOptions struct {
	Project  string
	Dir      string
	FileName string
	YAML     string
	Pull     bool
}

var (
	validStackNameRe       = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`)
	validComposeFileNameRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\.ya?ml$`)
)

// ListStacks 按 `com.docker.compose.project` 标签聚合容器列表。
func (c *Client) ListStacks(ctx context.Context) ([]StackSummary, error) {
	var raw []rawContainer
	if err := c.doJSON(ctx, http.MethodGet, "/containers/json?all=1", nil, &raw); err != nil {
		return nil, err
	}

	byProject := make(map[string]*StackSummary)
	for _, item := range raw {
		proj := item.Labels["com.docker.compose.project"]
		if proj == "" {
			continue
		}
		st, ok := byProject[proj]
		if !ok {
			st = &StackSummary{
				Name:       proj,
				WorkingDir: item.Labels["com.docker.compose.project.working_dir"],
				ConfigFile: item.Labels["com.docker.compose.project.config_files"],
				Containers: make([]ContainerSummary, 0),
			}
			byProject[proj] = st
		}
		summary := toContainerSummary(item, true)
		st.Total++
		if strings.EqualFold(item.State, "running") && !summary.Abnormal {
			st.Running++
		}
		if summary.Abnormal {
			st.Abnormal++
		}
		st.Containers = append(st.Containers, summary)
	}

	out := make([]StackSummary, 0, len(byProject))
	for _, st := range byProject {
		slices.SortFunc(st.Containers, func(a, b ContainerSummary) int {
			return cmp.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
		})
		out = append(out, *st)
	}
	slices.SortFunc(out, func(a, b StackSummary) int {
		if d := cmp.Compare(b.Abnormal, a.Abnormal); d != 0 {
			return d
		}
		return cmp.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
	})
	return out, nil
}

// ValidateStackName 在创建文件或执行 docker compose 前校验项目名称。
func ValidateStackName(name string) error {
	if !validStackNameRe.MatchString(strings.TrimSpace(name)) {
		return &BadInputError{Message: "编排项目名称仅允许字母、数字、中划线和下划线，且以字母或数字开头"}
	}
	return nil
}

// StackAction 对 Compose 编排项目下的所有容器执行启动、停止或重启操作。
func (c *Client) StackAction(ctx context.Context, stackName, action string) error {
	if !isValidLifecycleAction(action) {
		return &BadInputError{Message: fmt.Sprintf("不支持的编排操作: %s", action)}
	}
	stacks, err := c.ListStacks(ctx)
	if err != nil {
		return err
	}
	for _, st := range stacks {
		if st.Name != stackName {
			continue
		}
		var firstErr error
		for _, ctr := range st.Containers {
			if err := c.ContainerAction(ctx, ctr.ID, action); err != nil && firstErr == nil {
				firstErr = err
			}
		}
		return firstErr
	}
	return &APIError{StatusCode: http.StatusNotFound, Message: fmt.Sprintf("未找到 Compose 项目: %s", stackName)}
}

func firstComposeConfigToken(raw string) string {
	for _, part := range strings.Split(raw, ",") {
		if t := strings.TrimSpace(part); t != "" {
			return t
		}
	}
	return ""
}

func isWindowsStylePath(p string) bool {
	return strings.Contains(p, `\`) || (len(p) >= 2 && p[1] == ':')
}

func normalizeComposeFileName(expectedDir, rawConfig string) (string, error) {
	token := firstComposeConfigToken(rawConfig)
	if token == "" {
		return "docker-compose.yml", nil
	}
	if strings.ContainsAny(token, "\x00\r\n") {
		return "", &BadInputError{Message: "Compose 配置文件名包含非法字符"}
	}
	for _, seg := range strings.FieldsFunc(token, func(r rune) bool { return r == '/' || r == '\\' }) {
		if seg == ".." {
			return "", &BadInputError{Message: "Compose 配置文件路径不能包含 .."}
		}
	}

	baseName := token
	if strings.ContainsAny(token, `/\`) {
		if isWindowsStylePath(token) || isWindowsStylePath(expectedDir) {
			cleaned := filepath.Clean(token)
			baseName = filepath.Base(cleaned)
			if expectedDir != "" && !strings.HasPrefix(expectedDir, "/") {
				if !strings.EqualFold(filepath.Clean(filepath.Dir(cleaned)), filepath.Clean(expectedDir)) {
					return "", &BadInputError{Message: "Compose 配置文件路径与工作目录不一致"}
				}
			}
		} else {
			cleaned := path.Clean(token)
			baseName = path.Base(cleaned)
			if expectedDir != "" && path.Clean(path.Dir(cleaned)) != path.Clean(expectedDir) {
				return "", &BadInputError{Message: "Compose 配置文件路径与工作目录不一致"}
			}
		}
	}
	if !validComposeFileNameRe.MatchString(baseName) {
		return "", &BadInputError{Message: "Compose 配置文件名不合法（仅允许字母、数字、点、中划线、下划线且以 .yml/.yaml 结尾）"}
	}
	return baseName, nil
}

// DeployComposeStack 将 Compose YAML 写入目标目录并执行可选 pull 及 `docker compose up -d --remove-orphans`。
func (c *Client) DeployComposeStack(ctx context.Context, in ComposeDeployInput) (string, error) {
	doneOp := c.beginOp()
	defer doneOp()

	in.Name = strings.TrimSpace(in.Name)
	if err := ValidateStackName(in.Name); err != nil {
		return "", err
	}
	if strings.TrimSpace(in.YAML) == "" {
		return "", &BadInputError{Message: "Compose YAML 内容不能为空"}
	}
	if c.execCompose == nil {
		return "", &BadInputError{Message: "当前连接模式不支持直接部署 Compose YAML"}
	}
	dir := strings.TrimSpace(in.WorkingDir)
	if strings.ContainsAny(dir, "\x00\r\n") {
		return "", &BadInputError{Message: "部署目录路径包含非法控制字符"}
	}
	isLocalPipe := c.transport == "local-npipe"
	if dir == "" {
		dir = "/opt/devdeck/stacks/" + in.Name
	} else if isWindowsStylePath(dir) {
		if !isLocalPipe {
			return "", &BadInputError{Message: "远程 Linux 主机部署目录必须使用 POSIX 路径（如 /opt/stacks/app）"}
		}
	} else {
		cleanDir, err := validateRemotePath(dir)
		if err != nil {
			return "", err
		}
		dir = cleanDir
	}
	fileName, err := normalizeComposeFileName(dir, in.ConfigFile)
	if err != nil {
		return "", err
	}
	return c.execCompose(ctx, composeExecOptions{
		Project:  in.Name,
		Dir:      dir,
		FileName: fileName,
		YAML:     in.YAML,
		Pull:     in.Pull,
	})
}

func (c *Client) findStack(ctx context.Context, stackName string) (StackSummary, error) {
	target := strings.TrimSpace(stackName)
	if target == "" || strings.ContainsAny(target, "\x00\r\n") {
		return StackSummary{}, &BadInputError{Message: "无效的 Compose 项目名称"}
	}
	stacks, err := c.ListStacks(ctx)
	if err != nil {
		return StackSummary{}, err
	}
	for _, st := range stacks {
		if st.Name == target {
			return st, nil
		}
	}
	return StackSummary{}, &APIError{StatusCode: http.StatusNotFound, Message: fmt.Sprintf("未找到 Compose 项目: %s", target)}
}

// ReadStackConfig 读取已存在 Compose 编排项目的主 YAML 配置文件内容。
func (c *Client) ReadStackConfig(ctx context.Context, stackName string) (StackConfigResult, error) {
	doneOp := c.beginOp()
	defer doneOp()

	st, err := c.findStack(ctx, stackName)
	if err != nil {
		return StackConfigResult{}, err
	}

	firstFile := firstComposeConfigToken(st.ConfigFile)
	workDir := strings.TrimSpace(st.WorkingDir)

	if c.readComposeFile != nil {
		targetPath := firstFile
		if targetPath == "" && workDir != "" {
			if isWindowsStylePath(workDir) {
				targetPath = filepath.Join(workDir, "docker-compose.yml")
			} else {
				targetPath = path.Join(workDir, "docker-compose.yml")
			}
		}
		if targetPath == "" {
			return StackConfigResult{}, &BadInputError{Message: "该项目未记录 Compose 配置文件路径"}
		}
		content, rErr := c.readComposeFile(ctx, targetPath)
		if rErr != nil {
			return StackConfigResult{}, rErr
		}
		baseName := path.Base(strings.ReplaceAll(targetPath, `\`, "/"))
		if workDir == "" {
			if isWindowsStylePath(targetPath) {
				workDir = filepath.Dir(targetPath)
			} else {
				workDir = path.Dir(targetPath)
			}
		}
		return StackConfigResult{
			Name:       st.Name,
			WorkingDir: workDir,
			ConfigFile: baseName,
			ConfigPath: targetPath,
			YAML:       content,
		}, nil
	}

	if !c.SupportsSFTP() {
		return StackConfigResult{}, &BadInputError{Message: "当前连接不支持读取宿主机 Compose 配置文件"}
	}

	isPosixOrHomeDir := func(p string) bool {
		return strings.HasPrefix(p, "/") || p == "~" || strings.HasPrefix(p, "~/")
	}

	var candidates []string
	if firstFile != "" {
		baseCheck := path.Base(strings.ReplaceAll(firstFile, `\`, "/"))
		if validComposeFileNameRe.MatchString(baseCheck) {
			if isPosixOrHomeDir(firstFile) {
				candidates = append(candidates, firstFile)
			} else if workDir != "" && isPosixOrHomeDir(workDir) {
				candidates = append(candidates, path.Join(workDir, firstFile))
			}
		}
	}
	if workDir != "" && isPosixOrHomeDir(workDir) {
		for _, stdName := range []string{"compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"} {
			p := path.Join(workDir, stdName)
			if !slices.Contains(candidates, p) {
				candidates = append(candidates, p)
			}
		}
	}
	if len(candidates) == 0 {
		return StackConfigResult{}, &BadInputError{Message: "该容器未记录宿主机 Compose 配置文件路径"}
	}

	var lastErr error
	for _, cand := range candidates {
		cleanCand, vErr := validateRemotePath(cand)
		if vErr != nil {
			lastErr = vErr
			continue
		}
		res, rErr := c.ReadTextFile(ctx, cleanCand, MaxSFTPEditBytes)
		if rErr != nil {
			lastErr = rErr
			if errors.Is(rErr, ErrFileNotFound) {
				continue
			}
			break
		}
		if res.IsBinary || res.Truncated {
			return StackConfigResult{}, &BadInputError{Message: "Compose 配置文件过大或非纯文本格式，无法在线编辑"}
		}
		resolvedDir := workDir
		if resolvedDir == "" {
			resolvedDir = path.Dir(res.Path)
		}
		return StackConfigResult{
			Name:       st.Name,
			WorkingDir: resolvedDir,
			ConfigFile: path.Base(res.Path),
			ConfigPath: res.Path,
			YAML:       res.Content,
		}, nil
	}
	if errors.Is(lastErr, ErrFileNotFound) {
		return StackConfigResult{}, &BadInputError{Message: fmt.Sprintf("宿主机上的编排文件已不存在 (%s)", candidates[0])}
	}
	if errors.Is(lastErr, ErrPermissionDenied) {
		return StackConfigResult{}, &BadInputError{Message: "当前 SSH 用户没有读取该编排文件的权限"}
	}
	return StackConfigResult{}, lastErr
}

// DownComposeStack 执行 `docker compose down --remove-orphans` 停止并下线编排项目容器与默认网络。
func (c *Client) DownComposeStack(ctx context.Context, stackName string) (string, error) {
	doneOp := c.beginOp()
	defer doneOp()

	st, err := c.findStack(ctx, stackName)
	if err != nil {
		return "", err
	}
	workDir := strings.TrimSpace(st.WorkingDir)
	firstFile := firstComposeConfigToken(st.ConfigFile)
	fileName := ""
	if firstFile != "" {
		if fn, nErr := normalizeComposeFileName("", path.Base(strings.ReplaceAll(firstFile, `\`, "/"))); nErr == nil {
			fileName = fn
		}
	}

	if c.downCompose != nil {
		return c.downCompose(ctx, st.Name, workDir, fileName)
	}
	if c.runCmd == nil {
		return "", &BadInputError{Message: "当前连接模式不支持执行 docker compose down"}
	}

	qProj := shellSingleQuote(st.Name)
	prepPart := "f_arg=\"\"; "
	hasFileCandidate := false
	if workDir != "" && !isWindowsStylePath(workDir) {
		if cleanDir, dErr := validateRemotePath(workDir); dErr == nil {
			qDir := shellSingleQuote(cleanDir)
			if cleanDir == "~" {
				qDir = `"$HOME"`
			} else if strings.HasPrefix(cleanDir, "~/") {
				qDir = `"$HOME"/` + shellSingleQuote(cleanDir[2:])
			}
			if fileName != "" {
				qFile := shellSingleQuote(fileName)
				prepPart = fmt.Sprintf("f_arg=\"\"; if [ -d %s ]; then cd -- %s; if [ -f %s ]; then f_arg=\"1\"; fi; fi; ", qDir, qDir, qFile)
				hasFileCandidate = true
			} else {
				prepPart = fmt.Sprintf("if [ -d %s ]; then cd -- %s; fi; ", qDir, qDir)
			}
		}
	}

	var script string
	if hasFileCandidate {
		qFile := shellSingleQuote(fileName)
		script = fmt.Sprintf(
			"set -e; %sif docker compose version >/dev/null 2>&1; then if [ -n \"$f_arg\" ]; then docker compose -f %s -p %s down --remove-orphans 2>&1; else docker compose -p %s down --remove-orphans 2>&1; fi; else if [ -n \"$f_arg\" ]; then docker-compose -f %s -p %s down --remove-orphans 2>&1; else docker-compose -p %s down --remove-orphans 2>&1; fi; fi",
			prepPart, qFile, qProj, qProj, qFile, qProj, qProj,
		)
	} else {
		script = fmt.Sprintf(
			"set -e; %sif docker compose version >/dev/null 2>&1; then docker compose -p %s down --remove-orphans 2>&1; else docker-compose -p %s down --remove-orphans 2>&1; fi",
			prepPart, qProj, qProj,
		)
	}
	out, err := c.runCmd(ctx, wrapPOSIXShell(script))
	if err != nil {
		return out, fmt.Errorf("下线 Compose 项目失败: %w\n%s", err, strings.TrimSpace(out))
	}
	return out, nil
}
