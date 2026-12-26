package docker

import (
	"cmp"
	"context"
	"errors"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"
)

// ErrMetricsUnsupported 表示当前连接不支持远端 Linux 宿主机实时指标采集（如本机 Docker 或无 /proc 环境）。
var ErrMetricsUnsupported = errors.New("宿主机实时监控仅支持远程 Linux SSH 主机")

// DiskMetric 描述远端 Linux 主机单个有效挂载点的磁盘容量快照。
type DiskMetric struct {
	Mount       string  `json:"mount"`
	Filesystem  string  `json:"filesystem"`
	TotalBytes  uint64  `json:"totalBytes"`
	UsedBytes   uint64  `json:"usedBytes"`
	AvailBytes  uint64  `json:"availBytes"`
	UsedPercent float64 `json:"usedPercent"`
}

// HostMetrics 描述远端 Linux 宿主机的实时 CPU、负载、内存、Swap、磁盘与运行时间。
type HostMetrics struct {
	CollectedAt    string       `json:"collectedAt"`
	CPUPercent     float64      `json:"cpuPercent"`
	CPUSampled     bool         `json:"cpuSampled"`
	Load1          float64      `json:"load1"`
	Load5          float64      `json:"load5"`
	Load15         float64      `json:"load15"`
	MemTotalBytes  uint64       `json:"memTotalBytes"`
	MemUsedBytes   uint64       `json:"memUsedBytes"`
	MemAvailBytes  uint64       `json:"memAvailBytes"`
	MemPercent     float64      `json:"memPercent"`
	SwapTotalBytes uint64       `json:"swapTotalBytes"`
	SwapUsedBytes  uint64       `json:"swapUsedBytes"`
	UptimeSec      int64        `json:"uptimeSec"`
	Disks          []DiskMetric `json:"disks"`
}

// 单次 POSIX 探测脚本：显式包裹 /bin/sh -c 且内部仅用双引号（避免拆成相邻单引号字面量），以兼容 bash/zsh/dash/fish/csh/nushell 等全部登录 Shell；
// 强制 LC_ALL=C，并对非 root 用户在 overlay2 等受限挂载点上 `df` 返回退出码 1 的情况捕获 stdout + `; true`。
const hostMetricsProbeScript = `printf "===STAT===\n"; head -n 1 /proc/stat 2>/dev/null; printf "===MEM===\n"; cat /proc/meminfo 2>/dev/null; printf "===LOAD===\n"; cat /proc/loadavg 2>/dev/null; printf "===UPTIME===\n"; cat /proc/uptime 2>/dev/null; printf "===DF===\n"; df_out=$(LC_ALL=C df -kP 2>/dev/null); if [ -n "$df_out" ]; then printf "%s\n" "$df_out"; else LC_ALL=C df -k 2>/dev/null; fi; true`

var hostMetricsProbeCmd = "/bin/sh -c " + shellSingleQuote(hostMetricsProbeScript)

const maxHostDiskMetrics = 6

var ignoredDiskFS = map[string]struct{}{
	"tmpfs":       {},
	"devtmpfs":    {},
	"overlay":     {},
	"squashfs":    {},
	"proc":        {},
	"sysfs":       {},
	"cgroup":      {},
	"cgroup2":     {},
	"shm":         {},
	"nsfs":        {},
	"efivarfs":    {},
	"udev":        {},
	"none":        {},
	"devpts":      {},
	"mqueue":      {},
	"hugetlbfs":   {},
	"debugfs":     {},
	"tracefs":     {},
	"securityfs":  {},
	"pstore":      {},
	"fusectl":     {},
	"configfs":    {},
	"ramfs":       {},
	"autofs":      {},
	"binfmt_misc": {},
}

func isIgnoredDiskEntry(fsName, mount string) bool {
	if fsName == "" || mount == "" {
		return true
	}
	lowerFS := strings.ToLower(fsName)
	if _, skip := ignoredDiskFS[lowerFS]; skip {
		return true
	}
	if strings.HasPrefix(lowerFS, "/dev/loop") || strings.HasPrefix(lowerFS, "overlay") {
		return true
	}
	if mount == "/" {
		return false
	}
	for _, prefix := range []string{
		"/proc",
		"/sys",
		"/dev",
		"/run",
		"/snap",
		"/var/lib/docker/overlay2",
		"/var/lib/docker/containers",
		"/var/lib/docker/plugins",
		"/var/lib/containerd",
	} {
		if mount == prefix || strings.HasPrefix(mount, prefix+"/") {
			return true
		}
	}
	return false
}

func parseCPUStatLine(line string) (total, idle uint64, ok bool) {
	fields := strings.Fields(line)
	if len(fields) < 5 || fields[0] != "cpu" {
		return 0, 0, false
	}
	// Linux proc(5): 第 9/10 列（guest、guest_nice）已计入 user/nice，仅累加前 8 列（user..steal）避免重复统计。
	tickFields := fields[1:]
	if len(tickFields) > 8 {
		tickFields = tickFields[:8]
	}
	vals := make([]uint64, 0, len(tickFields))
	for _, f := range tickFields {
		v, err := strconv.ParseUint(f, 10, 64)
		if err != nil {
			return 0, 0, false
		}
		vals = append(vals, v)
		total += v
	}
	idle = vals[3]
	if len(vals) >= 5 {
		idle += vals[4] // iowait
	}
	return total, idle, true
}

func parseMemInfo(lines []string) (totalB, usedB, availB, swapTotalB, swapUsedB uint64, memPct float64) {
	kv := make(map[string]uint64, 16)
	for _, line := range lines {
		colon := strings.IndexByte(line, ':')
		if colon <= 0 {
			continue
		}
		key := strings.TrimSpace(line[:colon])
		fields := strings.Fields(line[colon+1:])
		if len(fields) == 0 {
			continue
		}
		val, err := strconv.ParseUint(fields[0], 10, 64)
		if err != nil {
			continue
		}
		kv[key] = val * 1024
	}
	totalB = kv["MemTotal"]
	if avail, ok := kv["MemAvailable"]; ok {
		availB = avail
	} else {
		availB = kv["MemFree"] + kv["Buffers"] + kv["Cached"]
	}
	if availB > totalB {
		availB = totalB
	}
	if totalB > 0 {
		usedB = totalB - availB
		memPct = math.Round(float64(usedB)/float64(totalB)*1000) / 10
	}
	swapTotalB = kv["SwapTotal"]
	swapFreeB := kv["SwapFree"]
	if swapTotalB > swapFreeB {
		swapUsedB = swapTotalB - swapFreeB
	}
	return
}

func parseDF(lines []string) []DiskMetric {
	byFS := make(map[string]DiskMetric)
	seenMount := make(map[string]struct{})
	pendingFS := ""
	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "Filesystem") {
			pendingFS = ""
			continue
		}
		fields := strings.Fields(line)
		// 兼容 df -k 在 LVM / 长设备名下的折行输出（首行仅设备名，次行 5 列数值+挂载点）。
		if len(fields) == 1 {
			pendingFS = fields[0]
			continue
		}
		if pendingFS != "" && len(fields) >= 5 {
			line = pendingFS + " " + line
			fields = strings.Fields(line)
		}
		pendingFS = ""
		if len(fields) < 6 {
			continue
		}
		fsName := fields[0]
		totalKB, err1 := strconv.ParseUint(fields[1], 10, 64)
		usedKB, err2 := strconv.ParseUint(fields[2], 10, 64)
		availKB, err3 := strconv.ParseUint(fields[3], 10, 64)
		if err1 != nil || err2 != nil || err3 != nil || totalKB == 0 {
			continue
		}
		mount := extractDFMount(line, fields)
		if isIgnoredDiskEntry(fsName, mount) {
			continue
		}
		if _, dup := seenMount[mount]; dup {
			continue
		}
		seenMount[mount] = struct{}{}

		totalB := totalKB * 1024
		usedB := usedKB * 1024
		availB := availKB * 1024
		pct := 0.0
		if totalB > 0 {
			pct = math.Round(float64(usedB)/float64(totalB)*1000) / 10
			if pct > 100 {
				pct = 100
			}
		}
		dm := DiskMetric{
			Mount:       mount,
			Filesystem:  fsName,
			TotalBytes:  totalB,
			UsedBytes:   usedB,
			AvailBytes:  availB,
			UsedPercent: pct,
		}
		// 同一块设备存在多次 bind 挂载时保留最短挂载路径（优先保留 /）。
		if prev, ok := byFS[fsName]; ok {
			if prev.Mount == "/" || (mount != "/" && len(prev.Mount) <= len(mount)) {
				continue
			}
		}
		byFS[fsName] = dm
	}

	out := make([]DiskMetric, 0, len(byFS))
	for _, dm := range byFS {
		out = append(out, dm)
	}
	slices.SortFunc(out, func(a, b DiskMetric) int {
		if a.Mount == "/" && b.Mount != "/" {
			return -1
		}
		if b.Mount == "/" && a.Mount != "/" {
			return 1
		}
		if d := cmp.Compare(b.TotalBytes, a.TotalBytes); d != 0 {
			return d
		}
		return cmp.Compare(a.Mount, b.Mount)
	})
	if len(out) > maxHostDiskMetrics {
		out = out[:maxHostDiskMetrics]
	}
	return out
}

func extractDFMount(line string, fields []string) string {
	// 依次越过前 5 列 token（Filesystem, 1024-blocks, Used, Available, Capacity），保留挂载点原始空格。
	pos := 0
	for i := 0; i < 5; i++ {
		idx := strings.Index(line[pos:], fields[i])
		if idx < 0 {
			return strings.Join(fields[5:], " ")
		}
		pos += idx + len(fields[i])
	}
	return strings.TrimSpace(line[pos:])
}

func parseFiniteFloat(s string) float64 {
	v, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return v
}

func parseHostMetricsOutput(raw string) (HostMetrics, uint64, uint64, bool) {
	sections := make(map[string][]string, 5)
	cur := ""
	for _, line := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		trimmed := strings.TrimSpace(line)
		switch trimmed {
		case "===STAT===", "===MEM===", "===LOAD===", "===UPTIME===", "===DF===":
			cur = trimmed
			continue
		}
		if cur != "" && trimmed != "" {
			sections[cur] = append(sections[cur], line)
		}
	}

	m := HostMetrics{
		CollectedAt: time.Now().UTC().Format(time.RFC3339),
		Disks:       []DiskMetric{},
	}

	var cpuTotal, cpuIdle uint64
	var hasCPU bool
	for _, l := range sections["===STAT==="] {
		if t, id, ok := parseCPUStatLine(l); ok {
			cpuTotal, cpuIdle, hasCPU = t, id, true
			break
		}
	}

	m.MemTotalBytes, m.MemUsedBytes, m.MemAvailBytes, m.SwapTotalBytes, m.SwapUsedBytes, m.MemPercent = parseMemInfo(sections["===MEM==="])

	if len(sections["===LOAD==="]) > 0 {
		fields := strings.Fields(sections["===LOAD==="][0])
		if len(fields) >= 3 {
			m.Load1 = parseFiniteFloat(fields[0])
			m.Load5 = parseFiniteFloat(fields[1])
			m.Load15 = parseFiniteFloat(fields[2])
		}
	}

	if len(sections["===UPTIME==="]) > 0 {
		fields := strings.Fields(sections["===UPTIME==="][0])
		if len(fields) >= 1 {
			if f := parseFiniteFloat(fields[0]); f >= 0 {
				m.UptimeSec = int64(f)
			}
		}
	}

	m.Disks = parseDF(sections["===DF==="])
	return m, cpuTotal, cpuIdle, hasCPU
}

type metricsFlight struct {
	done   chan struct{}
	result HostMetrics
	err    error
}

// HostMetrics 采集远端 Linux 宿主机的实时 CPU、负载、内存、Swap、磁盘与运行时间。
// 并发请求自动归并为单次 SSH 探测并共享采样结果（消除乱序回写）；首次无基线返回 CPUSampled=false，同一时钟滴答内复用最近一次有效 CPU 采样。
func (c *Client) HostMetrics(ctx context.Context) (HostMetrics, error) {
	if c.runCmd == nil {
		return HostMetrics{}, ErrMetricsUnsupported
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return HostMetrics{}, err
	}

	c.metricsMu.Lock()
	if fl := c.metricsInFlight; fl != nil {
		c.metricsMu.Unlock()
		select {
		case <-fl.done:
			return fl.result, fl.err
		case <-ctx.Done():
			return HostMetrics{}, ctx.Err()
		}
	}
	fl := &metricsFlight{done: make(chan struct{})}
	c.metricsInFlight = fl
	c.metricsMu.Unlock()

	probeCtx, cancel := context.WithTimeout(withSSHChannelPriority(context.WithoutCancel(ctx), sshPriorityLow), 10*time.Second)

	go func() {
		defer cancel()
		var (
			result HostMetrics
			runErr error
		)
		defer func() {
			c.metricsMu.Lock()
			fl.result = result
			fl.err = runErr
			if c.metricsInFlight == fl {
				c.metricsInFlight = nil
			}
			close(fl.done)
			c.metricsMu.Unlock()
		}()

		out, err := c.runCmd(probeCtx, hostMetricsProbeCmd)
		if err != nil {
			runErr = err
			return
		}
		m, cpuTotal, cpuIdle, hasCPU := parseHostMetricsOutput(out)
		if !hasCPU && m.MemTotalBytes == 0 {
			runErr = ErrMetricsUnsupported
			return
		}
		if hasCPU {
			c.metricsMu.Lock()
			switch {
			case !c.hasLastCPU:
				c.lastCPUTotal = cpuTotal
				c.lastCPUIdle = cpuIdle
				c.hasLastCPU = true
			case cpuTotal < c.lastCPUTotal:
				// 远端重启导致计数器归零倒退时，重建基线并重置历史采样值。
				c.lastCPUTotal = cpuTotal
				c.lastCPUIdle = cpuIdle
				c.hasSampledCPU = false
				c.lastCPUPercent = 0
			case cpuTotal == c.lastCPUTotal:
				// 同一内核 USER_HZ / NO_HZ 时间窗内再次读取，复用最近一次有效采样避免回退为未采样。
				if c.hasSampledCPU {
					m.CPUPercent = c.lastCPUPercent
					m.CPUSampled = true
				}
			default:
				deltaTotal := cpuTotal - c.lastCPUTotal
				var deltaIdle uint64
				if cpuIdle > c.lastCPUIdle {
					deltaIdle = cpuIdle - c.lastCPUIdle
				}
				if deltaIdle > deltaTotal {
					deltaIdle = deltaTotal
				}
				busy := float64(deltaTotal-deltaIdle) / float64(deltaTotal) * 100.0
				m.CPUPercent = math.Round(busy*10) / 10
				m.CPUSampled = true
				c.lastCPUPercent = m.CPUPercent
				c.hasSampledCPU = true
				c.lastCPUTotal = cpuTotal
				c.lastCPUIdle = cpuIdle
			}
			c.metricsMu.Unlock()
		}
		result = m
	}()

	select {
	case <-fl.done:
		return fl.result, fl.err
	case <-ctx.Done():
		return HostMetrics{}, ctx.Err()
	}
}
