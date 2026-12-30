package docker

import (
	"bufio"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
)

// ImageSummary 表示主机上的单个 Docker 镜像。
type ImageSummary struct {
	ID       string   `json:"id"`
	ShortID  string   `json:"shortId"`
	RepoTags []string `json:"repoTags"`
	Size     int64    `json:"size"`
	Created  int64    `json:"created"`
	InUse    bool     `json:"inUse"`
	Dangling bool     `json:"dangling"`
}

// VolumeSummary 表示单个 Docker 数据卷。
type VolumeSummary struct {
	Name       string `json:"name"`
	Driver     string `json:"driver"`
	Mountpoint string `json:"mountpoint"`
	CreatedAt  string `json:"createdAt"`
	Scope      string `json:"scope"`
	InUse      bool   `json:"inUse"`
}

// VolumeCreateInput 定义创建数据卷的参数。
type VolumeCreateInput struct {
	Name   string `json:"name"`
	Driver string `json:"driver"`
}

// NetworkSummary 表示单个 Docker 网络。
type NetworkSummary struct {
	ID             string `json:"id"`
	ShortID        string `json:"shortId"`
	Name           string `json:"name"`
	Driver         string `json:"driver"`
	Scope          string `json:"scope"`
	Subnet         string `json:"subnet"`
	Gateway        string `json:"gateway"`
	ContainerCount int    `json:"containerCount"`
	Internal       bool   `json:"internal"`
}

// NetworkCreateInput 定义创建网络的参数。
type NetworkCreateInput struct {
	Name     string `json:"name"`
	Driver   string `json:"driver"`
	Subnet   string `json:"subnet"`
	Gateway  string `json:"gateway"`
	Internal bool   `json:"internal"`
}

// PruneResult 汇总 Docker 清理操作的统计结果。
type PruneResult struct {
	Count          int    `json:"count"`
	SpaceReclaimed uint64 `json:"spaceReclaimed"`
}

// ContainerCreateInput 定义部署新容器的参数。
type ContainerCreateInput struct {
	Name          string   `json:"name"`
	Image         string   `json:"image"`
	Ports         []string `json:"ports"`
	Volumes       []string `json:"volumes"`
	Env           []string `json:"env"`
	Cmd           []string `json:"cmd"`
	Network       string   `json:"network"`
	RestartPolicy string   `json:"restartPolicy"`
	PullAlways    bool     `json:"pullAlways"`
	AutoStart     bool     `json:"autoStart"`
}

func compactTrimmed(items []string) []string {
	var out []string
	for _, s := range items {
		if t := strings.TrimSpace(s); t != "" {
			out = append(out, t)
		}
	}
	return out
}

type containerUsageRef struct {
	ImageID string `json:"ImageID"`
	Mounts  []struct {
		Name string `json:"Name"`
	} `json:"Mounts"`
	NetworkSettings struct {
		Networks map[string]any `json:"Networks"`
	} `json:"NetworkSettings"`
}

// listContainerRefs 获取精简容器元信息，用于判断镜像、数据卷和网络的引用情况。
func (c *Client) listContainerRefs(ctx context.Context) ([]containerUsageRef, error) {
	var refs []containerUsageRef
	if err := c.doJSON(ctx, http.MethodGet, "/containers/json?all=1", nil, &refs); err != nil {
		return nil, err
	}
	return refs, nil
}

// ListImages 列出 Docker 镜像并标记被任意容器引用的镜像。
func (c *Client) ListImages(ctx context.Context) ([]ImageSummary, error) {
	var raw []struct {
		ID       string   `json:"Id"`
		RepoTags []string `json:"RepoTags"`
		Size     int64    `json:"Size"`
		Created  int64    `json:"Created"`
	}
	if err := c.doJSON(ctx, http.MethodGet, "/images/json?all=0", nil, &raw); err != nil {
		return nil, err
	}

	refs, err := c.listContainerRefs(ctx)
	if err != nil {
		return nil, err
	}
	used := make(map[string]bool)
	for _, item := range refs {
		if item.ImageID != "" {
			used[item.ImageID] = true
		}
	}

	out := make([]ImageSummary, 0, len(raw))
	for _, item := range raw {
		tags := item.RepoTags
		dangling := len(tags) == 0 || (len(tags) == 1 && tags[0] == "<none>:<none>")
		if len(tags) == 0 {
			tags = []string{"<none>:<none>"}
		}
		out = append(out, ImageSummary{
			ID:       item.ID,
			ShortID:  shortID(item.ID),
			RepoTags: tags,
			Size:     item.Size,
			Created:  item.Created,
			InUse:    used[item.ID],
			Dangling: dangling,
		})
	}
	slices.SortFunc(out, func(a, b ImageSummary) int {
		if a.Dangling != b.Dangling {
			if a.Dangling {
				return 1
			}
			return -1
		}
		return cmp.Compare(b.Created, a.Created)
	})
	return out, nil
}

// PullImage 拉取指定 Docker 镜像并返回守护进程最终状态信息。
func (c *Client) PullImage(ctx context.Context, ref string) (string, error) {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return "", &BadInputError{Message: "镜像名称不能为空"}
	}
	doneOp := c.beginOp()
	defer doneOp()

	fromImage := ref
	tag := ""
	if !strings.Contains(ref, "@") {
		lastColon := strings.LastIndex(ref, ":")
		lastSlash := strings.LastIndex(ref, "/")
		if lastColon > lastSlash {
			fromImage = ref[:lastColon]
			tag = ref[lastColon+1:]
		} else {
			tag = "latest"
		}
	}
	q := url.Values{"fromImage": {fromImage}}
	if tag != "" {
		q.Set("tag", tag)
	}
	resp, err := c.doRequest(ctx, http.MethodPost, "/images/create?"+q.Encode(), nil)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	var lastStatus string
	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	for sc.Scan() {
		var evt struct {
			Status string `json:"status"`
			Error  string `json:"error"`
		}
		if json.Unmarshal(sc.Bytes(), &evt) == nil {
			if evt.Error != "" {
				return "", errors.New(evt.Error)
			}
			if evt.Status != "" {
				lastStatus = evt.Status
			}
		}
	}
	if err := sc.Err(); err != nil {
		return "", err
	}
	if lastStatus == "" {
		lastStatus = "镜像拉取完成: " + ref
	}
	return lastStatus, nil
}

// RemoveImage 删除指定 ID 的镜像。
func (c *Client) RemoveImage(ctx context.Context, id string, force bool) error {
	if err := validateDockerRef(id); err != nil {
		return err
	}
	path := fmt.Sprintf("/images/%s?force=%s", url.PathEscape(id), bool01(force))
	return c.doJSON(ctx, http.MethodDelete, path, nil, nil)
}

// PruneImages 清理悬空镜像并返回释放的字节数。
func (c *Client) PruneImages(ctx context.Context) (uint64, error) {
	var out struct {
		SpaceReclaimed uint64 `json:"SpaceReclaimed"`
	}
	if err := c.doJSON(ctx, http.MethodPost, "/images/prune", nil, &out); err != nil {
		return 0, err
	}
	return out.SpaceReclaimed, nil
}

type rawVolume struct {
	Name       string `json:"Name"`
	Driver     string `json:"Driver"`
	Mountpoint string `json:"Mountpoint"`
	CreatedAt  string `json:"CreatedAt"`
	Scope      string `json:"Scope"`
}

func toVolumeSummary(v rawVolume, inUse bool) VolumeSummary {
	return VolumeSummary{
		Name:       v.Name,
		Driver:     v.Driver,
		Mountpoint: v.Mountpoint,
		CreatedAt:  v.CreatedAt,
		Scope:      v.Scope,
		InUse:      inUse,
	}
}

// ListVolumes 列出数据卷并标记被任意容器挂载的数据卷。
func (c *Client) ListVolumes(ctx context.Context) ([]VolumeSummary, error) {
	var raw struct {
		Volumes []rawVolume `json:"Volumes"`
	}
	if err := c.doJSON(ctx, http.MethodGet, "/volumes", nil, &raw); err != nil {
		return nil, err
	}

	refs, err := c.listContainerRefs(ctx)
	if err != nil {
		return nil, err
	}
	used := make(map[string]bool)
	for _, item := range refs {
		for _, m := range item.Mounts {
			if m.Name != "" {
				used[m.Name] = true
			}
		}
	}

	out := make([]VolumeSummary, 0, len(raw.Volumes))
	for _, v := range raw.Volumes {
		out = append(out, toVolumeSummary(v, used[v.Name]))
	}
	slices.SortFunc(out, func(a, b VolumeSummary) int {
		if a.InUse != b.InUse {
			if a.InUse {
				return -1
			}
			return 1
		}
		return cmp.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
	})
	return out, nil
}

// CreateVolume 使用指定驱动（默认 local）创建命名 Docker 数据卷。
func (c *Client) CreateVolume(ctx context.Context, in VolumeCreateInput) (VolumeSummary, error) {
	in.Name = strings.TrimSpace(in.Name)
	in.Driver = strings.TrimSpace(in.Driver)
	if in.Name == "" {
		return VolumeSummary{}, &BadInputError{Message: "数据卷名称不能为空"}
	}
	if in.Driver == "" {
		in.Driver = "local"
	}
	var v rawVolume
	if err := c.doJSON(ctx, http.MethodPost, "/volumes/create", map[string]string{
		"Name":   in.Name,
		"Driver": in.Driver,
	}, &v); err != nil {
		return VolumeSummary{}, err
	}
	return toVolumeSummary(v, false), nil
}

// RemoveVolume 按名称删除 Docker 数据卷。
func (c *Client) RemoveVolume(ctx context.Context, name string, force bool) error {
	if err := validateDockerRef(name); err != nil {
		return err
	}
	path := fmt.Sprintf("/volumes/%s?force=%s", url.PathEscape(name), bool01(force))
	return c.doJSON(ctx, http.MethodDelete, path, nil, nil)
}

// PruneVolumes 清理未使用的匿名 Docker 数据卷并返回释放空间。
func (c *Client) PruneVolumes(ctx context.Context) (PruneResult, error) {
	var out struct {
		VolumesDeleted []string `json:"VolumesDeleted"`
		SpaceReclaimed uint64   `json:"SpaceReclaimed"`
	}
	if err := c.doJSON(ctx, http.MethodPost, "/volumes/prune", nil, &out); err != nil {
		return PruneResult{}, err
	}
	return PruneResult{Count: len(out.VolumesDeleted), SpaceReclaimed: out.SpaceReclaimed}, nil
}

// ListNetworks 列出 Docker 网络并交叉核对活跃容器连接数。
func (c *Client) ListNetworks(ctx context.Context) ([]NetworkSummary, error) {
	var raw []struct {
		ID       string `json:"Id"`
		Name     string `json:"Name"`
		Driver   string `json:"Driver"`
		Scope    string `json:"Scope"`
		Internal bool   `json:"Internal"`
		IPAM     struct {
			Config []struct {
				Subnet  string `json:"Subnet"`
				Gateway string `json:"Gateway"`
			} `json:"Config"`
		} `json:"IPAM"`
		Containers map[string]any `json:"Containers"`
	}
	if err := c.doJSON(ctx, http.MethodGet, "/networks", nil, &raw); err != nil {
		return nil, err
	}

	// Docker 24.x 的 /networks 列表不返回 Containers，需交叉查询 /containers/json?all=1。
	refs, err := c.listContainerRefs(ctx)
	if err != nil {
		return nil, err
	}
	attachedByName := make(map[string]int)
	for _, item := range refs {
		for netName := range item.NetworkSettings.Networks {
			attachedByName[netName]++
		}
	}

	out := make([]NetworkSummary, 0, len(raw))
	for _, n := range raw {
		var subnet, gateway string
		if len(n.IPAM.Config) > 0 {
			subnet = n.IPAM.Config[0].Subnet
			gateway = n.IPAM.Config[0].Gateway
		}
		out = append(out, NetworkSummary{
			ID:             n.ID,
			ShortID:        shortID(n.ID),
			Name:           n.Name,
			Driver:         n.Driver,
			Scope:          n.Scope,
			Subnet:         subnet,
			Gateway:        gateway,
			ContainerCount: max(len(n.Containers), attachedByName[n.Name]),
			Internal:       n.Internal,
		})
	}
	slices.SortFunc(out, func(a, b NetworkSummary) int {
		return cmp.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
	})
	return out, nil
}

// CreateNetwork 创建 Docker 网络并返回生成的 ID。
func (c *Client) CreateNetwork(ctx context.Context, in NetworkCreateInput) (string, error) {
	in.Name = strings.TrimSpace(in.Name)
	in.Driver = strings.TrimSpace(in.Driver)
	if in.Name == "" {
		return "", &BadInputError{Message: "网络名称不能为空"}
	}
	if in.Driver == "" {
		in.Driver = "bridge"
	}
	payload := map[string]any{
		"Name":     in.Name,
		"Driver":   in.Driver,
		"Internal": in.Internal,
	}
	if subnet := strings.TrimSpace(in.Subnet); subnet != "" {
		cfg := map[string]string{"Subnet": subnet}
		if gw := strings.TrimSpace(in.Gateway); gw != "" {
			cfg["Gateway"] = gw
		}
		payload["IPAM"] = map[string]any{"Config": []map[string]string{cfg}}
	}
	var out struct {
		ID string `json:"Id"`
	}
	if err := c.doJSON(ctx, http.MethodPost, "/networks/create", payload, &out); err != nil {
		return "", err
	}
	return out.ID, nil
}

func validateDockerRef(id string) error {
	if id == "" || id == "." || id == ".." {
		return &BadInputError{Message: "无效的资源标识"}
	}
	for _, r := range id {
		if r < 0x20 || r == 0x7f || r == '/' || r == '\\' || r == '?' || r == '#' {
			return &BadInputError{Message: fmt.Sprintf("资源标识包含非法字符: %q", id)}
		}
	}
	return nil
}

// RemoveNetwork 按 ID 删除 Docker 网络。
func (c *Client) RemoveNetwork(ctx context.Context, id string) error {
	if err := validateDockerRef(id); err != nil {
		return err
	}
	return c.doJSON(ctx, http.MethodDelete, "/networks/"+url.PathEscape(id), nil, nil)
}

// PruneNetworks 清理未使用的自定义 Docker 网络。
func (c *Client) PruneNetworks(ctx context.Context) (PruneResult, error) {
	var out struct {
		NetworksDeleted []string `json:"NetworksDeleted"`
	}
	if err := c.doJSON(ctx, http.MethodPost, "/networks/prune", nil, &out); err != nil {
		return PruneResult{}, err
	}
	return PruneResult{Count: len(out.NetworksDeleted)}, nil
}

func validatePortNum(p string) (string, error) {
	p = strings.TrimSpace(p)
	n, err := strconv.Atoi(p)
	if err != nil || n < 1 || n > 65535 {
		return "", &BadInputError{Message: fmt.Sprintf("端口号必须是 1-65535 之间的整数: %s", p)}
	}
	return strconv.Itoa(n), nil
}

func parsePortMapping(spec string) (containerKey, hostIP, hostPort string, err error) {
	spec = strings.TrimSpace(spec)
	if spec == "" {
		return "", "", "", nil
	}
	proto := "tcp"
	if p, pr, ok := strings.Cut(spec, "/"); ok {
		spec = p
		proto = strings.ToLower(strings.TrimSpace(pr))
		if proto != "tcp" && proto != "udp" {
			return "", "", "", &BadInputError{Message: fmt.Sprintf("不支持的端口协议: %s", proto)}
		}
	}
	// 支持 [::1]:8080:80、127.0.0.1:3306:3306 以及 8080:80 格式，保留 HostIp 防止意外暴露公网。
	if strings.HasPrefix(spec, "[") {
		end := strings.IndexByte(spec, ']')
		if end <= 1 || end+1 >= len(spec) || spec[end+1] != ':' {
			return "", "", "", &BadInputError{Message: fmt.Sprintf("无效的 IPv6 端口映射格式: %s", spec)}
		}
		ip := spec[1:end]
		if net.ParseIP(ip) == nil {
			return "", "", "", &BadInputError{Message: fmt.Sprintf("无效的绑定 IP: %s", ip)}
		}
		hp, cp, ok := strings.Cut(spec[end+2:], ":")
		if !ok {
			return "", "", "", &BadInputError{Message: fmt.Sprintf("端口映射格式应为 [IPv6]:宿主机端口:容器端口[/tcp|udp]，收到: %s", spec)}
		}
		hp, err = validatePortNum(hp)
		if err != nil {
			return "", "", "", err
		}
		cp, err = validatePortNum(cp)
		if err != nil {
			return "", "", "", err
		}
		return cp + "/" + proto, ip, hp, nil
	}
	parts := strings.Split(spec, ":")
	switch len(parts) {
	case 2:
		hp, err := validatePortNum(parts[0])
		if err != nil {
			return "", "", "", err
		}
		cp, err := validatePortNum(parts[1])
		if err != nil {
			return "", "", "", err
		}
		return cp + "/" + proto, "", hp, nil
	case 3:
		ip := strings.TrimSpace(parts[0])
		if ip != "" && net.ParseIP(ip) == nil {
			return "", "", "", &BadInputError{Message: fmt.Sprintf("无效的绑定 IP: %s", ip)}
		}
		hp, err := validatePortNum(parts[1])
		if err != nil {
			return "", "", "", err
		}
		cp, err := validatePortNum(parts[2])
		if err != nil {
			return "", "", "", err
		}
		return cp + "/" + proto, ip, hp, nil
	default:
		return "", "", "", &BadInputError{Message: fmt.Sprintf("端口映射格式应为 [IP:]宿主机端口:容器端口[/tcp|udp]，收到: %s", spec)}
	}
}

func buildCreateContainerPayload(in ContainerCreateInput) (map[string]any, error) {
	exposed := make(map[string]struct{})
	bindings := make(map[string][]map[string]string)
	for _, spec := range in.Ports {
		ck, hip, hp, err := parsePortMapping(spec)
		if err != nil {
			return nil, err
		}
		if ck == "" {
			continue
		}
		exposed[ck] = struct{}{}
		entry := map[string]string{"HostPort": hp}
		if hip != "" {
			entry["HostIp"] = hip
		}
		bindings[ck] = append(bindings[ck], entry)
	}
	policy := in.RestartPolicy
	if policy == "" {
		policy = "unless-stopped"
	}
	hostCfg := map[string]any{
		"Binds":         compactTrimmed(in.Volumes),
		"PortBindings":  bindings,
		"RestartPolicy": map[string]any{"Name": policy},
	}
	if netMode := strings.TrimSpace(in.Network); netMode != "" {
		hostCfg["NetworkMode"] = netMode
	}
	bodyMap := map[string]any{
		"Image":        in.Image,
		"Env":          compactTrimmed(in.Env),
		"ExposedPorts": exposed,
		"HostConfig":   hostCfg,
	}
	if len(in.Cmd) > 0 {
		bodyMap["Cmd"] = in.Cmd
	}
	return bodyMap, nil
}

// CreateContainer 部署新容器；当镜像缺失或设置了 PullAlways 时自动拉取。
func (c *Client) CreateContainer(ctx context.Context, in ContainerCreateInput) (string, error) {
	in.Name = strings.TrimSpace(in.Name)
	in.Image = strings.TrimSpace(in.Image)
	if in.Image == "" {
		return "", &BadInputError{Message: "镜像名称不能为空"}
	}
	if in.PullAlways {
		if _, err := c.PullImage(ctx, in.Image); err != nil {
			return "", fmt.Errorf("拉取镜像失败: %w", err)
		}
	}
	payload, err := buildCreateContainerPayload(in)
	if err != nil {
		return "", err
	}

	createPath := "/containers/create"
	if in.Name != "" {
		createPath += "?name=" + url.QueryEscape(in.Name)
	}
	var out struct {
		ID string `json:"Id"`
	}
	err = c.doJSON(ctx, http.MethodPost, createPath, payload, &out)
	if err != nil && !in.PullAlways && IsNotFound(err) {
		if _, pErr := c.PullImage(ctx, in.Image); pErr != nil {
			return "", fmt.Errorf("自动拉取镜像失败: %w", pErr)
		}
		err = c.doJSON(ctx, http.MethodPost, createPath, payload, &out)
	}
	if err != nil {
		return "", err
	}
	if in.AutoStart && out.ID != "" {
		if err := c.ContainerAction(ctx, out.ID, "start"); err != nil {
			return out.ID, fmt.Errorf("容器已创建，但启动失败: %w", err)
		}
	}
	return out.ID, nil
}

// RemoveContainer 按 ID 删除容器。
func (c *Client) RemoveContainer(ctx context.Context, containerID string, force bool) error {
	if err := validateDockerRef(containerID); err != nil {
		return err
	}
	path := fmt.Sprintf("/containers/%s?force=%s", url.PathEscape(containerID), bool01(force))
	return c.doJSON(ctx, http.MethodDelete, path, nil, nil)
}
