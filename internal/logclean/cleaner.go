package logclean

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/axiomhq/drain3"
)

// RawLine 表示来自容器或文件源的单条日志行。
type RawLine struct {
	Stream    string `json:"stream"`
	Timestamp string `json:"ts"`
	Line      string `json:"line"`
}

// CleanOptions 控制噪声过滤与 Drain3 聚类上限。
type CleanOptions struct {
	DropDebug     bool     `json:"dropDebug"`
	NoisePatterns []string `json:"noisePatterns,omitempty"`
	MaxClusters   int      `json:"maxClusters,omitempty"`
}

// DropKind 标识流式预过滤或清洗阶段丢弃日志行的原因类别。
type DropKind uint8

const (
	DropNone DropKind = iota
	DropBlank
	DropDebug
	DropNoise
)

// CleanStats 汇总一次清洗与聚类的行数拆分与保留事件时间范围。
type CleanStats struct {
	TotalLines   int    `json:"totalLines"`
	DroppedDebug int    `json:"droppedDebug"`
	DroppedBlank int    `json:"droppedBlank"`
	DroppedNoise int    `json:"droppedNoise"`
	KeptEvents   int    `json:"keptEvents"`
	FirstEventTS string `json:"firstEventTs,omitempty"`
	LastEventTS  string `json:"lastEventTs,omitempty"`
}

// DroppedTotal 返回本阶段被过滤的总行数。
func (s CleanStats) DroppedTotal() int {
	return s.DroppedDebug + s.DroppedBlank + s.DroppedNoise
}

// StreamFilter 在流式拉取容器原始日志时即时跳过空行、PEM 块及 DEBUG 行（含跟随 DEBUG 的堆栈续行），
// 同时完整保留 INFO/WARN/ERR 及其多行异常堆栈，避免高频 DEBUG SQL 挤占有效内存窗口。
type StreamFilter struct {
	dropDebug     bool
	inPEM         bool
	lastEventDrop DropKind
	hasKeptEvent  bool
}

// NewStreamFilter 创建流式预过滤器。
func NewStreamFilter(dropDebug bool) *StreamFilter {
	return &StreamFilter{dropDebug: dropDebug}
}

// Keep 判断单条原始日志行是否应保留进入后续清洗聚类缓冲。
// 注意：空行与 PEM 正文自身按 DropBlank 跳过，但绝不覆盖前一条日志事件的丢弃状态（lastEventDrop），
// 从而确保 Go panic（空行后紧跟 goroutine 1 [running]:）或带空行的多行异常堆栈完整保留。
func (sf *StreamFilter) Keep(rawLine string) (bool, DropKind) {
	cleaned := ansiRE.ReplaceAllString(rawLine, "")
	if sf.inPEM {
		if pemEndRE.MatchString(cleaned) {
			sf.inPEM = false
			return false, DropBlank
		}
		if pemBodyRE.MatchString(cleaned) {
			return false, DropBlank
		}
		sf.inPEM = false
	}
	if pemBeginRE.MatchString(cleaned) && !pemEndRE.MatchString(cleaned) {
		sf.inPEM = true
	}
	if strings.TrimSpace(cleaned) == "" {
		return false, DropBlank
	}
	if stackLineRE.MatchString(cleaned) {
		if sf.lastEventDrop != DropNone {
			return false, sf.lastEventDrop
		}
		if !sf.hasKeptEvent {
			return false, DropBlank
		}
		return true, DropNone
	}
	_, sev, _, _, _ := parseStructured(cleaned, "")
	if sf.dropDebug && sev == "DEBUG" {
		sf.lastEventDrop = DropDebug
		return false, DropDebug
	}
	sf.lastEventDrop = DropNone
	sf.hasKeptEvent = true
	return true, DropNone
}

// Cluster 表示经 Drain3 聚类、去重并脱敏后的日志事件分组。
type Cluster struct {
	Fingerprint    string `json:"fingerprint"`
	Template       string `json:"template"`
	Severity       string `json:"severity"`
	SampleRedacted string `json:"sampleRedacted"`
	TraceID        string `json:"traceId"`
	Logger         string `json:"logger"`
	FirstSeen      string `json:"firstSeen"`
	LastSeen       string `json:"lastSeen"`
	Count          int    `json:"count"`
}

var (
	// 匹配 Spring Boot / Logback 常见的竖线分隔格式：
	// 2026-12-20 15:20:01.019 |  INFO 7 | worker-1 [traceId] logger | message
	logbackPipeRE = regexp.MustCompile(`^(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?)\s*\|\s*(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\b(?:\s+\d+)?\s*\|\s*([^|]*?)\|\s*(.*)$`)
	traceIDRE     = regexp.MustCompile(`\[([a-fA-F0-9]{16,32})\]`)
	stackLineRE   = regexp.MustCompile(`^(\s+at\s+|\t+at\s+|Caused by:|Suppressed:|\s*\.\.\.\s+\d+\s+more|\s+File\s+".+",\s+line\s+\d+|goroutine\s+\d+|\s+[a-zA-Z0-9_.]+\([^)]*\.java:\d+\))`)
	errorWordRE   = regexp.MustCompile(`\b(error|exception|fatal|panic|traceback|failed|failure|oom|segfault|denied|timeout|timed out|refused|no such file|address already in use|incorrect datetime|cannot|unable to|unhandled|uncaught|critical|severe|syntaxerror|typeerror|referenceerror|keyerror|valueerror)\b`)
	falseErrorRE  = regexp.MustCompile(`\b(0|no)\s+errors?\b`)
	warnWordRE    = regexp.MustCompile(`\b(warn|warning|deprecated|retry|slow)\b`)

	normTSRE   = regexp.MustCompile(`\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?`)
	normUUIDRE = regexp.MustCompile(`\b[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}\b`)
	normHexRE  = regexp.MustCompile(`\b[a-fA-F0-9]{16,64}\b`)
	normIPRE   = regexp.MustCompile(`\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b`)
	normNumRE  = regexp.MustCompile(`\b\d+\b`)
	multiSpace = regexp.MustCompile(`\s+`)
)

type foldedEvent struct {
	timestamp string
	severity  string
	traceID   string
	logger    string
	message   string
	sample    string
	norm      string
}

func severityRank(sev string) int {
	switch sev {
	case "ERR":
		return 3
	case "WARN":
		return 2
	case "INFO":
		return 1
	default:
		return 0
	}
}

func normalizeLine(s string) string {
	out := normTSRE.ReplaceAllString(s, "<TS>")
	out = normUUIDRE.ReplaceAllString(out, "<UUID>")
	out = normHexRE.ReplaceAllString(out, "<HEX>")
	out = normIPRE.ReplaceAllString(out, "<IP>")
	out = normNumRE.ReplaceAllString(out, "<NUM>")
	out = multiSpace.ReplaceAllString(strings.TrimSpace(out), " ")
	return out
}

func classifyMessage(explicitLevel, msg string) string {
	switch strings.ToUpper(explicitLevel) {
	case "TRACE", "DEBUG":
		return "DEBUG"
	case "INFO":
		return "INFO"
	case "ERROR", "FATAL":
		return "ERR"
	case "WARN", "WARNING":
		return "WARN"
	}
	lower := strings.ToLower(msg)
	stripped := falseErrorRE.ReplaceAllString(lower, " ")
	if errorWordRE.MatchString(stripped) {
		return "ERR"
	}
	if warnWordRE.MatchString(lower) {
		return "WARN"
	}
	return "INFO"
}

func hasExplicitTimezone(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" {
		return false
	}
	_, err := time.Parse(time.RFC3339Nano, s)
	if err == nil {
		return true
	}
	_, err = time.Parse(time.RFC3339, s)
	return err == nil
}

func parseStructured(line, fallbackTS string) (ts, sev, traceID, logger, msg string) {
	if m := logbackPipeRE.FindStringSubmatch(line); m != nil {
		inlineTS := strings.Replace(m[1], " ", "T", 1)
		// 容器日志流提供权威 Docker RFC3339 UTC 时间戳时，优先使用带时区的 fallbackTS，避免与无时区本地时间混排产生 8h 偏移。
		if hasExplicitTimezone(fallbackTS) && !hasExplicitTimezone(inlineTS) {
			ts = strings.TrimSpace(fallbackTS)
		} else {
			ts = inlineTS
		}
		level := m[2]
		meta := strings.TrimSpace(m[3])
		msg = strings.TrimSpace(m[4])
		if tm := traceIDRE.FindStringSubmatch(meta); tm != nil {
			traceID = tm[1]
		}
		fields := strings.Fields(meta)
		if len(fields) > 0 {
			last := fields[len(fields)-1]
			if !(strings.HasPrefix(last, "[") && strings.HasSuffix(last, "]")) {
				logger = last
			}
		}
		sev = classifyMessage(level, msg)
		return
	}
	return fallbackTS, classifyMessage("", line), "", "", strings.TrimSpace(line)
}

func parseLogTime(raw string) (time.Time, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339} {
		if t, err := time.Parse(layout, s); err == nil {
			return t, true
		}
	}
	for _, layout := range []string{
		"2006-01-02T15:04:05.999999",
		"2006-01-02T15:04:05,999999",
		"2006-01-02 15:04:05.999999",
		"2006-01-02T15:04:05",
	} {
		if t, err := time.ParseInLocation(layout, s, time.Local); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

// NormalizeTimestamp 将可解析的日志时间统一格式化为定宽 UTC RFC3339Nano，便于数据库字典序比较。
func NormalizeTimestamp(s string) string {
	if t, ok := parseLogTime(s); ok {
		return t.UTC().Format("2006-01-02T15:04:05.000000000Z")
	}
	return strings.TrimSpace(s)
}

func isEarlierTS(a, b string) bool {
	if ta, oka := parseLogTime(a); oka {
		if tb, okb := parseLogTime(b); okb {
			return ta.Before(tb)
		}
	}
	return a < b
}

// FormatTimeSpan 将首尾日志时间戳格式化为紧凑的人类可读时间区间（如 "13:15:00 ~ 14:05:00，跨度 50m"）。
func FormatTimeSpan(firstRaw, lastRaw string) string {
	t1, ok1 := parseLogTime(firstRaw)
	t2, ok2 := parseLogTime(lastRaw)
	if !ok1 || !ok2 {
		return ""
	}
	t1 = t1.Local()
	t2 = t2.Local()
	if !t2.After(t1) {
		return t1.Format("15:04:05")
	}
	dur := t2.Sub(t1).Round(time.Second)
	durStr := dur.String()
	if dur >= time.Minute && strings.HasSuffix(durStr, "m0s") {
		durStr = strings.TrimSuffix(durStr, "0s")
	}
	if dur >= time.Hour && strings.HasSuffix(durStr, "h0m") {
		durStr = strings.TrimSuffix(durStr, "0m")
	}
	if t1.Format("2006-01-02") != t2.Format("2006-01-02") {
		return fmt.Sprintf("%s ~ %s，跨度 %s", t1.Format("01-02 15:04"), t2.Format("01-02 15:04"), durStr)
	}
	return fmt.Sprintf("%s ~ %s，跨度 %s", t1.Format("15:04:05"), t2.Format("15:04:05"), durStr)
}

func renderTemplate(t drain3.Template) string {
	parts := make([]string, 0, t.TokenCount)
	tokIdx := 0
	for i := 0; i < t.TokenCount; i++ {
		if t.Params != nil && t.Params.Test(uint(i)) {
			parts = append(parts, "<*>")
			continue
		}
		if tokIdx < len(t.Tokens) {
			parts = append(parts, t.Tokens[tokIdx])
			tokIdx++
		}
	}
	return strings.Join(parts, " ")
}

func fingerprintFor(logger, template string) string {
	sum := sha256.Sum256([]byte(logger + "\x00" + strings.TrimSpace(template)))
	return hex.EncodeToString(sum[:8])
}

func compileNoise(patterns []string) ([]*regexp.Regexp, error) {
	out := make([]*regexp.Regexp, 0, len(patterns))
	for _, p := range patterns {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		re, err := regexp.Compile(p)
		if err != nil {
			return nil, fmt.Errorf("无效的噪声过滤正则 %q: %w", p, err)
		}
		out = append(out, re)
	}
	return out, nil
}

func matchesNoise(line string, regexes []*regexp.Regexp) bool {
	for _, re := range regexes {
		if re.MatchString(line) {
			return true
		}
	}
	return false
}

// Process 对日志执行清洗、脱敏、多行堆栈折叠、噪声过滤，并通过 Drain3 聚类。
// 返回按严重级别与频次排序的聚类结果及丢弃行数。
func Process(lines []RawLine, opts CleanOptions) ([]Cluster, int, error) {
	clusters, stats, err := ProcessWithStats(lines, opts)
	return clusters, stats.DroppedTotal(), err
}

// ProcessWithStats 对日志执行清洗、脱敏、多行堆栈折叠、噪声过滤与 Drain3 聚类，并返回详细的过滤拆分统计。
func ProcessWithStats(lines []RawLine, opts CleanOptions) ([]Cluster, CleanStats, error) {
	stats := CleanStats{TotalLines: len(lines)}
	noiseREs, err := compileNoise(opts.NoisePatterns)
	if err != nil {
		return nil, stats, err
	}
	maxClusters := opts.MaxClusters
	if maxClusters <= 0 {
		maxClusters = 500
	} else if maxClusters > 2000 {
		maxClusters = 2000
	}

	events := make([]foldedEvent, 0, len(lines)/2)
	lastEventDrop := DropNone
	inPEM := false

	for _, raw := range lines {
		cleaned := ansiRE.ReplaceAllString(raw.Line, "")
		if inPEM {
			if pemEndRE.MatchString(cleaned) {
				stats.DroppedBlank++
				inPEM = false
				continue
			}
			// 仅在看起来仍是 PEM 正文（base64 / 头部字段 / 空行）时丢弃，避免截断 PEM 吞掉后续正常日志。
			if pemBodyRE.MatchString(cleaned) {
				stats.DroppedBlank++
				continue
			}
			inPEM = false
		}
		if pemBeginRE.MatchString(cleaned) && !pemEndRE.MatchString(cleaned) {
			inPEM = true
		}
		if strings.TrimSpace(cleaned) == "" {
			stats.DroppedBlank++
			continue
		}
		// 将堆栈续行折叠到前一条保留事件上；
		// 空行与 PEM 块不会重置 lastEventDrop，从而完整保留 Go panic 或含空行的异常堆栈。
		if stackLineRE.MatchString(cleaned) {
			if lastEventDrop != DropNone {
				if lastEventDrop == DropDebug {
					stats.DroppedDebug++
				} else {
					stats.DroppedNoise++
				}
				continue
			}
			if len(events) == 0 {
				stats.DroppedBlank++
				continue
			}
			last := &events[len(events)-1]
			redactedStack := Redact(cleaned)
			if !strings.HasSuffix(last.sample, "\n...[已截断]") && len(last.sample) < 4096 {
				last.sample = TruncateUTF8(last.sample+"\n"+redactedStack, 4096)
			}
			continue
		}

		ts, sev, traceID, logger, msg := parseStructured(cleaned, raw.Timestamp)
		if opts.DropDebug && sev == "DEBUG" {
			stats.DroppedDebug++
			lastEventDrop = DropDebug
			continue
		}
		if matchesNoise(cleaned, noiseREs) {
			stats.DroppedNoise++
			lastEventDrop = DropNoise
			continue
		}
		lastEventDrop = DropNone
		redactedMsg := Redact(msg)
		redactedSample := Redact(cleaned)
		key := redactedMsg
		if logger != "" {
			key = logger + " | " + redactedMsg
		}
		norm := normalizeLine(key)
		if ts != "" {
			if stats.FirstEventTS == "" || isEarlierTS(ts, stats.FirstEventTS) {
				stats.FirstEventTS = ts
			}
			if stats.LastEventTS == "" || isEarlierTS(stats.LastEventTS, ts) {
				stats.LastEventTS = ts
			}
		}
		events = append(events, foldedEvent{
			timestamp: ts,
			severity:  sev,
			traceID:   traceID,
			logger:    logger,
			message:   redactedMsg,
			sample:    TruncateUTF8(redactedSample, 4096),
			norm:      norm,
		})
	}

	stats.KeptEvents = len(events)
	if len(events) == 0 {
		return nil, stats, nil
	}

	norms := make([]string, len(events))
	for i, ev := range events {
		norms[i] = ev.norm
	}
	cfg := drain3.DefaultConfig()
	cfg.MaxBytes = 4096
	cfg.MaxTokens = 128
	cfg.MaxClusters = maxClusters
	matcher, err := drain3.TrainWithConfig(norms, cfg)
	if err != nil {
		return nil, stats, err
	}

	tmplText := make(map[int]string)
	for _, t := range matcher.Templates() {
		tmplText[t.ID] = renderTemplate(t)
	}

	byFP := make(map[string]*Cluster)
	for _, ev := range events {
		tmpl := ev.norm
		if id, ok := matcher.MatchID(ev.norm); ok {
			if rendered, exists := tmplText[id]; exists && rendered != "" {
				tmpl = rendered
			}
		}
		fp := fingerprintFor(ev.logger, tmpl)
		cur, exists := byFP[fp]
		if !exists {
			byFP[fp] = &Cluster{
				Fingerprint:    fp,
				Template:       TruncateUTF8(tmpl, 1024),
				Severity:       ev.severity,
				SampleRedacted: ev.sample,
				TraceID:        ev.traceID,
				Logger:         ev.logger,
				FirstSeen:      ev.timestamp,
				LastSeen:       ev.timestamp,
				Count:          1,
			}
			continue
		}
		cur.Count++
		if severityRank(ev.severity) > severityRank(cur.Severity) {
			cur.Severity = ev.severity
		}
		if len(ev.sample) > len(cur.SampleRedacted) {
			cur.SampleRedacted = ev.sample
		}
		if ev.timestamp != "" {
			if cur.FirstSeen == "" || isEarlierTS(ev.timestamp, cur.FirstSeen) {
				cur.FirstSeen = ev.timestamp
			}
			if cur.LastSeen == "" || isEarlierTS(cur.LastSeen, ev.timestamp) {
				cur.LastSeen = ev.timestamp
			}
		}
	}

	out := make([]Cluster, 0, len(byFP))
	for _, c := range byFP {
		out = append(out, *c)
	}
	sort.Slice(out, func(i, j int) bool {
		ri, rj := severityRank(out[i].Severity), severityRank(out[j].Severity)
		if ri != rj {
			return ri > rj
		}
		if out[i].Count != out[j].Count {
			return out[i].Count > out[j].Count
		}
		return out[i].Fingerprint < out[j].Fingerprint
	})
	if len(out) > maxClusters {
		out = out[:maxClusters]
	}
	return out, stats, nil
}
