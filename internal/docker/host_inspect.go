package docker

import (
	"cmp"
	"context"
	"net"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"devdeck/internal/logclean"
)

// HostProcess 描述远端宿主机单个高占 CPU / 内存进程快照及可选的关联容器。
type HostProcess struct {
	PID           int     `json:"pid"`
	User          string  `json:"user"`
	CPUPercent    float64 `json:"cpuPercent"`
	MemPercent    float64 `json:"memPercent"`
	RSSBytes      uint64  `json:"rssBytes"`
	Command       string  `json:"command"`
	ArgsRedacted  string  `json:"argsRedacted"`
	ContainerID   string  `json:"containerId,omitempty"`
	ContainerName string  `json:"containerName,omitempty"`
}

// HostListeningPort 描述远端宿主机正在监听的 TCP/UDP 端口及占用的进程/容器。
type HostListeningPort struct {
	Proto         string `json:"proto"`
	BindAddr      string `json:"bindAddr"`
	Port          int    `json:"port"`
	Public        bool   `json:"public"`
	PID           int    `json:"pid,omitempty"`
	Process       string `json:"process,omitempty"`
	ContainerID   string `json:"containerId,omitempty"`
	ContainerName string `json:"containerName,omitempty"`
}

// HostInspectResult 汇总远端 Linux 宿主机的 Top CPU/内存进程与监听端口列表。
type HostInspectResult struct {
	CollectedAt string              `json:"collectedAt"`
	TopCPU      []HostProcess       `json:"topCpu"`
	TopMem      []HostProcess       `json:"topMem"`
	Ports       []HostListeningPort `json:"ports"`
}

const hostInspectProbeScript = `printf "===PS_CPU===\n"; ps_cpu=$(LC_ALL=C ps -eo pid=,user=,pcpu=,pmem=,rss=,comm=,args= --sort=-pcpu 2>/dev/null | head -n 15); if [ -z "$ps_cpu" ]; then ps_cpu=$(LC_ALL=C ps -eo pid=,user=,rss=,comm=,args= 2>/dev/null | head -n 20); fi; if [ -n "$ps_cpu" ]; then printf "%s\n" "$ps_cpu"; fi; printf "===PS_MEM===\n"; ps_mem=$(LC_ALL=C ps -eo pid=,user=,pcpu=,pmem=,rss=,comm=,args= --sort=-rss 2>/dev/null | head -n 15); if [ -n "$ps_mem" ]; then printf "%s\n" "$ps_mem"; fi; printf "===PORTS===\n"; net_out=""; ss_out=$(LC_ALL=C ss -tulpnH 2>/dev/null | head -n 400); if [ -n "$ss_out" ]; then printf "FMT:SS\n%s\n" "$ss_out"; else net_out=$(LC_ALL=C netstat -tulpn 2>/dev/null | head -n 400); if [ -n "$net_out" ]; then printf "FMT:NETSTAT\n%s\n" "$net_out"; fi; fi; printf "===CGROUP===\n"; pids=$({ printf "%s\n%s\n" "$ps_cpu" "$ps_mem" | awk '$1 ~ /^[0-9]+$/ { print $1 }'; if [ -n "$ss_out" ]; then printf "%s\n" "$ss_out" | awk '{ s = $0; while (match(s, /pid=[0-9]+/)) { print substr(s, RSTART+4, RLENGTH-4); s = substr(s, RSTART+RLENGTH) } }'; elif [ -n "$net_out" ]; then printf "%s\n" "$net_out" | awk '{ p = tolower($1); st = (p ~ /^tcp/) ? 7 : 6; for (i = st; i <= NF; i++) if ($i ~ /^[0-9]+\//) { v = $i; sub(/\/.*/, "", v); print v; break } }'; fi; } | awk '/^[0-9]+$/ && !seen[$0]++ { print $0 }'); cg_files=""; for p in $pids; do if [ -r "/proc/$p/cgroup" ]; then cg_files="$cg_files /proc/$p/cgroup"; fi; done; if [ -n "$cg_files" ]; then (LC_ALL=C grep -m 1 -Eo '[0-9a-f]{64}' /dev/null $cg_files 2>/dev/null || LC_ALL=C grep -Eo '[0-9a-f]{64}' /dev/null $cg_files 2>/dev/null); fi; true`

var hostInspectProbeCmd = "/bin/sh -c " + shellSingleQuote(hostInspectProbeScript)

var (
	cliSpaceSecretRE = regexp.MustCompile(`(?i)(--?(?:[a-z0-9][a-z0-9_-]*[-_])?(?:requirepass|masterauth|password|passwd|pwd|passphrase|secret|token|(?:api|access|secret|private|signing|master|client|auth)[-_]?(?:key|token))(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s]+)`)
	ssUsersProcRE    = regexp.MustCompile(`\("([^"]+)",pid=(\d+)`)
	cgroupLineRE     = regexp.MustCompile(`^/proc/(\d+)/cgroup:([0-9a-f]{64})$`)
	publishedPortRE  = regexp.MustCompile(`(?:^|:)(\d+)->\d+/(tcp|udp)`)
)

func redactProcessArgs(raw string) string {
	masked := cliSpaceSecretRE.ReplaceAllString(strings.TrimSpace(raw), "${1}***")
	return logclean.TruncateRunes(logclean.Redact(masked), 260)
}

func parseAddrPortToken(token string) (host string, port int, public bool, ok bool) {
	s := strings.TrimSpace(token)
	if s == "" {
		return "", 0, false, false
	}
	lastColon := strings.LastIndexByte(s, ':')
	if lastColon < 0 || lastColon == len(s)-1 {
		return "", 0, false, false
	}
	portPart := s[lastColon+1:]
	p, err := strconv.Atoi(portPart)
	if err != nil || p < 1 || p > 65535 {
		return "", 0, false, false
	}
	addrPart := s[:lastColon]
	// 先剥离如 127.0.0.53%lo、[fe80::1]%eth0 或 [fe80::1%eth0] 的网卡作用域后缀，再去除 IPv6 方括号
	if pct := strings.IndexByte(addrPart, '%'); pct >= 0 {
		addrPart = addrPart[:pct]
	}
	addrPart = strings.Trim(addrPart, "[]")
	if addrPart == "" || addrPart == "*" || addrPart == "0.0.0.0" || addrPart == "::" {
		return "0.0.0.0", p, true, true
	}
	isPublic := false
	if ip := net.ParseIP(addrPart); ip != nil {
		isPublic = !ip.IsLoopback() && !ip.IsPrivate() && !ip.IsLinkLocalUnicast() && !ip.IsLinkLocalMulticast() && !ip.IsUnspecified()
	}
	return addrPart, p, isPublic, true
}

func parseCgroupMap(lines []string) map[int]string {
	out := make(map[int]string, len(lines))
	for _, raw := range lines {
		m := cgroupLineRE.FindStringSubmatch(strings.TrimSpace(raw))
		if len(m) != 3 {
			continue
		}
		pid, err := strconv.Atoi(m[1])
		if err == nil && pid > 0 {
			if _, exists := out[pid]; !exists {
				out[pid] = m[2]
			}
		}
	}
	return out
}

type ctrMeta struct {
	id   string
	name string
}

func buildContainerLookups(ctrs []ContainerSummary) (byFullOrPrefix map[string]ctrMeta, byHostPort map[string]ctrMeta) {
	byFullOrPrefix = make(map[string]ctrMeta, len(ctrs)*2)
	byHostPort = make(map[string]ctrMeta, len(ctrs)*2)
	for _, c := range ctrs {
		id := strings.ToLower(strings.TrimSpace(c.ID))
		if id == "" {
			continue
		}
		meta := ctrMeta{id: c.ID, name: c.Name}
		byFullOrPrefix[id] = meta
		if len(id) >= 12 {
			byFullOrPrefix[id[:12]] = meta
		}
		for _, p := range c.Ports {
			for _, m := range publishedPortRE.FindAllStringSubmatch(strings.ToLower(p), -1) {
				if len(m) == 3 {
					byHostPort[m[2]+":"+m[1]] = meta
				}
			}
		}
	}
	return byFullOrPrefix, byHostPort
}

func resolvePIDContainer(pid int, pidToHex map[int]string, byID map[string]ctrMeta) (ctrMeta, bool) {
	if pid <= 0 {
		return ctrMeta{}, false
	}
	hexID, ok := pidToHex[pid]
	if !ok {
		return ctrMeta{}, false
	}
	if m, found := byID[hexID]; found {
		return m, true
	}
	if len(hexID) >= 12 {
		if m, found := byID[hexID[:12]]; found {
			return m, true
		}
	}
	return ctrMeta{}, false
}

func parsePSLines(lines []string, pidToHex map[int]string, byID map[string]ctrMeta) []HostProcess {
	out := make([]HostProcess, 0, len(lines))
	for _, raw := range lines {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		fields := strings.Fields(trimmed)
		if len(fields) < 5 {
			continue
		}
		pid, err := strconv.Atoi(fields[0])
		if err != nil || pid <= 0 {
			continue
		}
		user := fields[1]

		var (
			cpuPct  float64
			memPct  float64
			rssKB   uint64
			comm    string
			argsRaw string
		)
		// 区分标准 procps 7 列 (pid user pcpu pmem rss comm args...) 与精简 BusyBox 5 列 (pid user rss comm args...)
		if len(fields) >= 7 {
			if rssVal, rErr := strconv.ParseUint(fields[4], 10, 64); rErr == nil {
				cpuPct = parseFiniteFloat(fields[2])
				memPct = parseFiniteFloat(fields[3])
				rssKB = rssVal
				comm = fields[5]
				argsRaw = extractTailFromField(trimmed, fields, 6)
			}
		}
		if comm == "" {
			rssVal, rErr := strconv.ParseUint(fields[2], 10, 64)
			if rErr != nil {
				continue
			}
			rssKB = rssVal
			comm = fields[3]
			argsRaw = extractTailFromField(trimmed, fields, 4)
		}
		// 排除本次采集自身的瞬时 ps / sh 探测子进程噪声
		if strings.Contains(argsRaw, "===PS_CPU===") {
			continue
		}

		hp := HostProcess{
			PID:          pid,
			User:         user,
			CPUPercent:   cpuPct,
			MemPercent:   memPct,
			RSSBytes:     rssKB * 1024,
			Command:      comm,
			ArgsRedacted: redactProcessArgs(argsRaw),
		}
		if meta, ok := resolvePIDContainer(pid, pidToHex, byID); ok {
			hp.ContainerID = meta.id
			hp.ContainerName = meta.name
		}
		out = append(out, hp)
	}
	return out
}

func extractTailFromField(line string, fields []string, startField int) string {
	if startField >= len(fields) {
		return ""
	}
	pos := 0
	for i := 0; i < startField; i++ {
		idx := strings.Index(line[pos:], fields[i])
		if idx < 0 {
			return strings.Join(fields[startField:], " ")
		}
		pos += idx + len(fields[i])
	}
	return strings.TrimSpace(line[pos:])
}

func parsePortsSection(lines []string, pidToHex map[int]string, byID, byHostPort map[string]ctrMeta) []HostListeningPort {
	if len(lines) == 0 {
		return []HostListeningPort{}
	}
	mode := "SS"
	start := 0
	if strings.HasPrefix(lines[0], "FMT:") {
		mode = strings.TrimPrefix(strings.TrimSpace(lines[0]), "FMT:")
		start = 1
	}

	type portKey struct {
		proto string
		addr  string
		port  int
	}
	dedup := make(map[portKey]HostListeningPort)

	for _, raw := range lines[start:] {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || strings.HasPrefix(trimmed, "Active ") || strings.HasPrefix(trimmed, "Proto ") {
			continue
		}
		fields := strings.Fields(trimmed)
		var (
			proto     string
			localSpec string
			procName  string
			pid       int
		)
		if mode == "NETSTAT" {
			// netstat -tulpn: Proto Recv-Q Send-Q Local Foreign [State] PID/Program
			if len(fields) < 4 {
				continue
			}
			p0 := strings.ToLower(fields[0])
			switch {
			case strings.HasPrefix(p0, "tcp"):
				proto = "tcp"
			case strings.HasPrefix(p0, "udp"):
				proto = "udp"
			default:
				continue
			}
			if proto == "tcp" && len(fields) >= 6 && !strings.EqualFold(fields[5], "LISTEN") {
				continue
			}
			localSpec = fields[3]
			pidStart := 5
			if proto == "tcp" {
				pidStart = 6
			}
			for idx := pidStart; idx < len(fields); idx++ {
				tok := fields[idx]
				if slash := strings.IndexByte(tok, '/'); slash > 0 {
					if v, err := strconv.Atoi(tok[:slash]); err == nil && v > 0 {
						pid = v
						tail := extractTailFromField(trimmed, fields, idx)
						if ts := strings.IndexByte(tail, '/'); ts > 0 {
							procName = strings.TrimSpace(tail[ts+1:])
						}
						break
					}
				}
			}
		} else {
			// ss -tulpnH: Netid State Recv-Q Send-Q Local_Address:Port Peer_Address:Port [Process]
			if len(fields) < 5 {
				continue
			}
			p0 := strings.ToLower(fields[0])
			switch {
			case strings.HasPrefix(p0, "tcp"):
				proto = "tcp"
			case strings.HasPrefix(p0, "udp"):
				proto = "udp"
			default:
				continue
			}
			localSpec = fields[4]
			if m := ssUsersProcRE.FindStringSubmatch(trimmed); len(m) == 3 {
				procName = m[1]
				if v, err := strconv.Atoi(m[2]); err == nil {
					pid = v
				}
			}
		}

		bindAddr, port, public, ok := parseAddrPortToken(localSpec)
		if !ok {
			continue
		}

		entry := HostListeningPort{
			Proto:    proto,
			BindAddr: bindAddr,
			Port:     port,
			Public:   public,
			PID:      pid,
			Process:  procName,
		}
		if meta, found := resolvePIDContainer(pid, pidToHex, byID); found {
			entry.ContainerID = meta.id
			entry.ContainerName = meta.name
		} else if meta, found := byHostPort[proto+":"+strconv.Itoa(port)]; found {
			entry.ContainerID = meta.id
			entry.ContainerName = meta.name
		}

		key := portKey{proto: proto, addr: bindAddr, port: port}
		if prev, exists := dedup[key]; exists {
			if prev.ContainerID == "" && entry.ContainerID != "" {
				dedup[key] = entry
			}
			continue
		}
		dedup[key] = entry
	}

	out := make([]HostListeningPort, 0, len(dedup))
	for _, item := range dedup {
		out = append(out, item)
	}
	slices.SortFunc(out, func(a, b HostListeningPort) int {
		if a.Proto != b.Proto {
			if a.Proto == "tcp" {
				return -1
			}
			return 1
		}
		if d := cmp.Compare(a.Port, b.Port); d != 0 {
			return d
		}
		return cmp.Compare(a.BindAddr, b.BindAddr)
	})
	return out
}

func parseHostInspectOutput(raw string, containers []ContainerSummary) HostInspectResult {
	sections := make(map[string][]string, 4)
	cur := ""
	for _, line := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		trimmed := strings.TrimSpace(line)
		switch trimmed {
		case "===PS_CPU===", "===PS_MEM===", "===PORTS===", "===CGROUP===":
			cur = trimmed
			continue
		}
		if cur != "" && trimmed != "" {
			sections[cur] = append(sections[cur], line)
		}
	}

	pidToHex := parseCgroupMap(sections["===CGROUP==="])
	byID, byHostPort := buildContainerLookups(containers)

	topCPU := parsePSLines(sections["===PS_CPU==="], pidToHex, byID)
	topMem := parsePSLines(sections["===PS_MEM==="], pidToHex, byID)
	if len(topMem) == 0 && len(topCPU) > 0 {
		// BusyBox 无 --sort 时按 RSS 降序复用首轮进程快照
		cloned := slices.Clone(topCPU)
		slices.SortFunc(cloned, func(a, b HostProcess) int {
			return cmp.Compare(b.RSSBytes, a.RSSBytes)
		})
		topMem = cloned
	}

	return HostInspectResult{
		CollectedAt: time.Now().UTC().Format(time.RFC3339),
		TopCPU:      topCPU,
		TopMem:      topMem,
		Ports:       parsePortsSection(sections["===PORTS==="], pidToHex, byID, byHostPort),
	}
}

// HostInspect 实时探测远端 Linux 宿主机的 Top 高占 CPU/内存进程与监听端口，并自动关联所属 Docker 容器。
func (c *Client) HostInspect(ctx context.Context) (HostInspectResult, error) {
	if c.runCmd == nil {
		return HostInspectResult{}, ErrMetricsUnsupported
	}
	if ctx == nil {
		ctx = context.Background()
	}

	var (
		wg         sync.WaitGroup
		rawOut     string
		probeErr   error
		containers []ContainerSummary
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		rawOut, probeErr = c.runCmd(ctx, hostInspectProbeCmd)
	}()
	go func() {
		defer wg.Done()
		// 容器列表辅助关联失败不应阻断进程与端口结果返回
		containers, _ = c.ListContainers(ctx, false)
	}()
	wg.Wait()

	if probeErr != nil {
		return HostInspectResult{}, probeErr
	}
	return parseHostInspectOutput(rawOut, containers), nil
}
