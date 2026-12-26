package ai

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"devdeck/internal/db"
)

const (
	utcNanoLayout      = "2006-01-02T15:04:05.000000000Z"
	keepAnalysesPerRun = 40
)

// ErrAnalysisNotFound 表示目标 AI 诊断会话记录不存在。
var ErrAnalysisNotFound = errors.New("AI 诊断会话不存在")

// Analysis 表示关联到某次工作流运行（及可选聚类）的持久化多轮 AI 诊断对话记录。
type Analysis struct {
	ID             string        `json:"id"`
	WorkflowID     string        `json:"workflowId"`
	RunID          string        `json:"runId"`
	ClusterID      string        `json:"clusterId,omitempty"`
	ProviderFormat string        `json:"providerFormat"`
	Model          string        `json:"model"`
	PromptSummary  string        `json:"promptSummary"`
	ResultMarkdown string        `json:"resultMarkdown"`
	Messages       []ChatMessage `json:"messages"`
	InputTokens    int           `json:"inputTokens"`
	OutputTokens   int           `json:"outputTokens"`
	CreatedAt      string        `json:"createdAt"`
}

// NewAnalysisID 生成全局唯一的 AI 诊断会话主键（供流式接口在首帧 meta 事件提前分配）。
func NewAnalysisID() string {
	var buf [8]byte
	_, _ = rand.Read(buf[:])
	return "ai-" + hex.EncodeToString(buf[:])
}

func newAnalysisID() string {
	return NewAnalysisID()
}

func marshalMessages(msgs []ChatMessage) string {
	if len(msgs) == 0 {
		return "[]"
	}
	raw, err := json.Marshal(msgs)
	if err != nil {
		return "[]"
	}
	return string(raw)
}

func hydrateMessages(rec *Analysis, rawJSON string) {
	var msgs []ChatMessage
	if strings.TrimSpace(rawJSON) != "" {
		_ = json.Unmarshal([]byte(rawJSON), &msgs)
	}
	if len(msgs) == 0 && strings.TrimSpace(rec.ResultMarkdown) != "" {
		msgs = []ChatMessage{{
			Role:      "assistant",
			Content:   rec.ResultMarkdown,
			Model:     rec.Model,
			CreatedAt: rec.CreatedAt,
		}}
	}
	if msgs == nil {
		msgs = []ChatMessage{}
	}
	rec.Messages = msgs
}

// SaveAnalysis 将 AI 诊断对话记录写入 SQLite，并按 run_id 裁剪保留最近 40 条。
func SaveAnalysis(ctx context.Context, database *db.DB, rec Analysis) (Analysis, error) {
	if database.WriteDB() == nil {
		return Analysis{}, db.ErrReadOnly
	}
	if rec.ID == "" {
		rec.ID = newAnalysisID()
	}
	if rec.CreatedAt == "" {
		rec.CreatedAt = time.Now().UTC().Format(utcNanoLayout)
	}
	if len(rec.Messages) == 0 && strings.TrimSpace(rec.ResultMarkdown) != "" {
		rec.Messages = []ChatMessage{{
			Role:      "assistant",
			Content:   rec.ResultMarkdown,
			Model:     rec.Model,
			CreatedAt: rec.CreatedAt,
		}}
	}
	msgJSON := marshalMessages(rec.Messages)

	tx, err := database.WriteDB().BeginTx(ctx, nil)
	if err != nil {
		return Analysis{}, err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `
		INSERT INTO ai_analyses(id, workflow_id, run_id, cluster_id, provider_format, model, prompt_summary, result_markdown, messages_json, input_tokens, output_tokens, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, rec.ID, rec.WorkflowID, rec.RunID, rec.ClusterID, rec.ProviderFormat, rec.Model, rec.PromptSummary, rec.ResultMarkdown, msgJSON, rec.InputTokens, rec.OutputTokens, rec.CreatedAt); err != nil {
		return Analysis{}, err
	}
	if _, err := tx.ExecContext(ctx, `
		DELETE FROM ai_analyses
		WHERE id IN (
			SELECT id FROM ai_analyses
			WHERE run_id = ?
			ORDER BY created_at DESC, rowid DESC
			LIMIT -1 OFFSET ?
		)
	`, rec.RunID, keepAnalysesPerRun); err != nil {
		return Analysis{}, err
	}
	if err := tx.Commit(); err != nil {
		return Analysis{}, err
	}
	return rec, nil
}

// GetAnalysis 按主键查询单条 AI 诊断对话记录。
func GetAnalysis(ctx context.Context, database *db.DB, id string) (Analysis, error) {
	var (
		rec     Analysis
		rawMsgs string
	)
	err := database.ReadDB().QueryRowContext(ctx, `
		SELECT id, workflow_id, run_id, cluster_id, provider_format, model, prompt_summary, result_markdown, messages_json, input_tokens, output_tokens, created_at
		FROM ai_analyses
		WHERE id = ?
	`, id).Scan(&rec.ID, &rec.WorkflowID, &rec.RunID, &rec.ClusterID, &rec.ProviderFormat, &rec.Model, &rec.PromptSummary, &rec.ResultMarkdown, &rawMsgs, &rec.InputTokens, &rec.OutputTokens, &rec.CreatedAt)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Analysis{}, ErrAnalysisNotFound
		}
		return Analysis{}, err
	}
	hydrateMessages(&rec, rawMsgs)
	return rec, nil
}

// AppendAnalysisTurn 向已有诊断会话原子追加多轮追问消息并累加 Token 用量。
func AppendAnalysisTurn(ctx context.Context, database *db.DB, id, model string, newMsgs []ChatMessage, addIn, addOut int) (Analysis, error) {
	if database.WriteDB() == nil {
		return Analysis{}, db.ErrReadOnly
	}
	tx, err := database.WriteDB().BeginTx(ctx, nil)
	if err != nil {
		return Analysis{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var (
		rec     Analysis
		rawMsgs string
	)
	err = tx.QueryRowContext(ctx, `
		SELECT id, workflow_id, run_id, cluster_id, provider_format, model, prompt_summary, result_markdown, messages_json, input_tokens, output_tokens, created_at
		FROM ai_analyses
		WHERE id = ?
	`, id).Scan(&rec.ID, &rec.WorkflowID, &rec.RunID, &rec.ClusterID, &rec.ProviderFormat, &rec.Model, &rec.PromptSummary, &rec.ResultMarkdown, &rawMsgs, &rec.InputTokens, &rec.OutputTokens, &rec.CreatedAt)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Analysis{}, ErrAnalysisNotFound
		}
		return Analysis{}, err
	}
	hydrateMessages(&rec, rawMsgs)
	rec.Messages = append(rec.Messages, newMsgs...)
	for i := len(newMsgs) - 1; i >= 0; i-- {
		if newMsgs[i].Role == "assistant" && strings.TrimSpace(newMsgs[i].Content) != "" {
			rec.ResultMarkdown = newMsgs[i].Content
			break
		}
	}
	if strings.TrimSpace(model) != "" {
		rec.Model = model
	}
	rec.InputTokens += addIn
	rec.OutputTokens += addOut
	msgJSON := marshalMessages(rec.Messages)

	if _, err := tx.ExecContext(ctx, `
		UPDATE ai_analyses
		SET model = ?, result_markdown = ?, messages_json = ?, input_tokens = ?, output_tokens = ?
		WHERE id = ?
	`, rec.Model, rec.ResultMarkdown, msgJSON, rec.InputTokens, rec.OutputTokens, rec.ID); err != nil {
		return Analysis{}, err
	}
	if err := tx.Commit(); err != nil {
		return Analysis{}, err
	}
	return rec, nil
}

// ListAnalyses 返回指定 runID 的已保存 AI 诊断对话记录，按最新优先排序。
func ListAnalyses(ctx context.Context, database *db.DB, runID string) ([]Analysis, error) {
	rows, err := database.ReadDB().QueryContext(ctx, `
		SELECT id, workflow_id, run_id, cluster_id, provider_format, model, prompt_summary, result_markdown, messages_json, input_tokens, output_tokens, created_at
		FROM ai_analyses
		WHERE run_id = ?
		ORDER BY created_at DESC, rowid DESC
		LIMIT ?
	`, runID, keepAnalysesPerRun)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]Analysis, 0)
	for rows.Next() {
		var (
			rec     Analysis
			rawMsgs string
		)
		if err := rows.Scan(&rec.ID, &rec.WorkflowID, &rec.RunID, &rec.ClusterID, &rec.ProviderFormat, &rec.Model, &rec.PromptSummary, &rec.ResultMarkdown, &rawMsgs, &rec.InputTokens, &rec.OutputTokens, &rec.CreatedAt); err != nil {
			return nil, err
		}
		hydrateMessages(&rec, rawMsgs)
		out = append(out, rec)
	}
	return out, rows.Err()
}

// DeleteAnalysis 按运行 ID 与会话 ID 精确删除单段 AI 诊断对话记录。
func DeleteAnalysis(ctx context.Context, database *db.DB, runID, analysisID string) error {
	if database.WriteDB() == nil {
		return db.ErrReadOnly
	}
	res, err := database.WriteDB().ExecContext(ctx, `
		DELETE FROM ai_analyses WHERE id = ? AND run_id = ?
	`, strings.TrimSpace(analysisID), strings.TrimSpace(runID))
	if err != nil {
		return err
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if affected == 0 {
		return ErrAnalysisNotFound
	}
	return nil
}

// ClearRunAnalyses 清空某次工作流运行关联的全部 AI 诊断对话记录。
func ClearRunAnalyses(ctx context.Context, database *db.DB, runID string) (int64, error) {
	if database.WriteDB() == nil {
		return 0, db.ErrReadOnly
	}
	res, err := database.WriteDB().ExecContext(ctx, `
		DELETE FROM ai_analyses WHERE run_id = ?
	`, strings.TrimSpace(runID))
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}
