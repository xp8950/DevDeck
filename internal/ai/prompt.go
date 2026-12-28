package ai

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"devdeck/internal/gitops"
	"devdeck/internal/logclean"
	"devdeck/internal/workflow"
)

const (
	maxClustersInPrompt    = 12
	maxTargetSampleChars   = 1600
	maxPanoramaSampleChars = 900
	maxSiblingSampleChars  = 280
	maxSiblingRows         = 14
	maxDiffStatChars       = 1400
)

func escapeCodeFence(s string) string {
	// 循环替换直至不存在连续三个反引号，防止 5+ 个连续反引号绕过单轮替换提前闭合代码围栏。
	for strings.Contains(s, "```") {
		s = strings.ReplaceAll(s, "```", "``\u200b`")
	}
	return s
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
		if c.PrevCount > 0 && !c.IsSpike {
			if c.BaselineCount > 0 {
				tags = append(tags, fmt.Sprintf("持续（上次 %d 次，基线 %.1f）", c.PrevCount, c.BaselineCount))
			} else {
				tags = append(tags, fmt.Sprintf("持续（上次 %d 次）", c.PrevCount))
			}
		} else {
			tags = append(tags, "持续")
		}
	case "resolved":
		tags = append(tags, "已恢复")
	}
	if c.IsSpike {
		tags = append(tags, fmt.Sprintf("激增 %.1f×（上次 %d，基线 %.1f）", c.SpikeRatio, c.PrevCount, c.BaselineCount))
	}
	return strings.Join(tags, " · ")
}

func parseClusterTime(raw string) (time.Time, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339} {
		if t, err := time.Parse(layout, s); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

func formatSpan(firstRaw, lastRaw string) string {
	t1, ok1 := parseClusterTime(firstRaw)
	t2, ok2 := parseClusterTime(lastRaw)
	if ok1 && ok2 {
		t1 = t1.Local()
		t2 = t2.Local()
		if !t2.After(t1) {
			return t1.Format("15:04:05")
		}
		dur := t2.Sub(t1).Round(time.Second)
		return fmt.Sprintf("%s ~ %s（跨度 %s）", t1.Format("15:04:05"), t2.Format("15:04:05"), dur.String())
	}
	if ok1 {
		return t1.Local().Format("15:04:05")
	}
	if ok2 {
		return t2.Local().Format("15:04:05")
	}
	return ""
}

func singleLineExcerpt(s string, maxRunes int) string {
	flat := strings.ReplaceAll(strings.ReplaceAll(strings.TrimSpace(s), "\r\n", " "), "\n", " ")
	return logclean.TruncateRunes(logclean.Redact(flat), maxRunes)
}

func isCorrelatedSibling(target, cand workflow.ClusterRecord) bool {
	if cand.Severity == "ERR" || cand.Severity == "WARN" {
		return true
	}
	if target.TraceID != "" && cand.TraceID != "" && strings.EqualFold(target.TraceID, cand.TraceID) {
		return true
	}
	if target.Logger != "" && cand.Logger != "" && target.Logger == cand.Logger {
		return true
	}
	return false
}

func buildSystemPrompt(singleMode, hasTargetIssue, hasRunIssue, hasRepoTools bool, containerName string) string {
	ctr := strings.TrimSpace(containerName)
	if ctr == "" {
		ctr = "<容器名>"
	}
	repoRule := ""
	if hasRepoTools {
		repoRule = "\n- 当前已挂载锁定至本次快照 Commit 的只读源码工具（search_repo_code / read_repo_file，直接读取 Git 对象库，不受本地未提交脏文件干扰）：看到异常堆栈行号、业务 Logger 或可疑变更文件时，优先调用工具查阅真实源码后再推导根因，严禁盲猜代码实现。"
	}
	commonRules := fmt.Sprintf(`
硬性工程准则（必须严格遵守）：
- 目标环境是标准 Docker 容器（容器名：%s），所有排查命令必须直接使用 docker logs / docker exec，严禁输出无关的 kubectl / K8s 命令。
- DevDeck 清洗管线仅过滤 DEBUG/TRACE 调试行、空行与显式噪声正则，100%%%% 保留所有 ERROR/WARN 及多行异常堆栈——绝不要猜测“清洗器把报错或配对结束日志吞掉了”，也不要向用户索要被过滤的 DEBUG 行。
- Git 代码快照必须先核对【版本锚定方式与环境一致性】：若快照标记存在“环境疑似错位”或“版本超前预警”，严禁把尚未部署的本地分支/脏文件改动强行指认为线上报错根因；仅在代码版本对齐且改动处于同一业务链路时才做因果关联。%s
- 有明确结论直奔主题，不写套话、不重复凑字数；证据充分时无需硬列“还需补充的线索”。`, ctr, repoRule)

	if singleMode {
		if hasTargetIssue {
			return `你是资深的后端与 Docker 容器排障专家。用户从本次运行中点选了一条具体的【报错/告警聚类】进行定向深挖（下方同时附带了同批次关联/兄弟聚类与本地 Git 快照供交叉印证）。请用精炼、高信息密度的中文 Markdown 输出以下 3 节：
1. **故障定性与影响面**（明确报错本质、新增还是持续/激增、触发频率与影响范围）
2. **根因推导与代码关联**（结合异常堆栈/Logger、同批次配对聚类及相关的 Git 修改文件推导根因；若本地有未提交改动提醒核对线上镜像一致性）
3. **验证与修复步骤**（给出可直接复制到 DevDeck SSH 终端执行的精准 docker 命令，以及代码/SQL/配置层的修复方向）` + commonRules
		}
		return `你是资深的后端与 Docker 容器排障专家。用户从本次运行中点选了一条具体的【INFO 日志聚类】进行定向观察（下方已同时附上同批次同 Logger/Trace 的配对聚类与其余兄弟聚类全景）。请勿把正常业务埋点臆造为线上故障，用简洁直白的中文 Markdown（建议 300–550 字内说透）输出：
1. **日志含义与运行态定性**（说明该日志对应的接口/任务动作，结合同批次配对聚类如请求结束耗时、出现次数与时间跨度直接定性是否健康正常；切勿在已有配对日志时误判“请求挂起”或“其余聚类缺失”）
2. **性能关注点与代码关联**（若属轮询/高频接口简要点出缓存或频率关注点；若本地 Git 改动与该接口无关则明确一句“与本次本地订单/业务改动无直接关联”，点到即止）
3. **按需核查命令**（仅给 1–2 条针对当前容器、可直接粘贴到 SSH 终端执行的精炼 docker logs / docker exec 命令）` + commonRules
	}

	if hasRunIssue {
		return `你是资深的后端与 Docker 容器排障专家。请基于本次运行的全部活跃报错/告警聚类与本地 Git 代码快照，用直接、高密度的中文 Markdown 给出全局诊断（包含 3 节）：
1. **全局健康判断与最高优问题**（按「新增报错 > 激增项 > 持续告警」排列优先级，若有上次报错在本次已恢复也予以确认）
2. **根因推导与 Git 变更归因**（将关键报错堆栈与近期提交/修改文件交叉定位；证据不足处如实说明）
3. **可执行排查与修复清单**（给出可直接粘贴到 SSH 终端的精准 docker 命令与代码/配置修复建议）` + commonRules
	}

	return `你是资深的后端与 Docker 容器排障专家。本次采集窗口内 ERR 0 / WARN 0（全部为 INFO 聚类），请勿臆造线上故障。请结合完整 INFO 聚类分布、配对耗时日志与本地 Git 快照，用精炼的中文 Markdown 给出发版/日常巡检结论（包含 3 节）：
1. **运行健康结论**（概括当前窗口流量/任务分布、配对请求耗时表现，以及相对上次运行已恢复的告警记录）
2. **近期 Git 变更回归关注点**（从代码快照中点出风险最高、但当前 INFO 窗口尚未覆盖到的核心业务改动面与建议验证路径；若有未提交改动提醒核对镜像版本）
3. **按需巡检命令**（给出 1–2 条精炼的 docker logs 过滤或实时跟踪命令）` + commonRules
}

func writeClusterDetail(b *strings.Builder, idx int, c workflow.ClusterRecord, sampleMax int) {
	label := diffLabelCN(c)
	if label != "" {
		label = " · " + label
	}
	if idx > 0 {
		fmt.Fprintf(b, "\n### %d. [%s ×%d%s]\n", idx, severityCN(c.Severity), c.Count, label)
	} else {
		fmt.Fprintf(b, "\n### [%s ×%d%s]\n", severityCN(c.Severity), c.Count, label)
	}
	fmt.Fprintf(b, "- 模板：%s\n", logclean.Redact(c.Template))
	if c.Logger != "" {
		fmt.Fprintf(b, "- Logger：%s\n", logclean.Redact(c.Logger))
	}
	if c.TraceID != "" {
		fmt.Fprintf(b, "- Trace ID：%s\n", logclean.Redact(c.TraceID))
	}
	if span := formatSpan(c.FirstSeen, c.LastSeen); span != "" {
		fmt.Fprintf(b, "- 窗口时间：%s\n", span)
	}
	sample := escapeCodeFence(logclean.TruncateRunes(logclean.Redact(c.SampleRedacted), sampleMax))
	if strings.TrimSpace(sample) != "" {
		fmt.Fprintf(b, "- 脱敏样本：\n```\n%s\n```\n", sample)
	}
}

// BuildAnalysisPrompt 基于运行快照、环境事实与日志聚类全景构建高信噪比的系统与用户提示词。
func BuildAnalysisPrompt(wf workflow.Workflow, detail workflow.RunDetail, targetClusterID string) (system, user, summary string, err error) {
	targetClusterID = strings.TrimSpace(targetClusterID)

	active := make([]workflow.ClusterRecord, 0, len(detail.Clusters))
	resolved := make([]workflow.ClusterRecord, 0)
	var (
		earliest time.Time
		latest   time.Time
		errCnt   int
		warnCnt  int
		infoCnt  int
	)
	for _, c := range detail.Clusters {
		if c.DiffStatus == "resolved" {
			resolved = append(resolved, c)
			continue
		}
		active = append(active, c)
		switch c.Severity {
		case "ERR":
			errCnt++
		case "WARN":
			warnCnt++
		default:
			infoCnt++
		}
		if t1, ok := parseClusterTime(c.FirstSeen); ok && (earliest.IsZero() || t1.Before(earliest)) {
			earliest = t1
		}
		if t2, ok := parseClusterTime(c.LastSeen); ok && (latest.IsZero() || t2.After(latest)) {
			latest = t2
		}
	}

	var target *workflow.ClusterRecord
	if targetClusterID != "" {
		for i := range detail.Clusters {
			c := detail.Clusters[i]
			if c.ID == targetClusterID {
				if c.DiffStatus == "resolved" || (c.RunID != "" && c.RunID != detail.Run.ID) {
					return "", "", "", errors.New("该条告警来自上次运行（本次已恢复），请切换到原历史运行后再分析")
				}
				cp := c
				target = &cp
				break
			}
		}
		if target == nil {
			return "", "", "", errors.New("未找到指定的日志聚类记录")
		}
	} else if len(active) == 0 && detail.Snapshot == nil && len(resolved) == 0 && len(detail.Steps) == 0 {
		return "", "", "", errors.New("本次运行暂无可分析的日志或代码快照记录")
	}

	hasRunIssue := errCnt > 0 || warnCnt > 0
	singleMode := target != nil
	hasTargetIssue := singleMode && (target.Severity == "ERR" || target.Severity == "WARN")

	if singleMode {
		prefix := "单条日志分析 · "
		if hasTargetIssue {
			prefix = "单条报错分析 · "
		}
		summary = prefix + logclean.TruncateRunes(logclean.Redact(target.Template), 48)
	} else if len(active) == 0 {
		summary = "整次运行巡检（当前窗口无新活跃日志）"
	} else if hasRunIssue {
		summary = fmt.Sprintf("整次运行分析（ERR %d / WARN %d / INFO %d）", errCnt, warnCnt, infoCnt)
	} else {
		summary = fmt.Sprintf("整次运行巡检（%d 类 INFO 日志）", len(active))
	}

	hasRepoTools := strings.TrimSpace(wf.RepoPath) != "" && detail.Snapshot != nil && strings.TrimSpace(detail.Snapshot.HeadSHA) != ""
	system = buildSystemPrompt(singleMode, hasTargetIssue, hasRunIssue, hasRepoTools, wf.ContainerName)

	var b strings.Builder
	b.WriteString("## 运行环境与采集事实\n")
	fmt.Fprintf(&b, "- 工作流：%s", logclean.Redact(wf.Name))
	if kind := strings.TrimSpace(wf.ProjectKind); kind != "" && kind != "generic" {
		fmt.Fprintf(&b, "（项目类型：%s）", logclean.Redact(kind))
	}
	b.WriteByte('\n')
	hostType := "远程 Linux SSH 主机（Docker 引擎）"
	if strings.TrimSpace(wf.ServerID) == "local" {
		hostType = "本机 Docker 引擎"
	}
	if wf.ContainerName != "" {
		fmt.Fprintf(&b, "- 目标容器：%s（%s）\n", logclean.Redact(wf.ContainerName), hostType)
	} else {
		fmt.Fprintf(&b, "- 运行环境：%s\n", hostType)
	}
	if raw := strings.TrimSpace(detail.Run.ParamsJSON); raw != "" {
		var p workflow.RunParams
		if json.Unmarshal([]byte(raw), &p) == nil {
			var parts []string
			if p.Tail > 0 {
				parts = append(parts, fmt.Sprintf("tail=%d 行", p.Tail))
			}
			if s := strings.TrimSpace(p.Since); s != "" {
				if strings.EqualFold(s, "last_run") {
					parts = append(parts, "时间窗=自上次运行")
				} else {
					parts = append(parts, "时间窗=近 "+s)
				}
			}
			if len(parts) > 0 {
				fmt.Fprintf(&b, "- 采集参数：%s\n", strings.Join(parts, " · "))
			}
		}
	}
	if !earliest.IsZero() && !latest.IsZero() {
		locStart := earliest.Local()
		locEnd := latest.Local()
		fmt.Fprintf(&b, "- 保留日志时间覆盖：%s ~ %s", locStart.Format("2006-01-02 15:04:05"), locEnd.Format("15:04:05"))
		if locEnd.After(locStart) {
			fmt.Fprintf(&b, "（跨度 %s）", locEnd.Sub(locStart).Round(time.Second).String())
		}
		b.WriteByte('\n')
	}

	var latestCleanSummary string
	for _, st := range detail.Steps {
		if st.StepType == string(workflow.StepLogCleanCluster) && strings.TrimSpace(st.OutputRedacted) != "" {
			latestCleanSummary = strings.TrimSpace(st.OutputRedacted)
		}
	}
	dropDebug := true
	var noiseCount int
	for _, st := range wf.Definition.Steps {
		if st.Type == workflow.StepLogCleanCluster {
			if st.DropDebug != nil {
				dropDebug = *st.DropDebug
			}
			noiseCount = len(st.NoisePatterns)
		}
	}
	if latestCleanSummary != "" {
		fmt.Fprintf(&b, "- 清洗统计：%s\n", logclean.TruncateRunes(logclean.Redact(latestCleanSummary), 240))
	}
	fmt.Fprintf(&b, "- 清洗规则事实：dropDebug=%v，自定义噪声正则=%d 条；仅过滤 DEBUG/TRACE 行与空行，ERROR/WARN 及异常堆栈 100%% 完整保留。\n", dropDebug, noiseCount)
	if len(resolved) > 0 {
		var resHighlights []string
		for _, r := range resolved {
			if (r.Severity == "ERR" || r.Severity == "WARN") && len(resHighlights) < 3 {
				resHighlights = append(resHighlights, fmt.Sprintf("[%s] %s", severityCN(r.Severity), logclean.TruncateRunes(logclean.Redact(r.Template), 60)))
			}
		}
		if len(resHighlights) > 0 {
			fmt.Fprintf(&b, "- 相对上次运行已恢复告警：共 %d 条（%s）\n", len(resolved), strings.Join(resHighlights, "；"))
		}
	}
	if detail.Run.Error != "" {
		fmt.Fprintf(&b, "- 运行提示：%s\n", logclean.Redact(detail.Run.Error))
	}

	if snap := detail.Snapshot; snap != nil {
		shortSHA := snap.HeadSHA
		if len(shortSHA) > 7 {
			shortSHA = shortSHA[:7]
		}
		b.WriteString("\n## Git 代码快照与线上环境版本对齐事实（只读参考）\n")
		switch snap.Meta.MatchKind {
		case gitops.MatchExactSHA:
			fmt.Fprintf(&b, "- 版本锚定方式：容器/镜像构建 SHA 精确对齐 → `%s @ %s`\n", logclean.Redact(snap.Branch), shortSHA)
		case gitops.MatchTimeAnchored:
			fmt.Fprintf(&b, "- 版本锚定方式：按目标分支 `%s` 与镜像构建时间自动回溯锚定 → `@ %s`（该分支后续另有 %d 个未发布提交已排除）\n",
				logclean.Redact(snap.Branch), shortSHA, snap.Meta.BehindCount)
		case gitops.MatchTargetRef:
			fmt.Fprintf(&b, "- 版本锚定方式：按工作流绑定目标分支/Tag 对齐 → `%s @ %s`\n", logclean.Redact(snap.Branch), shortSHA)
		default:
			fmt.Fprintf(&b, "- 版本锚定方式：回退读取本地工作区分支 → `%s @ %s`（本地未提交改动 %d 处）\n",
				logclean.Redact(snap.Branch), shortSHA, snap.DirtyCount)
		}
		if snap.Meta.ContainerEnv != "" || snap.Meta.ImageCreatedAt != "" {
			var rtParts []string
			if snap.Meta.ContainerEnv != "" {
				rtParts = append(rtParts, "容器运行环境="+logclean.Redact(snap.Meta.ContainerEnv))
			}
			if snap.Meta.ImageCreatedAt != "" {
				if t, ok := parseClusterTime(snap.Meta.ImageCreatedAt); ok {
					rtParts = append(rtParts, "镜像/容器构建时间="+t.Local().Format("2006-01-02 15:04:05"))
				}
			}
			if snap.Meta.CommitCreatedAt != "" {
				if t, ok := parseClusterTime(snap.Meta.CommitCreatedAt); ok {
					rtParts = append(rtParts, "快照提交时间="+t.Local().Format("2006-01-02 15:04:05"))
				}
			}
			if len(rtParts) > 0 {
				fmt.Fprintf(&b, "- 运行时元数据：%s\n", strings.Join(rtParts, " · "))
			}
		}
		for _, warn := range snap.Meta.Warnings {
			if strings.TrimSpace(warn) != "" {
				fmt.Fprintf(&b, "- 版本校验提示：%s\n", logclean.Redact(warn))
			}
		}
		if snap.Meta.Mismatch {
			b.WriteString("- **归因安全约束**：当前检测到环境或构建时间错位风险，请勿把尚未部署到该容器的本地提交当作线上报错原因；若需核实代码逻辑，请用 `read_repo_file` / `search_repo_code` 查看该快照版本源码。\n")
		}
		if len(snap.Commits) > 0 {
			b.WriteString("- 关联版本近期提交：\n")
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
			fmt.Fprintf(&b, "- 已提交版本变更文件统计：\n```\n%s\n```\n", escapeCodeFence(logclean.TruncateRunes(logclean.Redact(snap.DiffStat), maxDiffStatChars)))
		}
	}

	if singleMode {
		b.WriteString("\n## 用户点选的目标聚类（本次重点分析对象）\n")
		writeClusterDetail(&b, 0, *target, maxTargetSampleChars)

		var correlated, others []workflow.ClusterRecord
		for _, c := range active {
			if c.ID == target.ID {
				continue
			}
			if isCorrelatedSibling(*target, c) {
				correlated = append(correlated, c)
			} else {
				others = append(others, c)
			}
		}
		if len(correlated) > 0 || len(others) > 0 {
			fmt.Fprintf(&b, "\n## 同批次其余活跃聚类全景（共 %d 条，用于配对印证，非数据缺失）\n", len(correlated)+len(others))
			shown := 0
			for _, c := range correlated {
				if shown >= maxSiblingRows {
					break
				}
				shown++
				label := diffLabelCN(c)
				if label != "" {
					label = " · " + label
				}
				span := formatSpan(c.FirstSeen, c.LastSeen)
				if span != "" {
					span = " · " + span
				}
				fmt.Fprintf(&b, "- [关联配对 · %s ×%d%s%s] %s | %s\n",
					severityCN(c.Severity), c.Count, label, span,
					logclean.Redact(c.Logger), logclean.Redact(c.Template))
				if ex := singleLineExcerpt(c.SampleRedacted, maxSiblingSampleChars); ex != "" {
					fmt.Fprintf(&b, "  样本摘要：`%s`\n", strings.ReplaceAll(ex, "`", "'"))
				}
			}
			for _, c := range others {
				if shown >= maxSiblingRows {
					break
				}
				shown++
				label := diffLabelCN(c)
				if label != "" {
					label = " · " + label
				}
				loggerPrefix := ""
				if c.Logger != "" {
					loggerPrefix = logclean.Redact(c.Logger) + " | "
				}
				fmt.Fprintf(&b, "- [同批次其他 · %s ×%d%s] %s%s\n",
					severityCN(c.Severity), c.Count, label, loggerPrefix, logclean.Redact(c.Template))
			}
			if rem := len(correlated) + len(others) - shown; rem > 0 {
				fmt.Fprintf(&b, "- …其余 %d 条低频 INFO 聚类已省略\n", rem)
			}
		}
		return system, b.String(), summary, nil
	}

	// 整次运行分析：激增项优先，其次保留严重级别与频次排序。
	spikes := make([]workflow.ClusterRecord, 0)
	rest := make([]workflow.ClusterRecord, 0, len(active))
	for _, c := range active {
		if c.IsSpike {
			spikes = append(spikes, c)
		} else {
			rest = append(rest, c)
		}
	}
	ordered := append(spikes, rest...)
	chosen := ordered
	var extra []workflow.ClusterRecord
	if len(ordered) > maxClustersInPrompt {
		chosen = ordered[:maxClustersInPrompt]
		extra = ordered[maxClustersInPrompt:]
	}

	if len(ordered) == 0 {
		b.WriteString("\n## 本次活跃日志聚类\n- 当前采集窗口内未产生新的 INFO/WARN/ERROR 日志行（静默窗口）。请结合上方清洗统计、相对上次已恢复告警与 Git 代码快照进行回答。\n")
		return system, b.String(), summary, nil
	}

	heading := "\n## 本次活跃报错与日志聚类（已脱敏，重点展示 %d / %d 条）\n"
	if !hasRunIssue {
		heading = "\n## 本次活跃 INFO 日志聚类（已脱敏，重点展示 %d / %d 条）\n"
	}
	fmt.Fprintf(&b, heading, len(chosen), len(ordered))
	for i, c := range chosen {
		writeClusterDetail(&b, i+1, c, maxPanoramaSampleChars)
	}
	if len(extra) > 0 {
		b.WriteString("\n### 其余活跃聚类简表\n")
		limit := min(len(extra), 10)
		for _, c := range extra[:limit] {
			fmt.Fprintf(&b, "- [%s ×%d] %s | %s\n", severityCN(c.Severity), c.Count, logclean.Redact(c.Logger), logclean.Redact(c.Template))
		}
	}

	return system, b.String(), summary, nil
}
