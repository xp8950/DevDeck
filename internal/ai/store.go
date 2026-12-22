package ai

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"time"

	"devdeck/internal/db"
)

const (
	utcNanoLayout      = "2006-01-02T15:04:05.000000000Z"
	keepAnalysesPerRun = 40
)

// Analysis 表示关联到某次工作流运行（及可选聚类）的持久化 AI 诊断记录。
type Analysis struct {
	ID             string `json:"id"`
	WorkflowID     string `json:"workflowId"`
	RunID          string `json:"runId"`
	ClusterID      string `json:"clusterId,omitempty"`
	ProviderFormat string `json:"providerFormat"`
	Model          string `json:"model"`
	PromptSummary  string `json:"promptSummary"`
	ResultMarkdown string `json:"resultMarkdown"`
	InputTokens    int    `json:"inputTokens"`
	OutputTokens   int    `json:"outputTokens"`
	CreatedAt      string `json:"createdAt"`
}

func newAnalysisID() string {
	var buf [8]byte
	_, _ = rand.Read(buf[:])
	return "ai-" + hex.EncodeToString(buf[:])
}

// SaveAnalysis 将 AI 分析记录写入 SQLite，并按 run_id 裁剪保留最近 40 条。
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
	tx, err := database.WriteDB().BeginTx(ctx, nil)
	if err != nil {
		return Analysis{}, err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `
		INSERT INTO ai_analyses(id, workflow_id, run_id, cluster_id, provider_format, model, prompt_summary, result_markdown, input_tokens, output_tokens, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, rec.ID, rec.WorkflowID, rec.RunID, rec.ClusterID, rec.ProviderFormat, rec.Model, rec.PromptSummary, rec.ResultMarkdown, rec.InputTokens, rec.OutputTokens, rec.CreatedAt); err != nil {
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

// ListAnalyses 返回指定 runID 的已保存 AI 分析记录，按最新优先排序。
func ListAnalyses(ctx context.Context, database *db.DB, runID string) ([]Analysis, error) {
	rows, err := database.ReadDB().QueryContext(ctx, `
		SELECT id, workflow_id, run_id, cluster_id, provider_format, model, prompt_summary, result_markdown, input_tokens, output_tokens, created_at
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
		var rec Analysis
		if err := rows.Scan(&rec.ID, &rec.WorkflowID, &rec.RunID, &rec.ClusterID, &rec.ProviderFormat, &rec.Model, &rec.PromptSummary, &rec.ResultMarkdown, &rec.InputTokens, &rec.OutputTokens, &rec.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}
