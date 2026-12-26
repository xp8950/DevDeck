package mysqlclient

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

const (
	defaultSQLMaxRows  = 500
	hardSQLMaxRows     = 2000
	maxBatchStatements = 100
)

// DBSqlExecuteInput 描述 SQL 控制台执行请求。
type DBSqlExecuteInput struct {
	Database         string `json:"database"`
	SQL              string `json:"sql"`
	MaxRows          int    `json:"maxRows"`
	ConfirmDangerous bool   `json:"confirmDangerous"`
}

// DBSqlStatementResult 描述单条 SQL 语句的执行结果。
type DBSqlStatementResult struct {
	Statement    string   `json:"statement"`
	IsQuery      bool     `json:"isQuery"`
	Columns      []string `json:"columns,omitempty"`
	ColumnTypes  []string `json:"columnTypes,omitempty"`
	Rows         [][]any  `json:"rows,omitempty"`
	Truncated    bool     `json:"truncated,omitempty"`
	AffectedRows *int64   `json:"affectedRows,omitempty"`
	LastInsertID *int64   `json:"lastInsertId,omitempty"`
	DurationMs   int64    `json:"durationMs"`
}

// MarshalJSON 确保查询结果即便为 0 行也始终序列化空数组 rows/columns，避免前端读取 undefined。
func (r DBSqlStatementResult) MarshalJSON() ([]byte, error) {
	if r.IsQuery {
		cols := r.Columns
		if cols == nil {
			cols = []string{}
		}
		colTypes := r.ColumnTypes
		if colTypes == nil {
			colTypes = []string{}
		}
		rows := r.Rows
		if rows == nil {
			rows = [][]any{}
		}
		return json.Marshal(struct {
			Statement   string   `json:"statement"`
			IsQuery     bool     `json:"isQuery"`
			Columns     []string `json:"columns"`
			ColumnTypes []string `json:"columnTypes"`
			Rows        [][]any  `json:"rows"`
			Truncated   bool     `json:"truncated"`
			DurationMs  int64    `json:"durationMs"`
		}{
			Statement:   r.Statement,
			IsQuery:     true,
			Columns:     cols,
			ColumnTypes: colTypes,
			Rows:        rows,
			Truncated:   r.Truncated,
			DurationMs:  r.DurationMs,
		})
	}
	return json.Marshal(struct {
		Statement    string `json:"statement"`
		IsQuery      bool   `json:"isQuery"`
		AffectedRows *int64 `json:"affectedRows,omitempty"`
		LastInsertID *int64 `json:"lastInsertId,omitempty"`
		DurationMs   int64  `json:"durationMs"`
	}{
		Statement:    r.Statement,
		IsQuery:      false,
		AffectedRows: r.AffectedRows,
		LastInsertID: r.LastInsertID,
		DurationMs:   r.DurationMs,
	})
}

// DBSqlExecuteResult 描述多语句 SQL 批量执行总结果。
type DBSqlExecuteResult struct {
	Results         []DBSqlStatementResult `json:"results"`
	TotalDurationMs int64                  `json:"totalDurationMs"`
}

func discardConn(c *sql.Conn) {
	if c == nil {
		return
	}
	_ = c.Raw(func(_ any) error { return driver.ErrBadConn })
}

// ExecuteSQL 拆分并校验 SQL 语句，实施只读锁（403）与高危语句拦截（409），并在同一会话连接上顺序执行。
func (pm *PoolManager) ExecuteSQL(
	ctx context.Context,
	serverID, connID string,
	in DBSqlExecuteInput,
) (execRes DBSqlExecuteResult, retErr error) {
	stmts, err := SplitSQLStatements(in.SQL)
	if err != nil {
		return DBSqlExecuteResult{}, err
	}
	if len(stmts) == 0 {
		return DBSqlExecuteResult{}, &BadInputError{Code: "empty_sql", Message: "请输入要执行的 SQL 语句"}
	}
	if len(stmts) > maxBatchStatements {
		return DBSqlExecuteResult{}, &BadInputError{
			Code:    "too_many_statements",
			Message: fmt.Sprintf("单次最多支持执行 %d 条 SQL 语句", maxBatchStatements),
		}
	}

	maxRows := in.MaxRows
	if maxRows <= 0 {
		maxRows = defaultSQLMaxRows
	}
	maxRows = min(maxRows, hardSQLMaxRows)

	cfg, db, err := pm.getConnAndPool(ctx, serverID, connID)
	if err != nil {
		return DBSqlExecuteResult{}, err
	}

	// Pre-flight check ALL statements before running any statement.
	classes := make([]SQLClassification, len(stmts))
	taintsSession := false
	for i, stmt := range stmts {
		cls := ClassifySQL(stmt)
		classes[i] = cls
		if cfg.ReadOnly && !cls.IsReadOnly {
			return DBSqlExecuteResult{}, &ReadOnlyError{
				Message: fmt.Sprintf("当前连接已开启只读保护锁，禁止执行非只读语句 (%s)", cls.Verb),
			}
		}
		if cls.IsDangerous && !in.ConfirmDangerous {
			return DBSqlExecuteResult{}, &DangerousSQLError{
				Message:   cls.DangerReason,
				Statement: stmt,
			}
		}
		if cls.TaintsSession {
			taintsSession = true
		}
	}

	targetDB := strings.TrimSpace(in.Database)
	if targetDB == "" {
		targetDB = strings.TrimSpace(cfg.DefaultDatabase)
	}
	if targetDB != "" {
		if err := ValidateIdent(targetDB); err != nil {
			return DBSqlExecuteResult{}, err
		}
		taintsSession = true
	}

	totalStart := time.Now()
	sqlConn, err := db.Conn(ctx)
	if err != nil {
		return DBSqlExecuteResult{}, err
	}
	defer func() {
		if retErr != nil {
			taintsSession = true
		}
		if taintsSession {
			discardConn(sqlConn)
		}
		_ = sqlConn.Close()
	}()

	if targetDB != "" {
		if _, err := sqlConn.ExecContext(ctx, "USE "+QuoteIdent(targetDB)); err != nil {
			taintsSession = true
			return DBSqlExecuteResult{}, err
		}
	}

	results := make([]DBSqlStatementResult, 0, len(stmts))
	for i, stmt := range stmts {
		cls := classes[i]
		stmtStart := time.Now()
		if cls.ReturnsRows {
			rows, err := sqlConn.QueryContext(ctx, stmt)
			if err != nil {
				return DBSqlExecuteResult{}, err
			}
			cols, colTypes, dataRows, truncated, scanErr := scanResultRows(rows, maxRows)
			_ = rows.Close()
			if scanErr != nil {
				return DBSqlExecuteResult{}, scanErr
			}
			dur := max(time.Since(stmtStart).Milliseconds(), 0)
			if len(cols) == 0 {
				zero := int64(0)
				results = append(results, DBSqlStatementResult{
					Statement:    stmt,
					IsQuery:      false,
					AffectedRows: &zero,
					DurationMs:   dur,
				})
				continue
			}
			results = append(results, DBSqlStatementResult{
				Statement:   stmt,
				IsQuery:     true,
				Columns:     cols,
				ColumnTypes: colTypes,
				Rows:        dataRows,
				Truncated:   truncated,
				DurationMs:  dur,
			})
		} else {
			res, err := sqlConn.ExecContext(ctx, stmt)
			if err != nil {
				return DBSqlExecuteResult{}, err
			}
			dur := max(time.Since(stmtStart).Milliseconds(), 0)
			aff, _ := res.RowsAffected()
			lastID, _ := res.LastInsertId()
			results = append(results, DBSqlStatementResult{
				Statement:    stmt,
				IsQuery:      false,
				AffectedRows: &aff,
				LastInsertID: &lastID,
				DurationMs:   dur,
			})
		}
	}

	return DBSqlExecuteResult{
		Results:         results,
		TotalDurationMs: max(time.Since(totalStart).Milliseconds(), 0),
	}, nil
}
