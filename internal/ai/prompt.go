package ai

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"devdeck/internal/logclean"
	"devdeck/internal/workflow"
)

const (
	maxClustersInPrompt = 12
	maxSampleChars      = 900
	maxDiffStatChars    = 1200
)

func escapeCodeFence(s string) string {
	// 防止样本或 diff 中的三反引号提前闭合 Prompt 代码围栏。
	return strings.ReplaceAll(s, "```", "``\u200b`")
}

func severityCN(sev string) string {
	switch sev {
	case "ERR":
		return "错误"
	case "WARN":
		return "警告"
	case "INFO":
		return "信息"
	default:
		return sev
	}
}

func diffLabelCN(c workflow.ClusterRecord) string {
	var tags []string
	switch c.DiffStatus {
	case "new":
		tags = append(tags, "新增")
	case "continuing":
		tags = append(tags, "持续")
	case "resolved":
		tags = append(tags, "已消退")
	}
	if c.IsSpike {
		tags = append(tags, fmt.Sprintf("激增 %.1f×（上次 %d，基线 %.1f）", c.SpikeRatio, c.PrevCount, c.BaselineCount))
	}
	return strings.Join(tags, " · ")
}

// BuildAnalysisPrompt 基于运行快照与报错聚类构建已脱敏的系统与用户提示词。
func BuildAnalysisPrompt(wf workflow.Workflow, detail workflow.RunDetail, targetClusterID string) (system, user, summary string, err error) {
	var chosen []workflow.ClusterRecord
	targetClusterID = strings.TrimSpace(targetClusterID)
	if targetClusterID != "" {
		for _, c := range detail.Clusters {
			if c.ID == targetClusterID {
				// 已消退项来自上一次运行，禁止跨运行挂载到当前运行的 ai_analyses。
				if c.DiffStatus == "resolved" || (c.RunID != "" && c.RunID != detail.Run.ID) {
					return "", "", "", errors.New("该条报错来自上次运行（已消退），请切换到对应历史运行后再分析")
				}
				chosen = append(chosen, c)
				break
			}
		}
		if len(chosen) == 0 {
			return "", "", "", errors.New("未找到指定的报错聚类记录")
		}
	} else {
		// 仅分析当前运行的活跃聚类，跳过仅用于对比展示的已消退项。
		for _, c := range detail.Clusters {
			if c.DiffStatus == "resolved" {
				continue
			}
			chosen = append(chosen, c)
		}
		if len(chosen) == 0 {
			return "", "", "", errors.New("本次运行暂无可分析的活跃报错或告警聚类")
		}
		// 将激增项置顶，同时保留严重级别顺序。
		spikes := make([]workflow.ClusterRecord, 0)
		rest := make([]workflow.ClusterRecord, 0, len(chosen))
		for _, c := range chosen {
			if c.IsSpike {
				spikes = append(spikes, c)
			} else {
				rest = append(rest, c)
			}
		}
		chosen = append(spikes, rest...)
		if len(chosen) > maxClustersInPrompt {
			chosen = chosen[:maxClustersInPrompt]
		}
	}
	hasIssue := false
	for _, c := range chosen {
		if c.Severity == "ERR" || c.Severity == "WARN" {
			hasIssue = true
			break
		}
	}
	if targetClusterID != "" {
		if hasIssue {
			summary = "单条报错分析 · " + logclean.TruncateRunes(logclean.Redact(chosen[0].Template), 48)
		} else {
			summary = "单条日志分析 · " + logclean.TruncateRunes(logclean.Redact(chosen[0].Template), 48)
		}
	} else if hasIssue {
		summary = fmt.Sprintf("整次运行分析（%d 类报错/告警）", len(chosen))
	} else {
		summary = fmt.Sprintf("整次运行分析（%d 类日志）", len(chosen))
	}
	if hasIssue {
		system = `你是资深的后端与容器运维排障专家。请基于已脱敏的报错聚类和 Git 代码变更快照，用简洁、直接的中文 Markdown 给出排查结论。
输出固定包含 4 个小节：
1. **核心问题判断**（优先指出新增或激增问题）
2. **最可能根因与代码关联**（不要臆造未给出的文件路径或代码行；若证据不足明确说明）
3. **建议排查与修复步骤**（给出可执行的命令、SQL 或检查点）
4. **还需补充的线索**（例如需要查哪段上下文或指标）`
	} else {
		system = `你是资深的后端与容器运维排障专家。本次采集到的聚类均为 INFO 级别（未包含 ERR/WARN），请勿强行臆造线上故障。请基于脱敏日志模板、采集窗口和 Git 快照，用简洁、直接的中文 Markdown 给出观察结论。
输出固定包含 4 个小节：
1. **运行态判断**（说明当前 INFO 日志是否正常、是否有异常高频或重复任务）
2. **潜在风险与代码关联**（指出需关注的高频接口/SQL/状态与近期改动；证据不足明确说明）
3. **建议核查与调优**（给出可执行命令、慢查点或下一步要拉取的日志窗口/行数）
4. **还需补充的线索**（例如是否需要放大 tail、延长 since 或开启特定级别日志）`
	}

	var b strings.Builder
	fmt.Fprintf(&b, "## 运行概况\n")
	fmt.Fprintf(&b, "- 工作流：%s\n", logclean.Redact(wf.Name))
	if wf.ContainerName != "" {
		fmt.Fprintf(&b, "- 容器：%s\n", logclean.Redact(wf.ContainerName))
	}
	fmt.Fprintf(&b, "- 状态：%s\n", detail.Run.Status)
	if raw := strings.TrimSpace(detail.Run.ParamsJSON); raw != "" {
		var p workflow.RunParams
		if json.Unmarshal([]byte(raw), &p) == nil {
			var parts []string
			if p.Tail > 0 {
				parts = append(parts, fmt.Sprintf("tail=%d", p.Tail))
			}
			if s := strings.TrimSpace(p.Since); s != "" {
				parts = append(parts, "近 "+s)
			}
			if len(parts) > 0 {
				fmt.Fprintf(&b, "- 采集窗口：%s\n", strings.Join(parts, " · "))
			}
		}
	}
	var latestCleanSummary string
	for _, st := range detail.Steps {
		if st.StepType == string(workflow.StepLogCleanCluster) && strings.TrimSpace(st.OutputRedacted) != "" {
			latestCleanSummary = strings.TrimSpace(st.OutputRedacted)
		}
	}
	if latestCleanSummary != "" {
		fmt.Fprintf(&b, "- 清洗摘要：%s\n", logclean.TruncateRunes(logclean.Redact(latestCleanSummary), 240))
	}
	if detail.Run.Error != "" {
		fmt.Fprintf(&b, "- 运行提示：%s\n", logclean.Redact(detail.Run.Error))
	}

	if snap := detail.Snapshot; snap != nil {
		shortSHA := snap.HeadSHA
		if len(shortSHA) > 7 {
			shortSHA = shortSHA[:7]
		}
		fmt.Fprintf(&b, "\n## 代码变更快照（只读）\n")
		fmt.Fprintf(&b, "- 分支：%s @ %s（未提交改动 %d 处）\n", logclean.Redact(snap.Branch), shortSHA, snap.DirtyCount)
		if len(snap.Commits) > 0 {
			b.WriteString("- 最近提交：\n")
			limit := min(len(snap.Commits), 8)
			for _, cm := range snap.Commits[:limit] {
				cSHA := cm.SHA
				if len(cSHA) > 7 {
					cSHA = cSHA[:7]
				}
				fmt.Fprintf(&b, "  - %s %s (%s)\n", cSHA, logclean.Redact(cm.Subject), logclean.Redact(cm.Author))
			}
		}
		if strings.TrimSpace(snap.DiffStat) != "" {
			fmt.Fprintf(&b, "- 变更统计：\n```\n%s\n```\n", escapeCodeFence(logclean.TruncateRunes(logclean.Redact(snap.DiffStat), maxDiffStatChars)))
		}
	}

	heading := "## 报错与告警聚类（已脱敏，共 %d 条）\n"
	if !hasIssue {
		heading = "## INFO 日志聚类（已脱敏，共 %d 条）\n"
	}
	fmt.Fprintf(&b, "\n"+heading, len(chosen))
	for i, c := range chosen {
		label := diffLabelCN(c)
		if label != "" {
			label = " · " + label
		}
		fmt.Fprintf(&b, "\n### %d. [%s ×%d%s]\n", i+1, severityCN(c.Severity), c.Count, label)
		fmt.Fprintf(&b, "- 模板：%s\n", logclean.Redact(c.Template))
		if c.Logger != "" {
			fmt.Fprintf(&b, "- Logger：%s\n", logclean.Redact(c.Logger))
		}
		if c.TraceID != "" {
			fmt.Fprintf(&b, "- Trace ID：%s\n", logclean.Redact(c.TraceID))
		}
		sample := escapeCodeFence(logclean.TruncateRunes(logclean.Redact(c.SampleRedacted), maxSampleChars))
		if strings.TrimSpace(sample) != "" {
			fmt.Fprintf(&b, "- 脱敏样本：\n```\n%s\n```\n", sample)
		}
	}

	return system, b.String(), summary, nil
}
