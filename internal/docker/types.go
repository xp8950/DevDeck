package docker

// ServerInfo 汇总目标 Docker Engine 的基本信息。
type ServerInfo struct {
	ServerVersion string `json:"serverVersion"`
	OperatingSys  string `json:"operatingSystem"`
	Architecture  string `json:"architecture"`
	Name          string `json:"name"`
	NCPU          int    `json:"ncpu"`
	MemTotal      int64  `json:"memTotal"`
	Containers    int    `json:"containers"`
	Running       int    `json:"running"`
	Paused        int    `json:"paused"`
	Stopped       int    `json:"stopped"`
	Transport     string `json:"transport"`
}

// ContainerSummary 表示容器列表中的单行摘要。
type ContainerSummary struct {
	ID       string   `json:"id"`
	ShortID  string   `json:"shortId"`
	Name     string   `json:"name"`
	Image    string   `json:"image"`
	State    string   `json:"state"`
	Status   string   `json:"status"`
	Created  int64    `json:"created"`
	Ports    []string `json:"ports"`
	Abnormal bool     `json:"abnormal"`
	Stack    string   `json:"stack,omitempty"`
}

// MountInfo 描述容器的数据卷或绑定挂载。
type MountInfo struct {
	Type        string `json:"type"`
	Source      string `json:"source"`
	Destination string `json:"destination"`
	RW          bool   `json:"rw"`
}

// NetworkInfo 描述单个网络连接信息。
type NetworkInfo struct {
	Name string `json:"name"`
	IP   string `json:"ip"`
}

// ContainerDetail 包含用于故障排查的容器详情字段。
type ContainerDetail struct {
	ID            string            `json:"id"`
	ShortID       string            `json:"shortId"`
	Name          string            `json:"name"`
	Image         string            `json:"image"`
	ImageID       string            `json:"imageId,omitempty"`
	Labels        map[string]string `json:"labels,omitempty"`
	State         string            `json:"state"`
	Running       bool              `json:"running"`
	Paused        bool              `json:"paused"`
	Restarting    bool              `json:"restarting"`
	OOMKilled     bool              `json:"oomKilled"`
	ExitCode      int               `json:"exitCode"`
	RestartCount  int               `json:"restartCount"`
	RestartPolicy string            `json:"restartPolicy"`
	Created       string            `json:"created"`
	StartedAt     string            `json:"startedAt"`
	FinishedAt    string            `json:"finishedAt"`
	Cmd           []string          `json:"cmd"`
	WorkingDir    string            `json:"workingDir"`
	Tty           bool              `json:"tty"`
	Env           []string          `json:"env"`
	Ports         []string          `json:"ports"`
	Mounts        []MountInfo       `json:"mounts"`
	Networks      []NetworkInfo     `json:"networks"`
}

// ContainerStats 保存计算后的单次资源使用快照。
type ContainerStats struct {
	ReadAt        string  `json:"readAt"`
	CPUPercent    float64 `json:"cpuPercent"`
	MemoryUsage   uint64  `json:"memoryUsage"`
	MemoryLimit   uint64  `json:"memoryLimit"`
	MemoryPercent float64 `json:"memoryPercent"`
	NetRxBytes    uint64  `json:"netRxBytes"`
	NetTxBytes    uint64  `json:"netTxBytes"`
	PIDs          uint64  `json:"pids"`
}

// LogEntry 表示容器日志流或下载结果中的单条解码日志行。
type LogEntry struct {
	Stream    string `json:"stream"`
	Timestamp string `json:"ts,omitempty"`
	Line      string `json:"line"`
}

// ImageInspectMeta 包含镜像构建时间与构建标签，用于工作流代码版本对齐。
type ImageInspectMeta struct {
	ID      string            `json:"id"`
	Created string            `json:"created"`
	Labels  map[string]string `json:"labels,omitempty"`
}
