package ai

import (
	"errors"
	"fmt"
	"regexp"
	"strings"

	"devdeck/internal/logclean"
)

const (
	// MaxContainerPromptLines 限制单次实时容器日志诊断带入的最大行数。
	MaxContainerPromptLines = 160
	maxContainerPromptRunes = 18000
)

var (
	leadingBracketTimeRE  = regexp.MustCompile(`^(?:\[\d{2}:\d{2}:\d{2}\]\s*|\d{4}[/-]\d{2}[/-]\d{2}[ T]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?\s*)`)
	containerStackFrameRE = regexp.MustCompile(`^(?:\s+at\s+|\s*\.\.\.\s+\d+\s+more|\s+File\s+".+",\s+line\s+\d+)`)
	containerStructLvlRE  = regexp.MustCompile(`(?i)(?:^(?:\[\d{2}:\d{2}:\d{2}\]\s*)?\d{4}[/-]\d{2}[/-]\d{2}[ T]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?\s*(?:\|\s*|\s+(?:\[[^\]]*\]\s+)?\[?\s*)|^(?:\[\d{2}:\d{2}:\d{2}\]\s*)[\[(]?|^[\[(]?|"(?:level|severity)"\s*:\s*"|(?:^|\s)level=)(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL)\b`)
	containerErrRE        = regexp.MustCompile(`(?i)(?:\b(?:error|err|fatal|panic|crit|critical|severe|traceback)\b|(?:^|[\s:(])(?:[a-z0-9_]+\.)*[A-Z][A-Za-z0-9_$]*(?:Exception|Error)\b)`)
	containerWarnRE       = regexp.MustCompile(`(?i)\b(?:warn|warning)\b`)
)

// ContainerLogsInput 描述容器实时日志直连 AI 诊断的输入上下文。
type ContainerLogsInput struct {
	ServerLabel     string
	ContainerName   string
	Image           string
	Status          string
	FilterDesc      string
	Lines           []string
	AllowEmptyLines bool
}

// ContainerLogsPromptStats 统计带入提示词的有效日志行数与错误/告警行数。
type ContainerLogsPromptStats struct {
	LineCount int `json:"lineCount"`
	ErrCount  int `json:"errCount"`
	WarnCount int `json:"warnCount"`
}

func detectContainerLineSeverity(line string) string {
	if containerStackFrameRE.MatchString(line) {
		return "STACK"
	}
	trimmed := strings.TrimSpace(line)
	if m := containerStructLvlRE.FindStringSubmatch(trimmed); len(m) > 1 {
		switch strings.ToUpper(m[1]) {
		case "ERROR", "FATAL", "CRITICAL":
			return "ERR"
		case "WARN", "WARNING":
			return "WARN"
		default:
			return "INFO"
		}
	}
	if containerErrRE.MatchString(trimmed) {
		return "ERR"
	}
	if containerWarnRE.MatchString(trimmed) {
		return "WARN"
	}
	return "INFO"
}

// BuildContainerLogsPrompt 对实时容器日志进行脱敏、裁剪与级别识别，生成高信噪比排障提示词。
func BuildContainerLogsPrompt(in ContainerLogsInput) (system, user string, stats ContainerLogsPromptStats, err error) {
	ansiStripped := make([]string, 0, len(in.Lines))
	for _, raw := range in.Lines {
		trimmed := strings.TrimRight(logclean.StripANSI(raw), "\r\n")
		if strings.TrimSpace(trimmed) == "" {
			continue
		}
		ansiStripped = append(ansiStripped, trimmed)
	}
	cleaned := make([]string, 0, min(len(ansiStripped), MaxContainerPromptLines))
	if len(ansiStripped) > 0 {
		for _, line := range strings.Split(logclean.StripPEMBlocks(strings.Join(ansiStripped, "\n")), "\n") {
			if strings.TrimSpace(line) == "" {
				continue
			}
			cleaned = append(cleaned, line)
		}
	}
	if len(cleaned) == 0 && !in.AllowEmptyLines {
		return "", "", stats, errors.New("当前容器暂无可分析的日志内容")
	}
	if len(cleaned) > MaxContainerPromptLines {
		cleaned = cleaned[len(cleaned)-MaxContainerPromptLines:]
	}

	redactedLines := make([]string, 0, len(cleaned))
	for _, line := range cleaned {
		switch detectContainerLineSeverity(line) {
		case "ERR":
			stats.ErrCount++
		case "WARN":
			stats.WarnCount++
		}
		safe := escapeCodeFence(logclean.TruncateRunes(logclean.Redact(line), 1200))
		redactedLines = append(redactedLines, safe)
	}

	// 若单行普遍超长导致总字符数超过预算，从最新尾部向前保留，确保最新报错与堆栈不丢失。
	totalRunes := 0
	keepFrom := len(redactedLines)
	for i := len(redactedLines) - 1; i >= 0; i-- {
		rLen := len([]rune(redactedLines[i])) + 1
		if totalRunes+rLen > maxContainerPromptRunes && keepFrom < len(redactedLines) {
			break
		}
		totalRunes += rLen
		keepFrom = i
	}
	if keepFrom > 0 && keepFrom < len(redactedLines) {
		redactedLines = redactedLines[keepFrom:]
		stats.ErrCount = 0
		stats.WarnCount = 0
		for _, line := range redactedLines {
			switch detectContainerLineSeverity(line) {
			case "ERR":
				stats.ErrCount++
			case "WARN":
				stats.WarnCount++
			}
		}
	}
	stats.LineCount = len(redactedLines)

	ctrName := strings.TrimSpace(logclean.Redact(in.ContainerName))
	if ctrName == "" {
		ctrName = "<当前容器>"
	}
	commonRules := fmt.Sprintf(`
硬性工程准则（必须严格遵守）：
- 目标环境是标准 Docker 容器（容器名：%s），所有排查命令必须直接使用 docker logs / docker exec / docker inspect，严禁输出无关的 kubectl / K8s 命令。
- 下方日志均经过敏感信息脱敏（如 ***、[REDACTED]），请勿把脱敏占位符误判为真实配置字面量。
- 结论直奔主题、言之有物，禁止寒暄套话与凑字数。`, ctrName)

	hasIssue := stats.ErrCount > 0 || stats.WarnCount > 0
	if hasIssue {
		system = `你是资深的后端与 Docker 容器排障专家。用户正在查看容器实时日志，并抓取了当前窗口内的报错/告警及上下文请求即时诊断。请用精炼、高密度的中文 Markdown 输出以下 3 节：
1. **报错定性与直接原因**（一针见血指出核心异常类型、失败环节与影响范围）
2. **堆栈与上下文根因推导**（结合异常堆栈、前后关联日志推导最可能的业务代码、下游依赖或容器环境根因）
3. **可执行排查与修复建议**（给出 1–3 条可直接复制到 DevDeck 终端执行的精准 docker 命令，以及具体修复/止血方向）` + commonRules
	} else {
		system = `你是资深的后端与 Docker 容器排障专家。用户抓取了一段容器实时日志请求解读，当前片段中未检测到 ERROR/WARN 级别异常，请勿把正常业务日志臆造为线上故障。请用简洁清晰的中文 Markdown（建议 250–500 字内说透）输出：
1. **运行状态判断**（概括该日志片段反映的启动阶段、请求处理或定时任务状态是否正常）
2. **关键行为与关注点**（提炼日志中的重点动作、耗时或高频轮询点，如无异常明确说明）
3. **按需核查命令**（仅在必要时给出 1–2 条精炼的 docker logs / docker exec 观察命令）` + commonRules
	}

	var b strings.Builder
	b.WriteString("## 容器实时日志上下文\n")
	fmt.Fprintf(&b, "- 容器名称：%s\n", ctrName)
	if img := strings.TrimSpace(logclean.Redact(in.Image)); img != "" {
		fmt.Fprintf(&b, "- 容器镜像：%s\n", img)
	}
	if st := strings.TrimSpace(logclean.Redact(in.Status)); st != "" {
		fmt.Fprintf(&b, "- 运行状态：%s\n", st)
	}
	if host := strings.TrimSpace(logclean.Redact(in.ServerLabel)); host != "" {
		fmt.Fprintf(&b, "- 所属主机：%s\n", host)
	}
	if fd := strings.TrimSpace(logclean.Redact(in.FilterDesc)); fd != "" {
		fmt.Fprintf(&b, "- 抓取范围：%s\n", fd)
	}
	fmt.Fprintf(&b, "- 统计摘要：共 %d 行（识别到错误 %d 行 / 警告 %d 行）\n", stats.LineCount, stats.ErrCount, stats.WarnCount)

	if len(redactedLines) > 0 {
		b.WriteString("\n## 脱敏实时日志片段（按时间正序）\n```\n")
		b.WriteString(strings.Join(redactedLines, "\n"))
		b.WriteString("\n```\n")
	} else {
		b.WriteString("\n## 脱敏实时日志片段\n- 当前未附带日志行，请基于容器信息直接回答用户提问。\n")
	}

	return system, b.String(), stats, nil
}
