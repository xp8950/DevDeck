package mysqlclient

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"strings"
)

// DBDatabaseSummary 描述实例上的单个数据库摘要。
type DBDatabaseSummary struct {
	Name      string `json:"name"`
	Charset   string `json:"charset"`
	Collation string `json:"collation"`
	System    bool   `json:"system"`
}

// DBTableSummary 描述数据库下的单张表或视图摘要。
type DBTableSummary struct {
	Name         string `json:"name"`
	Type         string `json:"type"`
	Engine       string `json:"engine"`
	RowsEstimate int64  `json:"rowsEstimate"`
	DataLength   int64  `json:"dataLength"`
	IndexLength  int64  `json:"indexLength"`
	Collation    string `json:"collation"`
	Comment      string `json:"comment"`
}

// DBColumnInfo 描述表字段结构元信息。
type DBColumnInfo struct {
	Name         string  `json:"name"`
	ColumnType   string  `json:"columnType"`
	DataType     string  `json:"dataType"`
	Nullable     bool    `json:"nullable"`
	Key          string  `json:"key"`
	DefaultValue *string `json:"defaultValue"`
	Extra        string  `json:"extra"`
	Comment      string  `json:"comment"`
}

// DBIndexInfo 描述表索引元信息。
type DBIndexInfo struct {
	Name      string   `json:"name"`
	Unique    bool     `json:"unique"`
	Columns   []string `json:"columns"`
	IndexType string   `json:"indexType"`
	Comment   string   `json:"comment"`
}

// DBTableDetail 包含单张表或视图的完整列、索引、主键与建表 DDL。
type DBTableDetail struct {
	Database   string         `json:"database"`
	Table      string         `json:"table"`
	Type       string         `json:"type"`
	Columns    []DBColumnInfo `json:"columns"`
	Indexes    []DBIndexInfo  `json:"indexes"`
	PrimaryKey []string       `json:"primaryKey"`
	DDL        string         `json:"ddl"`
}

func isSystemDatabase(name string) bool {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "information_schema", "mysql", "performance_schema", "sys":
		return true
	default:
		return false
	}
}

func normalizeTableType(raw string) string {
	if strings.Contains(strings.ToUpper(raw), "VIEW") {
		return "VIEW"
	}
	return "BASE TABLE"
}

// ListDatabases 返回实例上的数据库列表（业务库优先，按名称字母序排列）。
func (pm *PoolManager) ListDatabases(ctx context.Context, serverID, connID string) ([]DBDatabaseSummary, error) {
	db, releasePool, err := pm.acquirePool(ctx, serverID, connID)
	if err != nil {
		return nil, err
	}
	defer releasePool()
	rows, err := db.QueryContext(ctx, `
		SELECT
			SCHEMA_NAME,
			IFNULL(DEFAULT_CHARACTER_SET_NAME, ''),
			IFNULL(DEFAULT_COLLATION_NAME, '')
		FROM information_schema.SCHEMATA
		ORDER BY SCHEMA_NAME ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]DBDatabaseSummary, 0)
	for rows.Next() {
		var name, charset, collation string
		if err := rows.Scan(&name, &charset, &collation); err != nil {
			return nil, err
		}
		out = append(out, DBDatabaseSummary{
			Name:      name,
			Charset:   charset,
			Collation: collation,
			System:    isSystemDatabase(name),
		})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	slices.SortStableFunc(out, func(a, b DBDatabaseSummary) int {
		if a.System != b.System {
			if !a.System {
				return -1
			}
			return 1
		}
		return cmp.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
	})
	return out, nil
}

// ListTables 返回指定数据库下的所有表与视图摘要。
func (pm *PoolManager) ListTables(ctx context.Context, serverID, connID, dbName string) ([]DBTableSummary, error) {
	if err := ValidateIdent(dbName); err != nil {
		return nil, err
	}
	db, releasePool, err := pm.acquirePool(ctx, serverID, connID)
	if err != nil {
		return nil, err
	}
	defer releasePool()
	rows, err := db.QueryContext(ctx, `
		SELECT
			TABLE_NAME,
			IFNULL(TABLE_TYPE, 'BASE TABLE'),
			IFNULL(ENGINE, ''),
			IFNULL(TABLE_ROWS, 0),
			IFNULL(DATA_LENGTH, 0),
			IFNULL(INDEX_LENGTH, 0),
			IFNULL(TABLE_COLLATION, ''),
			IFNULL(TABLE_COMMENT, '')
		FROM information_schema.TABLES
		WHERE TABLE_SCHEMA = ?
		ORDER BY TABLE_NAME ASC
	`, dbName)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]DBTableSummary, 0)
	for rows.Next() {
		var item DBTableSummary
		var rawType string
		if err := rows.Scan(
			&item.Name,
			&rawType,
			&item.Engine,
			&item.RowsEstimate,
			&item.DataLength,
			&item.IndexLength,
			&item.Collation,
			&item.Comment,
		); err != nil {
			return nil, err
		}
		item.Type = normalizeTableType(rawType)
		out = append(out, item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

func queryTableColumnsAndPK(ctx context.Context, db *sql.DB, dbName, tableName string) ([]DBColumnInfo, []DBIndexInfo, []string, error) {
	colRows, err := db.QueryContext(ctx, `
		SELECT
			COLUMN_NAME,
			COLUMN_TYPE,
			DATA_TYPE,
			IS_NULLABLE,
			IFNULL(COLUMN_KEY, ''),
			COLUMN_DEFAULT,
			IFNULL(EXTRA, ''),
			IFNULL(COLUMN_COMMENT, '')
		FROM information_schema.COLUMNS
		WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
		ORDER BY ORDINAL_POSITION ASC
	`, dbName, tableName)
	if err != nil {
		return nil, nil, nil, err
	}
	defer colRows.Close()

	columns := make([]DBColumnInfo, 0)
	var fallbackPK []string
	for colRows.Next() {
		var (
			c          DBColumnInfo
			isNullable string
			defVal     sql.NullString
		)
		if err := colRows.Scan(
			&c.Name,
			&c.ColumnType,
			&c.DataType,
			&isNullable,
			&c.Key,
			&defVal,
			&c.Extra,
			&c.Comment,
		); err != nil {
			return nil, nil, nil, err
		}
		c.Nullable = strings.EqualFold(isNullable, "YES")
		if defVal.Valid {
			v := defVal.String
			c.DefaultValue = &v
		}
		if strings.EqualFold(c.Key, "PRI") {
			fallbackPK = append(fallbackPK, c.Name)
		}
		columns = append(columns, c)
	}
	if err := colRows.Err(); err != nil {
		return nil, nil, nil, err
	}

	idxRows, err := db.QueryContext(ctx, `
		SELECT
			INDEX_NAME,
			NON_UNIQUE,
			IFNULL(COLUMN_NAME, ''),
			IFNULL(INDEX_TYPE, ''),
			IFNULL(INDEX_COMMENT, '')
		FROM information_schema.STATISTICS
		WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
		ORDER BY INDEX_NAME ASC, SEQ_IN_INDEX ASC
	`, dbName, tableName)
	if err != nil {
		return columns, []DBIndexInfo{}, nonNilStrings(fallbackPK), nil
	}
	defer idxRows.Close()

	indexMap := make(map[string]*DBIndexInfo)
	var indexOrder []string
	var pk []string
	for idxRows.Next() {
		var (
			idxName, colName, idxType, idxComment string
			nonUnique                             int
		)
		if err := idxRows.Scan(&idxName, &nonUnique, &colName, &idxType, &idxComment); err != nil {
			return nil, nil, nil, err
		}
		if colName == "" {
			colName = "(expr)"
		}
		entry, exists := indexMap[idxName]
		if !exists {
			entry = &DBIndexInfo{
				Name:      idxName,
				Unique:    nonUnique == 0,
				Columns:   []string{},
				IndexType: idxType,
				Comment:   idxComment,
			}
			indexMap[idxName] = entry
			indexOrder = append(indexOrder, idxName)
		}
		entry.Columns = append(entry.Columns, colName)
		if idxName == "PRIMARY" && colName != "(expr)" {
			pk = append(pk, colName)
		}
	}
	if err := idxRows.Err(); err != nil {
		return nil, nil, nil, err
	}

	indexes := make([]DBIndexInfo, 0, len(indexOrder))
	if pri, ok := indexMap["PRIMARY"]; ok {
		indexes = append(indexes, *pri)
	}
	for _, name := range indexOrder {
		if name == "PRIMARY" {
			continue
		}
		indexes = append(indexes, *indexMap[name])
	}
	if len(pk) == 0 {
		pk = fallbackPK
	}
	return columns, indexes, nonNilStrings(pk), nil
}

func nonNilStrings(in []string) []string {
	if in == nil {
		return []string{}
	}
	return in
}

func queryShowCreateDDL(ctx context.Context, db *sql.DB, qualified string) (string, error) {
	rows, err := db.QueryContext(ctx, "SHOW CREATE TABLE "+qualified)
	if err != nil {
		return "", err
	}
	defer rows.Close()

	cols, err := rows.Columns()
	if err != nil {
		return "", err
	}
	if len(cols) < 2 || !rows.Next() {
		return "", rows.Err()
	}
	raw := make([]sql.RawBytes, len(cols))
	dests := make([]any, len(cols))
	for i := range raw {
		dests[i] = &raw[i]
	}
	if err := rows.Scan(dests...); err != nil {
		return "", err
	}
	return string(raw[1]), nil
}

// InspectTable 查询单张表或视图的完整列定义、索引、主键及 SHOW CREATE TABLE DDL。
func (pm *PoolManager) InspectTable(ctx context.Context, serverID, connID, dbName, tableName string) (DBTableDetail, error) {
	qualified, err := QualifyTable(dbName, tableName)
	if err != nil {
		return DBTableDetail{}, err
	}
	db, releasePool, err := pm.acquirePool(ctx, serverID, connID)
	if err != nil {
		return DBTableDetail{}, err
	}
	defer releasePool()

	var rawType string
	err = db.QueryRowContext(ctx, `
		SELECT IFNULL(TABLE_TYPE, 'BASE TABLE')
		FROM information_schema.TABLES
		WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
	`, dbName, tableName).Scan(&rawType)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return DBTableDetail{}, &NotFoundError{Message: fmt.Sprintf("数据表 %s.%s 不存在", dbName, tableName)}
		}
		return DBTableDetail{}, err
	}

	columns, indexes, pk, err := queryTableColumnsAndPK(ctx, db, dbName, tableName)
	if err != nil {
		return DBTableDetail{}, err
	}
	ddl, ddlErr := queryShowCreateDDL(ctx, db, qualified)
	if ddlErr != nil {
		// 受限只读账号可能缺少视图的 SHOW VIEW 权限，降级为空 DDL 但仍返回列与索引。
		ddl = ""
	}

	return DBTableDetail{
		Database:   dbName,
		Table:      tableName,
		Type:       normalizeTableType(rawType),
		Columns:    columns,
		Indexes:    indexes,
		PrimaryKey: pk,
		DDL:        ddl,
	}, nil
}

// BuildCompactSchemaSummary 为 AI SQL 助手生成当前数据库表与列的紧凑摘要（绝不包含表内业务行数据）。
func (pm *PoolManager) BuildCompactSchemaSummary(ctx context.Context, serverID, connID, dbName string) string {
	dbName = strings.TrimSpace(dbName)
	if dbName == "" || ValidateIdent(dbName) != nil {
		return ""
	}
	db, releasePool, err := pm.acquirePool(ctx, serverID, connID)
	if err != nil {
		return ""
	}
	defer releasePool()
	rows, err := db.QueryContext(ctx, `
		SELECT
			TABLE_NAME,
			COLUMN_NAME,
			COLUMN_TYPE,
			IFNULL(COLUMN_KEY, '')
		FROM information_schema.COLUMNS
		WHERE TABLE_SCHEMA = ?
		ORDER BY TABLE_NAME ASC, ORDINAL_POSITION ASC
		LIMIT 1200
	`, dbName)
	if err != nil {
		return ""
	}
	defer rows.Close()

	var (
		sb         strings.Builder
		curTable   string
		tableCount int
		colInTable int
	)
	for rows.Next() {
		var tbl, col, colType, key string
		if err := rows.Scan(&tbl, &col, &colType, &key); err != nil {
			break
		}
		if tbl != curTable {
			if curTable != "" {
				sb.WriteString(")\n")
			}
			tableCount++
			if tableCount > 80 {
				sb.WriteString("-- ... (更多表已省略)\n")
				curTable = ""
				break
			}
			curTable = tbl
			colInTable = 0
			sb.WriteString("- ")
			sb.WriteString(tbl)
			sb.WriteString(" (")
		}
		colInTable++
		if colInTable > 40 {
			if colInTable == 41 {
				sb.WriteString(", ...")
			}
			continue
		}
		if colInTable > 1 {
			sb.WriteString(", ")
		}
		sb.WriteString(col)
		sb.WriteByte(' ')
		sb.WriteString(colType)
		if key == "PRI" {
			sb.WriteString(" PK")
		} else if key == "UNI" {
			sb.WriteString(" UNI")
		} else if key == "MUL" {
			sb.WriteString(" IDX")
		}
	}
	if curTable != "" {
		sb.WriteString(")\n")
	}
	return strings.TrimSpace(sb.String())
}
