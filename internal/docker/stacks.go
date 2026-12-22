package docker

import (
	"cmp"
	"context"
	"fmt"
	"net/http"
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

// ComposeDeployInput 定义通过 SSH 或本地 `docker compose` 部署 YAML 编排项目的参数。
type ComposeDeployInput struct {
	Name       string `json:"name"`
	YAML       string `json:"yaml"`
	WorkingDir string `json:"workingDir"`
}

var validStackNameRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`)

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

// DeployComposeStack 将 docker-compose.yml 写入目标目录并执行 `docker compose up -d`。
func (c *Client) DeployComposeStack(ctx context.Context, in ComposeDeployInput) (string, error) {
	in.Name = strings.TrimSpace(in.Name)
	if err := ValidateStackName(in.Name); err != nil {
		return "", err
	}
	if strings.TrimSpace(in.YAML) == "" {
		return "", &BadInputError{Message: "docker-compose.yml 内容不能为空"}
	}
	if c.execShell == nil {
		return "", &BadInputError{Message: "当前连接模式不支持直接部署 Compose YAML"}
	}
	dir := strings.TrimSpace(in.WorkingDir)
	if dir == "" {
		dir = "/opt/devdeck/stacks/" + in.Name
	} else {
		cleanDir, err := validateRemotePath(dir)
		if err != nil {
			return "", err
		}
		dir = cleanDir
	}
	return c.execShell(ctx, in.Name, dir, in.YAML)
}
