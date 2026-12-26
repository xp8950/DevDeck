package mysqlclient

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"strconv"
	"strings"
	"time"
)

const (
	// ExportCSV 导出携带 UTF-8 BOM 的 CSV 文件。
	ExportCSV = "csv"
	// ExportJSON 导出流式 JSON 对象数组。
	ExportJSON = "json"
	// ExportSQL 导出批量 INSERT INTO SQL 脚本。
	ExportSQL = "sql"

	exportFlushBatchRows = 256
	exportSQLInsertBatch = 100
)

// ExportParams 描述流式导出参数（支持整表/WHERE 过滤导出或单条只读 SQL 结果导出）。
type ExportParams struct {
	Database string
	Table    string
	Format   string
	Where    string
	SQL      string
}

func sanitizeExportFilenamePart(s string) string {
	r := strings.NewReplacer("/", "_", "\\", "_", " ", "_", ":", "_", "\"", "", "'", "", ";", "_")
	cleaned := strings.TrimSpace(r.Replace(s))
	if cleaned == "" {
		return "query"
	}
	return cleaned
}

func exportContentType(format string) (string, string, error) {
	switch strings.ToLower(strings.TrimSpace(format)) {
	case ExportCSV:
		return "text/csv; charset=utf-8", "csv", nil
	case ExportJSON:
		return "application/json; charset=utf-8", "json", nil
	case ExportSQL:
		return "application/sql; charset=utf-8", "sql", nil
	default:
		return "", "", &BadInputError{Code: "invalid_format", Message: fmt.Sprintf("不支持的导出格式: %s（仅支持 csv / json / sql）", format)}
	}
}

// normalizeExportValue 将扫描值无损转换为流式导出值，绝不截断超长 TEXT/JSON 或 BLOB/VARBINARY。
func normalizeExportValue(raw any, dbType string) any {
	if raw == nil {
		return nil
	}
	switch v := raw.(type) {
	case bool:
		return v
	case int64:
		if v >= -maxSafeJSInt && v <= maxSafeJSInt {
			return v
		}
		return strconv.FormatInt(v, 10)
	case uint64:
		if v <= maxSafeJSInt {
			return int64(v)
		}
		return strconv.FormatUint(v, 10)
	case int:
		return int64(v)
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return strconv.FormatFloat(v, 'g', -1, 64)
		}
		return v
	case float32:
		f := float64(v)
		if math.IsNaN(f) || math.IsInf(f, 0) {
			return strconv.FormatFloat(f, 'g', -1, 32)
		}
		return f
	case time.Time:
		return v.Format("2006-01-02 15:04:05")
	case string:
		return v
	case []byte:
		if isBitColumnType(dbType) {
			if len(v) == 1 && (v[0] == 0 || v[0] == 1) {
				return int64(v[0])
			}
			return "0x" + hex.EncodeToString(v)
		}
		if isStrictBinaryColumnType(dbType) || !isPrintableUTF8(v) {
			if len(v) == 0 && !isStrictBinaryColumnType(dbType) {
				return ""
			}
			return "0x" + hex.EncodeToString(v)
		}
		return string(v)
	default:
		return fmt.Sprint(v)
	}
}

func formatCSVCell(v any, dbType string) string {
	norm := normalizeExportValue(v, dbType)
	if norm == nil {
		return ""
	}
	switch val := norm.(type) {
	case string:
		return val
	case bool:
		if val {
			return "true"
		}
		return "false"
	case int64:
		return strconv.FormatInt(val, 10)
	case float64:
		return strconv.FormatFloat(val, 'f', -1, 64)
	default:
		return fmt.Sprint(val)
	}
}

func formatExportSQLLiteral(raw any, dbType string) string {
	if raw == nil {
		return "NULL"
	}
	if b, ok := raw.([]byte); ok {
		if isBitColumnType(dbType) {
			if len(b) == 1 && (b[0] == 0 || b[0] == 1) {
				return strconv.Itoa(int(b[0]))
			}
			return fmt.Sprintf("0x%x", b)
		}
		if isStrictBinaryColumnType(dbType) || !isPrintableUTF8(b) {
			if len(b) == 0 && !isStrictBinaryColumnType(dbType) {
				return "''"
			}
			return fmt.Sprintf("0x%x", b)
		}
		return EscapeSQLString(string(b))
	}
	return FormatSQLLiteral(raw)
}

// StreamExport 执行预校验查询并以常量内存流式输出 CSV（含 UTF-8 BOM）、JSON 或批量 INSERT SQL。
// onStart 在底层查询建流成功、开始写入响应字节前回调，以便调用方在出错时仍能返回标准 JSON 错误码。
func (pm *PoolManager) StreamExport(
	ctx context.Context,
	serverID, connID string,
	params ExportParams,
	onStart func(contentType, filename string) io.Writer,
	flushFn func(),
) error {
	contentType, ext, err := exportContentType(params.Format)
	if err != nil {
		return err
	}
	format := ext

	cfg, db, err := pm.getConnAndPool(ctx, serverID, connID)
	if err != nil {
		return err
	}

	dbName := strings.TrimSpace(params.Database)
	if dbName == "" {
		dbName = strings.TrimSpace(cfg.DefaultDatabase)
	}
	tableName := strings.TrimSpace(params.Table)
	rawSQL := strings.TrimSpace(params.SQL)

	var (
		sqlConn        *sql.Conn
		taintsConn     bool
		rows           *sql.Rows
		targetTableSQL string
		fileBase       string
	)
	defer func() {
		if rows != nil {
			_ = rows.Close()
		}
		if sqlConn != nil {
			if taintsConn {
				discardConn(sqlConn)
			}
			_ = sqlConn.Close()
		}
	}()

	if rawSQL != "" {
		stmts, err := SplitSQLStatements(rawSQL)
		if err != nil {
			return err
		}
		if len(stmts) != 1 {
			return &BadInputError{Code: "invalid_export_sql", Message: "SQL 导出仅支持单条只读查询语句"}
		}
		cls := ClassifySQL(stmts[0])
		if !cls.IsReadOnly || !cls.ReturnsRows {
			return &BadInputError{Code: "invalid_export_sql", Message: "SQL 导出仅允许执行只读查询语句 (SELECT / SHOW / EXPLAIN)"}
		}
		if cls.TaintsSession {
			taintsConn = true
		}
		sqlConn, err = db.Conn(ctx)
		if err != nil {
			return err
		}
		if dbName != "" {
			if err := ValidateIdent(dbName); err != nil {
				return err
			}
			taintsConn = true
			if _, err := sqlConn.ExecContext(ctx, "USE "+QuoteIdent(dbName)); err != nil {
				return err
			}
		}
		rows, err = sqlConn.QueryContext(ctx, stmts[0])
		if err != nil {
			return err
		}
		if tableName != "" && ValidateIdent(tableName) == nil {
			targetTableSQL = QuoteIdent(tableName)
			fileBase = sanitizeExportFilenamePart(tableName)
		} else {
			targetTableSQL = QuoteIdent("exported_rows")
			fileBase = sanitizeExportFilenamePart(firstNonEmpty(dbName, "query"))
		}
	} else {
		if dbName == "" || tableName == "" {
			return &BadInputError{Code: "missing_target", Message: "导出需指定 database 与 table，或提供只读查询 sql"}
		}
		qualified, err := QualifyTable(dbName, tableName)
		if err != nil {
			return err
		}
		cleanedWhere, err := ValidateWhereClause(params.Where)
		if err != nil {
			return err
		}
		query := "SELECT * FROM " + qualified
		if cleanedWhere != "" {
			query += " WHERE (\n" + cleanedWhere + "\n)"
		}
		rows, err = db.QueryContext(ctx, query)
		if err != nil {
			return err
		}
		targetTableSQL = QuoteIdent(tableName)
		fileBase = sanitizeExportFilenamePart(dbName + "-" + tableName)
	}

	cols, err := rows.Columns()
	if err != nil {
		return err
	}
	colTypes, _ := rows.ColumnTypes()
	typeNames := make([]string, len(cols))
	for i := range cols {
		if i < len(colTypes) && colTypes[i] != nil {
			typeNames[i] = colTypes[i].DatabaseTypeName()
		}
	}

	filename := fmt.Sprintf("%s-%s.%s", fileBase, time.Now().Format("20060102-150405"), ext)
	dst := onStart(contentType, filename)
	bw := bufio.NewWriterSize(dst, 32<<10)
	flushAll := func() error {
		if err := bw.Flush(); err != nil {
			return err
		}
		if flushFn != nil {
			flushFn()
		}
		return nil
	}

	rawVals := make([]any, len(cols))
	dests := make([]any, len(cols))
	for i := range rawVals {
		dests[i] = &rawVals[i]
	}

	switch format {
	case ExportCSV:
		// Write UTF-8 BOM for spreadsheet compatibility on Windows.
		if _, err := bw.WriteString("\xEF\xBB\xBF"); err != nil {
			return err
		}
		cw := csv.NewWriter(bw)
		if err := cw.Write(cols); err != nil {
			return err
		}
		record := make([]string, len(cols))
		rowCount := 0
		for rows.Next() {
			for i := range rawVals {
				rawVals[i] = nil
			}
			if err := rows.Scan(dests...); err != nil {
				return err
			}
			for i, v := range rawVals {
				record[i] = formatCSVCell(v, typeNames[i])
			}
			if err := cw.Write(record); err != nil {
				return err
			}
			rowCount++
			if rowCount%exportFlushBatchRows == 0 {
				cw.Flush()
				if err := cw.Error(); err != nil {
					return err
				}
				if err := flushAll(); err != nil {
					return err
				}
			}
		}
		if err := rows.Err(); err != nil {
			return err
		}
		cw.Flush()
		if err := cw.Error(); err != nil {
			return err
		}
		return flushAll()

	case ExportJSON:
		if _, err := bw.WriteString("["); err != nil {
			return err
		}
		keyPrefixes := make([]string, len(cols))
		for i, col := range cols {
			kb, _ := json.Marshal(col)
			if i == 0 {
				keyPrefixes[i] = string(kb) + ":"
			} else {
				keyPrefixes[i] = "," + string(kb) + ":"
			}
		}
		rowCount := 0
		for rows.Next() {
			for i := range rawVals {
				rawVals[i] = nil
			}
			if err := rows.Scan(dests...); err != nil {
				return err
			}
			if rowCount == 0 {
				if _, err := bw.WriteString("\n  {"); err != nil {
					return err
				}
			} else {
				if _, err := bw.WriteString(",\n  {"); err != nil {
					return err
				}
			}
			for i, v := range rawVals {
				if _, err := bw.WriteString(keyPrefixes[i]); err != nil {
					return err
				}
				vb, err := json.Marshal(normalizeExportValue(v, typeNames[i]))
				if err != nil {
					return err
				}
				if _, err := bw.Write(vb); err != nil {
					return err
				}
			}
			if err := bw.WriteByte('}'); err != nil {
				return err
			}
			rowCount++
			if rowCount%exportFlushBatchRows == 0 {
				if err := flushAll(); err != nil {
					return err
				}
			}
		}
		if err := rows.Err(); err != nil {
			return err
		}
		if rowCount > 0 {
			if _, err := bw.WriteString("\n]\n"); err != nil {
				return err
			}
		} else {
			if _, err := bw.WriteString("]\n"); err != nil {
				return err
			}
		}
		return flushAll()

	case ExportSQL:
		header := fmt.Sprintf(
			"-- DevDeck SQL Export\n-- Generated at %s\nSET NAMES utf8mb4;\n\n",
			time.Now().UTC().Format(time.RFC3339),
		)
		if _, err := bw.WriteString(header); err != nil {
			return err
		}
		quotedCols := make([]string, len(cols))
		for i, c := range cols {
			quotedCols[i] = QuoteIdent(c)
		}
		insertPrefix := fmt.Sprintf("INSERT INTO %s (%s) VALUES\n", targetTableSQL, strings.Join(quotedCols, ", "))

		inBatch := 0
		rowCount := 0
		vals := make([]string, len(cols))
		for rows.Next() {
			for i := range rawVals {
				rawVals[i] = nil
			}
			if err := rows.Scan(dests...); err != nil {
				return err
			}
			for i, v := range rawVals {
				vals[i] = formatExportSQLLiteral(v, typeNames[i])
			}
			if inBatch == 0 {
				if _, err := bw.WriteString(insertPrefix); err != nil {
					return err
				}
				if _, err := fmt.Fprintf(bw, "  (%s)", strings.Join(vals, ", ")); err != nil {
					return err
				}
			} else {
				if _, err := fmt.Fprintf(bw, ",\n  (%s)", strings.Join(vals, ", ")); err != nil {
					return err
				}
			}
			inBatch++
			rowCount++
			if inBatch >= exportSQLInsertBatch {
				if _, err := bw.WriteString(";\n\n"); err != nil {
					return err
				}
				inBatch = 0
				if err := flushAll(); err != nil {
					return err
				}
			}
		}
		if err := rows.Err(); err != nil {
			return err
		}
		if inBatch > 0 {
			if _, err := bw.WriteString(";\n"); err != nil {
				return err
			}
		}
		return flushAll()
	}
	return nil
}
