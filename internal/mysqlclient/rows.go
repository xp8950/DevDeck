package mysqlclient

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	defaultPageSize       = 100
	maxPageSize           = 1000
	maxSafeJSInt          = (1 << 53) - 1
	maxHexPreview         = 256
	maxTextCellLen        = 256 << 10
	maxResultBytes  int64 = 32 << 20
)

// DBTableRowsQuery 描述单表数据分页、排序与 WHERE 过滤请求。
type DBTableRowsQuery struct {
	Page     int    `json:"page"`
	PageSize int    `json:"pageSize"`
	OrderBy  string `json:"orderBy"`
	OrderDir string `json:"orderDir"`
	Where    string `json:"where"`
}

// DBTableRowsResult 描述单表分页查询响应。
type DBTableRowsResult struct {
	Columns       []DBColumnInfo `json:"columns"`
	PrimaryKey    []string       `json:"primaryKey"`
	Rows          [][]any        `json:"rows"`
	Page          int            `json:"page"`
	PageSize      int            `json:"pageSize"`
	TotalEstimate int64          `json:"totalEstimate"`
	HasMore       bool           `json:"hasMore"`
	AppliedSQL    string         `json:"appliedSql"`
	DurationMs    int64          `json:"durationMs"`
}

// DBRowUpdateItem 描述按主键定位的单行增量字段更新。
type DBRowUpdateItem struct {
	PK      map[string]any `json:"pk"`
	Changes map[string]any `json:"changes"`
}

// DBMutateRowsInput 描述批量行新增、修改、删除及 dryRun 预览请求。
type DBMutateRowsInput struct {
	Inserts []map[string]any  `json:"inserts"`
	Updates []DBRowUpdateItem `json:"updates"`
	Deletes []map[string]any  `json:"deletes"`
	DryRun  bool              `json:"dryRun"`
}

// DBMutateRowsResult 描述批量行变更或 dryRun 预览结果。
type DBMutateRowsResult struct {
	PreviewSQL   []string `json:"previewSql"`
	AffectedRows int64    `json:"affectedRows"`
	DurationMs   int64    `json:"durationMs"`
}

// plannedMutation 表示单条参数化 SQL 及其可读预览语句。
type plannedMutation struct {
	SQL     string
	Args    []any
	Preview string
}

func isPrintableUTF8(b []byte) bool {
	if !utf8.Valid(b) {
		return false
	}
	for _, r := range string(b) {
		if r == '\t' || r == '\n' || r == '\r' {
			continue
		}
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

func isBitColumnType(dbType string) bool {
	return strings.EqualFold(strings.TrimSpace(dbType), "BIT")
}

func isStrictBinaryColumnType(dbType string) bool {
	switch strings.ToUpper(strings.TrimSpace(dbType)) {
	case "BINARY", "VARBINARY", "GEOMETRY":
		return true
	default:
		return false
	}
}

func formatHexBytes(b []byte) string {
	if len(b) <= maxHexPreview {
		return "0x" + hex.EncodeToString(b)
	}
	return fmt.Sprintf("0x%s… (%d bytes)", hex.EncodeToString(b[:maxHexPreview]), len(b))
}

// normalizeCellValue 将 database/sql 扫描出的底层值转换为安全的 JSON DBCellValue (string | number | boolean | null)。
func normalizeCellValue(raw any, dbType string) any {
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
		if len(v) > maxTextCellLen {
			return v[:maxTextCellLen] + fmt.Sprintf("… (%d bytes)", len(v))
		}
		return v
	case []byte:
		if isBitColumnType(dbType) {
			if len(v) == 1 && (v[0] == 0 || v[0] == 1) {
				return int64(v[0])
			}
			return formatHexBytes(v)
		}
		if isStrictBinaryColumnType(dbType) || !isPrintableUTF8(v) {
			if len(v) == 0 && !isStrictBinaryColumnType(dbType) {
				return ""
			}
			return formatHexBytes(v)
		}
		if len(v) > maxTextCellLen {
			return string(v[:maxTextCellLen]) + fmt.Sprintf("… (%d bytes)", len(v))
		}
		return string(v)
	default:
		return fmt.Sprint(v)
	}
}

func estimateCellBytes(v any) int64 {
	switch val := v.(type) {
	case nil:
		return 4
	case string:
		return int64(len(val))
	case []byte:
		return int64(len(val))
	default:
		return 8
	}
}

func scanResultRows(rows *sql.Rows, limit int) ([]string, []string, [][]any, bool, error) {
	cols, err := rows.Columns()
	if err != nil {
		return nil, nil, nil, false, err
	}
	colTypes, _ := rows.ColumnTypes()
	typeNames := make([]string, len(cols))
	for i := range cols {
		if i < len(colTypes) && colTypes[i] != nil {
			typeNames[i] = colTypes[i].DatabaseTypeName()
		}
	}

	out := make([][]any, 0)
	rawVals := make([]any, len(cols))
	dests := make([]any, len(cols))
	for i := range rawVals {
		dests[i] = &rawVals[i]
	}

	var totalBytes int64
	truncated := false
	for rows.Next() {
		if (limit > 0 && len(out) >= limit) || totalBytes >= maxResultBytes {
			truncated = true
			break
		}
		for i := range rawVals {
			rawVals[i] = nil
		}
		if err := rows.Scan(dests...); err != nil {
			return nil, nil, nil, false, err
		}
		row := make([]any, len(cols))
		var rowBytes int64
		for i, v := range rawVals {
			cell := normalizeCellValue(v, typeNames[i])
			row[i] = cell
			rowBytes += estimateCellBytes(cell)
		}
		if totalBytes+rowBytes > maxResultBytes {
			truncated = true
			break
		}
		totalBytes += rowBytes
		out = append(out, row)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, nil, false, err
	}
	return cols, typeNames, out, truncated, nil
}

// QueryTableRows 分页查询单表数据，校验排序列与 WHERE 过滤，处理 NULL / BLOB / 大整数并返回精确执行的 SQL。
func (pm *PoolManager) QueryTableRows(
	ctx context.Context,
	serverID, connID, dbName, tableName string,
	q DBTableRowsQuery,
) (DBTableRowsResult, error) {
	qualified, err := QualifyTable(dbName, tableName)
	if err != nil {
		return DBTableRowsResult{}, err
	}

	page := max(q.Page, 1)
	pageSize := q.PageSize
	if pageSize <= 0 {
		pageSize = defaultPageSize
	}
	pageSize = min(pageSize, maxPageSize)

	cleanedWhere, err := ValidateWhereClause(q.Where)
	if err != nil {
		return DBTableRowsResult{}, err
	}

	orderDir := strings.ToUpper(strings.TrimSpace(q.OrderDir))
	if orderDir == "" {
		orderDir = "ASC"
	}
	if orderDir != "ASC" && orderDir != "DESC" {
		return DBTableRowsResult{}, &BadInputError{Code: "invalid_order_dir", Message: "排序方向仅支持 ASC 或 DESC"}
	}

	db, releasePool, err := pm.acquirePool(ctx, serverID, connID)
	if err != nil {
		return DBTableRowsResult{}, err
	}
	defer releasePool()

	var totalEst int64
	err = db.QueryRowContext(ctx, `
		SELECT IFNULL(TABLE_ROWS, 0)
		FROM information_schema.TABLES
		WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
	`, dbName, tableName).Scan(&totalEst)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return DBTableRowsResult{}, &NotFoundError{Message: fmt.Sprintf("数据表 %s.%s 不存在", dbName, tableName)}
		}
		return DBTableRowsResult{}, err
	}

	columns, _, pk, err := queryTableColumnsAndPK(ctx, db, dbName, tableName)
	if err != nil {
		return DBTableRowsResult{}, err
	}

	resolvedOrderBy := ""
	if rawOrder := strings.TrimSpace(q.OrderBy); rawOrder != "" {
		for _, c := range columns {
			if strings.EqualFold(c.Name, rawOrder) {
				resolvedOrderBy = c.Name
				break
			}
		}
		if resolvedOrderBy == "" {
			return DBTableRowsResult{}, &BadInputError{
				Code:    "invalid_order_by",
				Message: fmt.Sprintf("排序字段 %q 不存在于表 %s 中", rawOrder, tableName),
			}
		}
	}

	var queryBuf strings.Builder
	var appliedBuf strings.Builder
	queryBuf.WriteString("SELECT * FROM ")
	queryBuf.WriteString(qualified)
	appliedBuf.WriteString("SELECT * FROM ")
	appliedBuf.WriteString(qualified)

	if cleanedWhere != "" {
		// 括号内首尾换行，防止末尾 `--` 行注释吞掉 `)` 或 `LIMIT`。
		queryBuf.WriteString(" WHERE (\n")
		queryBuf.WriteString(cleanedWhere)
		queryBuf.WriteString("\n)")

		appliedBuf.WriteString(" WHERE (")
		appliedBuf.WriteString(cleanedWhere)
		appliedBuf.WriteString(")")
	}
	if resolvedOrderBy != "" {
		orderClause := " ORDER BY " + QuoteIdent(resolvedOrderBy) + " " + orderDir
		queryBuf.WriteString(orderClause)
		appliedBuf.WriteString(orderClause)
	}

	offset := (page - 1) * pageSize
	queryBuf.WriteString(" LIMIT ? OFFSET ?")
	fmt.Fprintf(&appliedBuf, " LIMIT %d OFFSET %d", pageSize, offset)

	start := time.Now()
	rows, err := db.QueryContext(ctx, queryBuf.String(), pageSize+1, offset)
	if err != nil {
		return DBTableRowsResult{}, err
	}
	defer rows.Close()

	_, _, dataRows, hasMore, err := scanResultRows(rows, pageSize)
	if err != nil {
		return DBTableRowsResult{}, err
	}
	dur := max(time.Since(start).Milliseconds(), 0)

	knownCount := int64(offset + len(dataRows))
	if !hasMore {
		totalEst = knownCount
	} else if totalEst < knownCount+1 {
		totalEst = knownCount + 1
	}

	return DBTableRowsResult{
		Columns:       columns,
		PrimaryKey:    pk,
		Rows:          dataRows,
		Page:          page,
		PageSize:      pageSize,
		TotalEstimate: totalEst,
		HasMore:       hasMore,
		AppliedSQL:    appliedBuf.String(),
		DurationMs:    dur,
	}, nil
}

func resolveSortedColumns(keys map[string]any, colOrder map[string]int, canonical map[string]string) ([]string, error) {
	cols := make([]string, 0, len(keys))
	for rawKey := range keys {
		if err := ValidateIdent(rawKey); err != nil {
			return nil, err
		}
		if len(canonical) > 0 {
			actual, ok := canonical[strings.ToLower(rawKey)]
			if !ok {
				return nil, &BadInputError{
					Code:    "unknown_column",
					Message: fmt.Sprintf("字段 %q 不存在于目标数据表中", rawKey),
				}
			}
			cols = append(cols, actual)
		} else {
			cols = append(cols, rawKey)
		}
	}
	slices.SortFunc(cols, func(a, b string) int {
		oa, oka := colOrder[strings.ToLower(a)]
		ob, okb := colOrder[strings.ToLower(b)]
		if oka && okb && oa != ob {
			return cmp.Compare(oa, ob)
		}
		return cmp.Compare(a, b)
	})
	return slices.Compact(cols), nil
}

func lookupMapByCol(m map[string]any, col string) (any, bool) {
	if v, ok := m[col]; ok {
		return v, true
	}
	for k, v := range m {
		if strings.EqualFold(k, col) {
			return v, true
		}
	}
	return nil, false
}

func isBinaryOrBlobColumn(c DBColumnInfo) bool {
	dt := strings.ToLower(strings.TrimSpace(c.DataType))
	if dt == "" {
		ct := strings.ToLower(strings.TrimSpace(c.ColumnType))
		if idx := strings.IndexAny(ct, "( \t"); idx > 0 {
			dt = ct[:idx]
		} else {
			dt = ct
		}
	}
	switch dt {
	case "binary", "varbinary", "tinyblob", "blob", "mediumblob", "longblob":
		return true
	default:
		return false
	}
}

func normalizeMutationValue(col string, val any, isBinCol bool) (any, string, error) {
	if !isBinCol || val == nil {
		return val, FormatSQLLiteral(val), nil
	}
	if s, ok := val.(string); ok && (strings.HasPrefix(s, "0x") || strings.HasPrefix(s, "0X")) {
		raw, err := hex.DecodeString(s[2:])
		if err != nil {
			return nil, "", &BadInputError{
				Code:    "invalid_hex",
				Message: fmt.Sprintf("二进制字段 %q 的十六进制值格式无效", col),
			}
		}
		if len(raw) == 0 {
			return raw, "''", nil
		}
		return raw, "0x" + hex.EncodeToString(raw), nil
	}
	return val, FormatSQLLiteral(val), nil
}

func validateFullPKPresent(pkMap map[string]any, requiredPK []string) error {
	for _, pkCol := range requiredPK {
		val, exists := lookupMapByCol(pkMap, pkCol)
		if !exists || val == nil {
			return &BadInputError{
				Code:    "missing_pk",
				Message: fmt.Sprintf("行定位条件缺少完整主键字段 %q", pkCol),
			}
		}
	}
	return nil
}

// buildMutationPlanWithPK 根据目标表的列结构与主键列清单，校验完整主键、二进制 0x 十六进制绑定与无主键表 LIMIT 1 保护。
func buildMutationPlanWithPK(
	dbName, tableName string,
	tableCols []DBColumnInfo,
	pkColumns []string,
	in DBMutateRowsInput,
) ([]plannedMutation, error) {
	qualified, err := QualifyTable(dbName, tableName)
	if err != nil {
		return nil, err
	}

	colOrder := make(map[string]int, len(tableCols))
	canonical := make(map[string]string, len(tableCols))
	binaryCol := make(map[string]bool, len(tableCols))
	for idx, c := range tableCols {
		lower := strings.ToLower(c.Name)
		colOrder[lower] = idx
		canonical[lower] = c.Name
		binaryCol[lower] = isBinaryOrBlobColumn(c)
	}

	limitSuffix := ""
	if len(pkColumns) == 0 {
		limitSuffix = " LIMIT 1"
	}

	var plan []plannedMutation

	for _, row := range in.Inserts {
		cols, err := resolveSortedColumns(row, colOrder, canonical)
		if err != nil {
			return nil, err
		}
		if len(cols) == 0 {
			q := "INSERT INTO " + qualified + " () VALUES ()"
			plan = append(plan, plannedMutation{SQL: q, Preview: q + ";"})
			continue
		}
		quotedCols := make([]string, len(cols))
		placeholders := make([]string, len(cols))
		previewVals := make([]string, len(cols))
		args := make([]any, len(cols))
		for i, c := range cols {
			rawVal, _ := lookupMapByCol(row, c)
			boundVal, lit, nErr := normalizeMutationValue(c, rawVal, binaryCol[strings.ToLower(c)])
			if nErr != nil {
				return nil, nErr
			}
			quotedCols[i] = QuoteIdent(c)
			placeholders[i] = "?"
			args[i] = boundVal
			previewVals[i] = lit
		}
		colList := strings.Join(quotedCols, ", ")
		plan = append(plan, plannedMutation{
			SQL:     fmt.Sprintf("INSERT INTO %s (%s) VALUES (%s)", qualified, colList, strings.Join(placeholders, ", ")),
			Args:    args,
			Preview: fmt.Sprintf("INSERT INTO %s (%s) VALUES (%s);", qualified, colList, strings.Join(previewVals, ", ")),
		})
	}

	for _, item := range in.Updates {
		if len(item.PK) == 0 {
			return nil, &BadInputError{Code: "missing_pk", Message: "更新数据行缺少主键定位条件"}
		}
		if len(item.Changes) == 0 {
			return nil, &BadInputError{Code: "empty_changes", Message: "更新数据行未包含任何修改字段"}
		}
		if len(pkColumns) > 0 {
			if err := validateFullPKPresent(item.PK, pkColumns); err != nil {
				return nil, err
			}
		}
		setCols, err := resolveSortedColumns(item.Changes, colOrder, canonical)
		if err != nil {
			return nil, err
		}
		pkCols, err := resolveSortedColumns(item.PK, colOrder, canonical)
		if err != nil {
			return nil, err
		}

		setParts := make([]string, len(setCols))
		setPreview := make([]string, len(setCols))
		args := make([]any, 0, len(setCols)+len(pkCols))
		for i, c := range setCols {
			rawVal, _ := lookupMapByCol(item.Changes, c)
			boundVal, lit, nErr := normalizeMutationValue(c, rawVal, binaryCol[strings.ToLower(c)])
			if nErr != nil {
				return nil, nErr
			}
			setParts[i] = QuoteIdent(c) + " = ?"
			setPreview[i] = QuoteIdent(c) + " = " + lit
			args = append(args, boundVal)
		}

		whereParts := make([]string, len(pkCols))
		wherePreview := make([]string, len(pkCols))
		for i, c := range pkCols {
			rawVal, _ := lookupMapByCol(item.PK, c)
			if rawVal == nil {
				whereParts[i] = QuoteIdent(c) + " IS NULL"
				wherePreview[i] = QuoteIdent(c) + " IS NULL"
			} else {
				boundVal, lit, nErr := normalizeMutationValue(c, rawVal, binaryCol[strings.ToLower(c)])
				if nErr != nil {
					return nil, nErr
				}
				whereParts[i] = QuoteIdent(c) + " = ?"
				wherePreview[i] = QuoteIdent(c) + " = " + lit
				args = append(args, boundVal)
			}
		}

		plan = append(plan, plannedMutation{
			SQL:     fmt.Sprintf("UPDATE %s SET %s WHERE %s%s", qualified, strings.Join(setParts, ", "), strings.Join(whereParts, " AND "), limitSuffix),
			Args:    args,
			Preview: fmt.Sprintf("UPDATE %s SET %s WHERE %s%s;", qualified, strings.Join(setPreview, ", "), strings.Join(wherePreview, " AND "), limitSuffix),
		})
	}

	for _, pkMap := range in.Deletes {
		if len(pkMap) == 0 {
			return nil, &BadInputError{Code: "missing_pk", Message: "删除数据行缺少主键定位条件"}
		}
		if len(pkColumns) > 0 {
			if err := validateFullPKPresent(pkMap, pkColumns); err != nil {
				return nil, err
			}
		}
		pkCols, err := resolveSortedColumns(pkMap, colOrder, canonical)
		if err != nil {
			return nil, err
		}
		whereParts := make([]string, len(pkCols))
		wherePreview := make([]string, len(pkCols))
		args := make([]any, 0, len(pkCols))
		for i, c := range pkCols {
			rawVal, _ := lookupMapByCol(pkMap, c)
			if rawVal == nil {
				whereParts[i] = QuoteIdent(c) + " IS NULL"
				wherePreview[i] = QuoteIdent(c) + " IS NULL"
			} else {
				boundVal, lit, nErr := normalizeMutationValue(c, rawVal, binaryCol[strings.ToLower(c)])
				if nErr != nil {
					return nil, nErr
				}
				whereParts[i] = QuoteIdent(c) + " = ?"
				wherePreview[i] = QuoteIdent(c) + " = " + lit
				args = append(args, boundVal)
			}
		}
		plan = append(plan, plannedMutation{
			SQL:     fmt.Sprintf("DELETE FROM %s WHERE %s%s", qualified, strings.Join(whereParts, " AND "), limitSuffix),
			Args:    args,
			Preview: fmt.Sprintf("DELETE FROM %s WHERE %s%s;", qualified, strings.Join(wherePreview, " AND "), limitSuffix),
		})
	}

	return plan, nil
}

// MutateTableRows 在单个事务内执行参数化行级增删改（或当 dryRun 为 true 时仅生成可读预览 SQL）。
func (pm *PoolManager) MutateTableRows(
	ctx context.Context,
	serverID, connID, dbName, tableName string,
	in DBMutateRowsInput,
) (DBMutateRowsResult, error) {
	if _, err := QualifyTable(dbName, tableName); err != nil {
		return DBMutateRowsResult{}, err
	}

	cfg, db, releasePool, err := pm.acquireConnAndPool(ctx, serverID, connID)
	if err != nil {
		return DBMutateRowsResult{}, err
	}
	defer releasePool()
	if !in.DryRun && cfg.ReadOnly {
		return DBMutateRowsResult{}, &ReadOnlyError{
			Message: "当前数据库连接已开启只读保护锁，请先解锁后再提交变更",
		}
	}

	totalOps := len(in.Inserts) + len(in.Updates) + len(in.Deletes)
	if totalOps == 0 {
		if in.DryRun {
			return DBMutateRowsResult{PreviewSQL: []string{}, AffectedRows: 0, DurationMs: 0}, nil
		}
		return DBMutateRowsResult{}, &BadInputError{Message: "未包含任何待提交的数据变更"}
	}
	if totalOps > 2000 {
		return DBMutateRowsResult{}, &BadInputError{Message: "单次提交变更行数过多（上限 2000 行）"}
	}

	columns, _, pkColumns, err := queryTableColumnsAndPK(ctx, db, dbName, tableName)
	if err != nil {
		return DBMutateRowsResult{}, err
	}
	if len(columns) == 0 {
		return DBMutateRowsResult{}, &NotFoundError{Message: fmt.Sprintf("数据表 %s.%s 不存在", dbName, tableName)}
	}

	plan, err := buildMutationPlanWithPK(dbName, tableName, columns, pkColumns, in)
	if err != nil {
		return DBMutateRowsResult{}, err
	}
	preview := make([]string, len(plan))
	for i, p := range plan {
		preview[i] = p.Preview
	}
	if in.DryRun {
		return DBMutateRowsResult{
			PreviewSQL:   preview,
			AffectedRows: 0,
			DurationMs:   0,
		}, nil
	}

	start := time.Now()
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return DBMutateRowsResult{}, err
	}
	var affected int64
	for _, stmt := range plan {
		res, err := tx.ExecContext(ctx, stmt.SQL, stmt.Args...)
		if err != nil {
			_ = tx.Rollback()
			return DBMutateRowsResult{}, err
		}
		if n, rErr := res.RowsAffected(); rErr == nil {
			affected += n
		}
	}
	if err := tx.Commit(); err != nil {
		return DBMutateRowsResult{}, err
	}
	return DBMutateRowsResult{
		PreviewSQL:   preview,
		AffectedRows: affected,
		DurationMs:   max(time.Since(start).Milliseconds(), 0),
	}, nil
}
