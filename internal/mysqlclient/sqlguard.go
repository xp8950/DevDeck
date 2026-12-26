package mysqlclient

import (
	"fmt"
	"math"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const maxIdentRunes = 64

// SQLClassification 描述单条 SQL 语句的安全与执行分类结果。
type SQLClassification struct {
	Verb          string
	IsReadOnly    bool
	ReturnsRows   bool
	IsDangerous   bool
	DangerReason  string
	TaintsSession bool
}

type sqlTokenKind int

const (
	tokWord sqlTokenKind = iota
	tokIdent
	tokPunct
	tokString
)

type sqlToken struct {
	kind  sqlTokenKind
	upper string
	depth int
}

// ValidateIdent 校验 MySQL 库名、表名或字段名标识符。
func ValidateIdent(ident string) error {
	if ident == "" {
		return &BadInputError{Code: "invalid_ident", Message: "数据库标识符不能为空"}
	}
	if utf8.RuneCountInString(ident) > maxIdentRunes {
		return &BadInputError{Code: "invalid_ident", Message: fmt.Sprintf("标识符 %q 超过 64 字符上限", ident)}
	}
	if strings.ContainsAny(ident, "\x00\r\n") {
		return &BadInputError{Code: "invalid_ident", Message: "标识符包含非法控制字符"}
	}
	return nil
}

// QuoteIdent 使用反引号安全转义 MySQL 标识符。
func QuoteIdent(ident string) string {
	return "`" + strings.ReplaceAll(ident, "`", "``") + "`"
}

// QualifyTable 校验并返回形如 `db`.`table` 的完整限定表名。
func QualifyTable(dbName, tableName string) (string, error) {
	if err := ValidateIdent(dbName); err != nil {
		return "", err
	}
	if err := ValidateIdent(tableName); err != nil {
		return "", err
	}
	return QuoteIdent(dbName) + "." + QuoteIdent(tableName), nil
}

func isLineCommentDash(s string, i int) bool {
	if i+1 >= len(s) || s[i] != '-' || s[i+1] != '-' {
		return false
	}
	if i+2 == len(s) {
		return true
	}
	c := s[i+2]
	return c == ' ' || c == '\t' || c == '\r' || c == '\n' || c < 0x20
}

func isConditionalCommentStart(s string, i int) (int, bool) {
	// Matches MySQL /*! ... */ or /*!50700 ... */ and MariaDB /*M! ... */ or /*M!100100 ... */
	if i+2 >= len(s) || s[i] != '/' || s[i+1] != '*' {
		return 0, false
	}
	pos := i + 2
	if pos < len(s) && (s[pos] == 'm' || s[pos] == 'M') {
		if pos+1 < len(s) && s[pos+1] == '!' {
			pos += 2
		} else {
			return 0, false
		}
	} else if s[pos] == '!' {
		pos++
	} else {
		return 0, false
	}
	// Optional 5-6 version digits right after '!'
	digits := 0
	for pos+digits < len(s) && s[pos+digits] >= '0' && s[pos+digits] <= '9' && digits < 6 {
		digits++
	}
	if digits >= 5 {
		pos += digits
	}
	return pos, true
}

// SplitSQLStatements 按顶层分号拆分多条 SQL 语句（感知单引号、双引号、反引号、转义、注释以及 /*! ... */ 条件执行注释），
// 并在存在未闭合的引号或块注释时返回校验错误。
func SplitSQLStatements(raw string) ([]string, error) {
	if strings.ContainsRune(raw, 0) {
		return nil, &BadInputError{Code: "invalid_sql", Message: "SQL 语句包含非法空字节"}
	}
	var (
		stmts         []string
		buf           strings.Builder
		hasContent    = false
		inCondComment = false
		condHeader    string
		i             = 0
		n             = len(raw)
	)
	flushPiece := func(reopenCond bool) {
		piece := strings.TrimSpace(buf.String())
		buf.Reset()
		if hasContent && piece != "" {
			if reopenCond {
				piece += " */"
			}
			stmts = append(stmts, piece)
		}
		hasContent = false
	}

	for i < n {
		c := raw[i]
		if inCondComment && c == '*' && i+1 < n && raw[i+1] == '/' {
			if hasContent {
				buf.WriteString("*/")
			} else {
				buf.Reset()
			}
			inCondComment = false
			condHeader = ""
			i += 2
			continue
		}

		switch {
		case c == '\'' || c == '"':
			if inCondComment && !hasContent && buf.Len() == 0 {
				buf.WriteString(condHeader)
				buf.WriteByte(' ')
			}
			hasContent = true
			quote := c
			start := i
			i++
			closed := false
			for i < n {
				if raw[i] == '\\' {
					i += 2
					continue
				}
				if raw[i] == quote {
					if i+1 < n && raw[i+1] == quote {
						i += 2
						continue
					}
					i++
					closed = true
					break
				}
				i++
			}
			if !closed {
				return nil, &BadInputError{Code: "invalid_sql", Message: "SQL 中存在未闭合的字符串引号"}
			}
			buf.WriteString(raw[start:i])

		case c == '`':
			if inCondComment && !hasContent && buf.Len() == 0 {
				buf.WriteString(condHeader)
				buf.WriteByte(' ')
			}
			hasContent = true
			start := i
			i++
			closed := false
			for i < n {
				if raw[i] == '`' {
					if i+1 < n && raw[i+1] == '`' {
						i += 2
						continue
					}
					i++
					closed = true
					break
				}
				i++
			}
			if !closed {
				return nil, &BadInputError{Code: "invalid_sql", Message: "SQL 中存在未闭合的反引号标识符"}
			}
			buf.WriteString(raw[start:i])

		case c == '#':
			start := i
			i++
			for i < n && raw[i] != '\n' {
				i++
			}
			if hasContent {
				buf.WriteString(raw[start:i])
			}

		case isLineCommentDash(raw, i):
			start := i
			i += 2
			for i < n && raw[i] != '\n' {
				i++
			}
			if hasContent {
				buf.WriteString(raw[start:i])
			}

		case !inCondComment && c == '/' && i+1 < n && raw[i+1] == '*':
			if bodyStart, isCond := isConditionalCommentStart(raw, i); isCond {
				inCondComment = true
				condHeader = raw[i:bodyStart]
				buf.WriteString(condHeader)
				i = bodyStart
				continue
			}
			endIdx := strings.Index(raw[i+2:], "*/")
			if endIdx < 0 {
				return nil, &BadInputError{Code: "invalid_sql", Message: "SQL 中存在未闭合的块注释 /* ... */"}
			}
			end := i + 2 + endIdx + 2
			if hasContent {
				buf.WriteString(raw[i:end])
			}
			i = end

		case c == ';':
			flushPiece(inCondComment)
			i++

		default:
			if !unicode.IsSpace(rune(c)) {
				if inCondComment && !hasContent && buf.Len() == 0 {
					buf.WriteString(condHeader)
					buf.WriteByte(' ')
				}
				hasContent = true
				buf.WriteByte(c)
			} else if hasContent || (inCondComment && buf.Len() > 0) {
				buf.WriteByte(c)
			}
			i++
		}
	}

	if inCondComment {
		return nil, &BadInputError{Code: "invalid_sql", Message: "SQL 中存在未闭合的条件块注释 /*! ... */"}
	}
	flushPiece(false)
	return stmts, nil
}

func isWordByte(c byte) bool {
	return (c >= 'a' && c <= 'z') ||
		(c >= 'A' && c <= 'Z') ||
		(c >= '0' && c <= '9') ||
		c == '_' || c == '$' || c == '@' || c == '.' || c >= 0x80
}

func scanSQLTokens(stmt string) []sqlToken {
	var tokens []sqlToken
	depth := 0
	inCondComment := false
	i := 0
	n := len(stmt)

	for i < n {
		c := stmt[i]
		if inCondComment && c == '*' && i+1 < n && stmt[i+1] == '/' {
			inCondComment = false
			i += 2
			continue
		}
		switch {
		case c == ' ' || c == '\t' || c == '\r' || c == '\n':
			i++

		case c == '\'' || c == '"':
			quote := c
			i++
			for i < n {
				if stmt[i] == '\\' {
					i += 2
					continue
				}
				if stmt[i] == quote {
					if i+1 < n && stmt[i+1] == quote {
						i += 2
						continue
					}
					i++
					break
				}
				i++
			}
			tokens = append(tokens, sqlToken{kind: tokString, depth: depth})

		case c == '`':
			start := i + 1
			i++
			for i < n {
				if stmt[i] == '`' {
					if i+1 < n && stmt[i+1] == '`' {
						i += 2
						continue
					}
					break
				}
				i++
			}
			ident := strings.ReplaceAll(stmt[start:min(i, n)], "``", "`")
			if i < n {
				i++
			}
			tokens = append(tokens, sqlToken{kind: tokIdent, upper: strings.ToUpper(ident), depth: depth})

		case c == '#':
			i++
			for i < n && stmt[i] != '\n' {
				i++
			}

		case isLineCommentDash(stmt, i):
			i += 2
			for i < n && stmt[i] != '\n' {
				i++
			}

		case c == '/' && i+1 < n && stmt[i+1] == '*':
			if bodyStart, isCond := isConditionalCommentStart(stmt, i); isCond {
				inCondComment = true
				i = bodyStart
				continue
			}
			endIdx := strings.Index(stmt[i+2:], "*/")
			if endIdx < 0 {
				i = n
			} else {
				i += 2 + endIdx + 2
			}

		case c == '(':
			tokens = append(tokens, sqlToken{kind: tokPunct, upper: "(", depth: depth})
			depth++
			i++

		case c == ')':
			if depth > 0 {
				depth--
			}
			tokens = append(tokens, sqlToken{kind: tokPunct, upper: ")", depth: depth})
			i++

		case isWordByte(c):
			start := i
			i++
			for i < n && isWordByte(stmt[i]) {
				i++
			}
			tokens = append(tokens, sqlToken{
				kind:  tokWord,
				upper: strings.ToUpper(stmt[start:i]),
				depth: depth,
			})

		default:
			tokens = append(tokens, sqlToken{
				kind:  tokPunct,
				upper: string(c),
				depth: depth,
			})
			i++
		}
	}
	return tokens
}

// resolveEffectiveVerb 跳过前导括号及 WITH [RECURSIVE] cte AS (...) 公共表表达式，定位真实顶层语句动词。
func resolveEffectiveVerb(tokens []sqlToken) (string, int) {
	if len(tokens) == 0 {
		return "", -1
	}
	idx := 0
	for idx < len(tokens) && tokens[idx].kind == tokPunct && tokens[idx].upper == "(" {
		idx++
	}
	if idx >= len(tokens) || tokens[idx].kind != tokWord {
		return "", -1
	}
	first := tokens[idx].upper
	if first != "WITH" {
		return first, idx
	}

	baseDepth := tokens[idx].depth
	seenParenBody := false
	for j := idx + 1; j < len(tokens); j++ {
		tk := tokens[j]
		if tk.depth > baseDepth {
			seenParenBody = true
			continue
		}
		if tk.kind != tokWord {
			continue
		}
		if seenParenBody {
			switch tk.upper {
			case "SELECT", "INSERT", "UPDATE", "DELETE", "REPLACE", "VALUES", "TABLE":
				return tk.upper, j
			}
		}
	}
	return "WITH", idx
}

func hasTopLevelWhere(tokens []sqlToken, fromIdx int) bool {
	if fromIdx < 0 || fromIdx >= len(tokens) {
		return false
	}
	baseDepth := tokens[fromIdx].depth
	for i := fromIdx + 1; i < len(tokens); i++ {
		if tokens[i].depth == baseDepth && tokens[i].kind == tokWord && tokens[i].upper == "WHERE" {
			// Require at least one token after WHERE.
			return i+1 < len(tokens)
		}
	}
	return false
}

func hasSelectIntoFile(tokens []sqlToken) bool {
	for i := 0; i+1 < len(tokens); i++ {
		if tokens[i].kind == tokWord && tokens[i].upper == "INTO" &&
			tokens[i+1].kind == tokWord && (tokens[i+1].upper == "OUTFILE" || tokens[i+1].upper == "DUMPFILE") {
			return true
		}
	}
	return false
}

func hasSelectInto(tokens []sqlToken) bool {
	for i := 0; i < len(tokens); i++ {
		if tokens[i].kind == tokWord && tokens[i].upper == "INTO" {
			return true
		}
	}
	return false
}

func hasSelectLockingClause(tokens []sqlToken) bool {
	for i := 0; i < len(tokens); i++ {
		if tokens[i].kind != tokWord {
			continue
		}
		switch tokens[i].upper {
		case "FOR":
			if i+1 < len(tokens) && tokens[i+1].kind == tokWord &&
				(tokens[i+1].upper == "UPDATE" || tokens[i+1].upper == "SHARE") {
				return true
			}
		case "LOCK":
			if i+3 < len(tokens) &&
				tokens[i+1].kind == tokWord && tokens[i+1].upper == "IN" &&
				tokens[i+2].kind == tokWord && tokens[i+2].upper == "SHARE" &&
				tokens[i+3].kind == tokWord && tokens[i+3].upper == "MODE" {
				return true
			}
		}
	}
	return false
}

func isMutatingExplain(tokens []sqlToken, fromIdx int) bool {
	// EXPLAIN ANALYZE in MySQL 8.0.18+ actually executes the underlying query.
	hasAnalyze := false
	for i := fromIdx + 1; i < len(tokens); i++ {
		if tokens[i].kind != tokWord {
			continue
		}
		w := tokens[i].upper
		if w == "ANALYZE" {
			hasAnalyze = true
			continue
		}
		if hasAnalyze {
			switch w {
			case "INSERT", "UPDATE", "DELETE", "REPLACE":
				return true
			case "SELECT", "WITH", "TABLE", "VALUES":
				return false
			}
		}
	}
	return false
}

func isGlobalOrPersistSet(tokens []sqlToken, fromIdx int) bool {
	for i := fromIdx + 1; i < len(tokens); i++ {
		if tokens[i].kind != tokWord {
			continue
		}
		w := tokens[i].upper
		if w == "GLOBAL" || w == "PERSIST" || w == "PERSIST_ONLY" ||
			strings.HasPrefix(w, "@@GLOBAL.") ||
			strings.HasPrefix(w, "@@PERSIST.") ||
			strings.HasPrefix(w, "@@PERSIST_ONLY.") {
			return true
		}
	}
	return false
}

// ClassifySQL 对单条 SQL 进行只读属性、是否返回结果集以及高危操作判定。
func ClassifySQL(stmt string) SQLClassification {
	tokens := scanSQLTokens(stmt)
	verb, verbIdx := resolveEffectiveVerb(tokens)
	if verb == "" {
		return SQLClassification{IsReadOnly: true}
	}

	cls := SQLClassification{Verb: verb}

	switch verb {
	case "SELECT", "TABLE", "VALUES":
		if hasSelectIntoFile(tokens) {
			cls.IsReadOnly = false
			cls.ReturnsRows = false
			cls.IsDangerous = true
			cls.DangerReason = "检测到 SELECT INTO OUTFILE/DUMPFILE 服务端写文件高危语句"
			cls.TaintsSession = true
			return cls
		}
		if hasSelectInto(tokens) {
			cls.IsReadOnly = false
			cls.ReturnsRows = false
			cls.TaintsSession = true
			return cls
		}
		if hasSelectLockingClause(tokens) {
			cls.IsReadOnly = false
			cls.ReturnsRows = true
			return cls
		}
		cls.IsReadOnly = true
		cls.ReturnsRows = true

	case "SHOW", "DESCRIBE", "DESC", "HELP":
		cls.IsReadOnly = true
		cls.ReturnsRows = true

	case "EXPLAIN":
		cls.ReturnsRows = true
		if isMutatingExplain(tokens, verbIdx) {
			cls.IsReadOnly = false
			cls.IsDangerous = true
			cls.DangerReason = "检测到 EXPLAIN ANALYZE 变更语句（MySQL 会实际执行该写入）"
		} else {
			cls.IsReadOnly = true
		}

	case "USE":
		cls.IsReadOnly = true
		cls.ReturnsRows = false
		cls.TaintsSession = true

	case "CHECKSUM":
		cls.IsReadOnly = true
		cls.ReturnsRows = true

	case "CHECK", "ANALYZE", "OPTIMIZE", "REPAIR":
		cls.IsReadOnly = false
		cls.ReturnsRows = true

	case "CALL":
		cls.IsReadOnly = false
		cls.ReturnsRows = true

	case "UPDATE":
		cls.IsReadOnly = false
		if !hasTopLevelWhere(tokens, verbIdx) {
			cls.IsDangerous = true
			cls.DangerReason = "检测到无 WHERE 条件的 UPDATE 语句，将更新整张表全部数据"
		}

	case "DELETE":
		cls.IsReadOnly = false
		if !hasTopLevelWhere(tokens, verbIdx) {
			cls.IsDangerous = true
			cls.DangerReason = "检测到无 WHERE 条件的 DELETE 语句，将删除整张表全部数据"
		}

	case "DROP":
		cls.IsReadOnly = false
		cls.IsDangerous = true
		cls.DangerReason = "检测到 DROP 删库/删表/删对象高危语句"

	case "TRUNCATE":
		cls.IsReadOnly = false
		cls.IsDangerous = true
		cls.DangerReason = "检测到 TRUNCATE 清空数据表高危语句"

	case "ALTER":
		cls.IsReadOnly = false
		cls.IsDangerous = true
		cls.DangerReason = "检测到 ALTER 表结构变更高危语句"

	case "RENAME":
		cls.IsReadOnly = false
		cls.IsDangerous = true
		cls.DangerReason = "检测到 RENAME 重命名表/用户高危语句"

	case "GRANT":
		cls.IsReadOnly = false
		cls.IsDangerous = true
		cls.DangerReason = "检测到 GRANT 权限授予高危语句"

	case "REVOKE":
		cls.IsReadOnly = false
		cls.IsDangerous = true
		cls.DangerReason = "检测到 REVOKE 权限回收高危语句"

	case "SET":
		cls.IsReadOnly = false
		cls.TaintsSession = true
		if isGlobalOrPersistSet(tokens, verbIdx) {
			cls.IsDangerous = true
			cls.DangerReason = "检测到 SET GLOBAL / PERSIST 全局变量修改高危语句"
		}

	case "BEGIN", "START", "XA", "PREPARE", "DEALLOCATE", "CREATE", "LOCK", "UNLOCK":
		cls.IsReadOnly = false
		cls.TaintsSession = true

	default:
		cls.IsReadOnly = false
	}

	return cls
}

// ValidateWhereClause 校验数据表格的 WHERE 过滤条件，拦截分号多语句、未闭合引号以及 INTO OUTFILE 等注入。
func ValidateWhereClause(where string) (string, error) {
	trimmed := strings.TrimSpace(where)
	if trimmed == "" {
		return "", nil
	}
	if len(trimmed) > 4096 {
		return "", &BadInputError{Code: "invalid_where", Message: "WHERE 过滤条件过长（上限 4096 字符）"}
	}
	if strings.ContainsRune(trimmed, 0) {
		return "", &BadInputError{Code: "invalid_where", Message: "WHERE 过滤条件包含非法空字节"}
	}

	// Reject any semicolon outside quotes/comments (including inside /*! ... */ conditional comments)
	// as well as unclosed quotes/comments.
	inCondComment := false
	i := 0
	n := len(trimmed)
	for i < n {
		c := trimmed[i]
		if inCondComment && c == '*' && i+1 < n && trimmed[i+1] == '/' {
			inCondComment = false
			i += 2
			continue
		}
		switch {
		case c == '\'' || c == '"':
			quote := c
			i++
			closed := false
			for i < n {
				if trimmed[i] == '\\' {
					i += 2
					continue
				}
				if trimmed[i] == quote {
					if i+1 < n && trimmed[i+1] == quote {
						i += 2
						continue
					}
					i++
					closed = true
					break
				}
				i++
			}
			if !closed {
				return "", &BadInputError{Code: "invalid_where", Message: "WHERE 过滤条件中存在未闭合的引号"}
			}
		case c == '`':
			i++
			closed := false
			for i < n {
				if trimmed[i] == '`' {
					if i+1 < n && trimmed[i+1] == '`' {
						i += 2
						continue
					}
					i++
					closed = true
					break
				}
				i++
			}
			if !closed {
				return "", &BadInputError{Code: "invalid_where", Message: "WHERE 过滤条件中存在未闭合的反引号"}
			}
		case c == '#':
			i++
			for i < n && trimmed[i] != '\n' {
				i++
			}
		case isLineCommentDash(trimmed, i):
			i += 2
			for i < n && trimmed[i] != '\n' {
				i++
			}
		case !inCondComment && c == '/' && i+1 < n && trimmed[i+1] == '*':
			if bodyStart, isCond := isConditionalCommentStart(trimmed, i); isCond {
				inCondComment = true
				i = bodyStart
				continue
			}
			endIdx := strings.Index(trimmed[i+2:], "*/")
			if endIdx < 0 {
				return "", &BadInputError{Code: "invalid_where", Message: "WHERE 过滤条件中存在未闭合的块注释"}
			}
			i += 2 + endIdx + 2
		case c == ';':
			return "", &BadInputError{Code: "invalid_where", Message: "WHERE 过滤条件中禁止包含分号或多语句"}
		default:
			i++
		}
	}
	if inCondComment {
		return "", &BadInputError{Code: "invalid_where", Message: "WHERE 过滤条件中存在未闭合的条件块注释"}
	}

	// Strip optional leading "WHERE " keyword if user included it.
	if len(trimmed) > 5 && strings.EqualFold(trimmed[:5], "WHERE") && unicode.IsSpace(rune(trimmed[5])) {
		trimmed = strings.TrimSpace(trimmed[5:])
	}

	tokens := scanSQLTokens(trimmed)
	if len(tokens) == 0 {
		return "", nil
	}
	if hasSelectIntoFile(tokens) {
		return "", &BadInputError{Code: "invalid_where", Message: "WHERE 过滤条件中禁止包含 INTO OUTFILE/DUMPFILE"}
	}
	// Block trailing UNION / INTO / FOR UPDATE / LOCK IN SHARE MODE / PROCEDURE ANALYSE at top level (depth 0).
	for idx, tk := range tokens {
		if tk.depth != 0 || tk.kind != tokWord {
			continue
		}
		switch tk.upper {
		case "UNION":
			return "", &BadInputError{Code: "invalid_where", Message: "WHERE 过滤条件中禁止包含顶层 UNION 子句"}
		case "INTO":
			return "", &BadInputError{Code: "invalid_where", Message: "WHERE 过滤条件中禁止包含 INTO 子句"}
		case "FOR":
			if idx+1 < len(tokens) && tokens[idx+1].kind == tokWord &&
				(tokens[idx+1].upper == "UPDATE" || tokens[idx+1].upper == "SHARE") {
				return "", &BadInputError{Code: "invalid_where", Message: "WHERE 过滤条件中禁止包含加锁子句"}
			}
		case "LOCK":
			if idx+3 < len(tokens) &&
				tokens[idx+1].kind == tokWord && tokens[idx+1].upper == "IN" &&
				tokens[idx+2].kind == tokWord && tokens[idx+2].upper == "SHARE" &&
				tokens[idx+3].kind == tokWord && tokens[idx+3].upper == "MODE" {
				return "", &BadInputError{Code: "invalid_where", Message: "WHERE 过滤条件中禁止包含加锁子句"}
			}
		case "PROCEDURE":
			return "", &BadInputError{Code: "invalid_where", Message: "WHERE 过滤条件中禁止包含 PROCEDURE 子句"}
		}
	}
	// Ensure unmatched closing paren at depth 0 cannot break out of outer WHERE (...).
	bal := 0
	for _, tk := range tokens {
		if tk.kind == tokPunct && tk.upper == "(" {
			bal++
		} else if tk.kind == tokPunct && tk.upper == ")" {
			bal--
			if bal < 0 {
				return "", &BadInputError{Code: "invalid_where", Message: "WHERE 过滤条件括号不匹配"}
			}
		}
	}
	if bal != 0 {
		return "", &BadInputError{Code: "invalid_where", Message: "WHERE 过滤条件括号不匹配"}
	}

	return trimmed, nil
}

// EscapeSQLString 将字符串转义为安全的单引号 MySQL 字面量（仅供 SQL 预览与 SQL 导出生成使用，实际变更一律使用 ? 参数化占位符）。
func EscapeSQLString(s string) string {
	var b strings.Builder
	b.Grow(len(s) + 8)
	b.WriteByte('\'')
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch c {
		case 0:
			b.WriteString(`\0`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\\':
			b.WriteString(`\\`)
		case '\'':
			b.WriteString(`\'`)
		case '"':
			b.WriteString(`\"`)
		case '\x1a':
			b.WriteString(`\Z`)
		default:
			b.WriteByte(c)
		}
	}
	b.WriteByte('\'')
	return b.String()
}

// FormatSQLLiteral 将任意单元格值格式化为可读的 MySQL 字面量（用于 dryRun 预览与 .sql 导出）。
func FormatSQLLiteral(v any) string {
	if v == nil {
		return "NULL"
	}
	switch val := v.(type) {
	case bool:
		if val {
			return "1"
		}
		return "0"
	case int:
		return strconv.Itoa(val)
	case int64:
		return strconv.FormatInt(val, 10)
	case uint64:
		return strconv.FormatUint(val, 10)
	case float64:
		if math.IsNaN(val) || math.IsInf(val, 0) {
			return "NULL"
		}
		return strconv.FormatFloat(val, 'f', -1, 64)
	case float32:
		f := float64(val)
		if math.IsNaN(f) || math.IsInf(f, 0) {
			return "NULL"
		}
		return strconv.FormatFloat(f, 'f', -1, 32)
	case []byte:
		if isPrintableUTF8(val) {
			return EscapeSQLString(string(val))
		}
		return fmt.Sprintf("0x%x", val)
	case string:
		return EscapeSQLString(val)
	default:
		return EscapeSQLString(fmt.Sprint(val))
	}
}
