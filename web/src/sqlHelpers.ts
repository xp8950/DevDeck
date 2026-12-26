import type { DBCellValue } from './types.ts';

const MYSQL_EXCLUDED_IMAGE_RE =
  /(exporter|phpmyadmin|adminer|cloudbeaver|bytebase|backup|dumper|router|proxy|proxysql|maxscale|operator|client)/i;

const MYSQL_SERVER_IMAGE_RE =
  /^(mysql|mariadb|percona|percona-server|tidb)(-server)?$|(?:^|[-_.])(mysql|mariadb|percona-server)(?:[-_.]?\d|$)/i;

const MYSQL_KEYWORDS: readonly string[] = [
  'SELECT',
  'FROM',
  'WHERE',
  'AND',
  'OR',
  'NOT',
  'IN',
  'IS',
  'NULL',
  'LIKE',
  'BETWEEN',
  'EXISTS',
  'ORDER BY',
  'GROUP BY',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'ASC',
  'DESC',
  'DISTINCT',
  'AS',
  'JOIN',
  'LEFT JOIN',
  'INNER JOIN',
  'RIGHT JOIN',
  'ON',
  'USING',
  'UNION',
  'ALL',
  'INSERT INTO',
  'VALUES',
  'UPDATE',
  'SET',
  'DELETE FROM',
  'CREATE TABLE',
  'ALTER TABLE',
  'DROP TABLE',
  'TRUNCATE TABLE',
  'SHOW TABLES',
  'SHOW DATABASES',
  'SHOW CREATE TABLE',
  'SHOW FULL COLUMNS FROM',
  'SHOW INDEX FROM',
  'SHOW PROCESSLIST',
  'SHOW VARIABLES',
  'DESCRIBE',
  'EXPLAIN',
  'WITH',
  'CASE',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'COUNT',
  'SUM',
  'AVG',
  'MIN',
  'MAX',
  'COALESCE',
  'IFNULL',
  'NOW',
  'CURRENT_TIMESTAMP',
  'DATE_FORMAT',
  'JSON_EXTRACT',
  'PRIMARY KEY',
  'UNIQUE',
  'INDEX',
  'DEFAULT',
  'AUTO_INCREMENT',
  'ENGINE',
  'CHARSET',
  'COLLATE',
];

/**
 * 判断容器镜像或端口映射是否为 MySQL 兼容协议实例（供容器列表与概览页一键跳转数据库工作台）。
 * 自动排除 mysqld-exporter / phpmyadmin / adminer 等周边管理与采集容器。
 */
export function isMySQLContainerImageOrPorts(image: string, ports: readonly string[]): boolean {
  const cleanImage = (image ?? '').trim().toLowerCase();
  const withoutDigest = cleanImage.split('@')[0] ?? '';
  const lastSlash = withoutDigest.lastIndexOf('/');
  const repoAndTag = lastSlash >= 0 ? withoutDigest.slice(lastSlash + 1) : withoutDigest;
  const baseName = repoAndTag.split(':')[0] ?? '';

  const excludedByImage = Boolean(baseName && MYSQL_EXCLUDED_IMAGE_RE.test(baseName));
  if (!excludedByImage && baseName && MYSQL_SERVER_IMAGE_RE.test(baseName)) {
    return true;
  }

  if (!excludedByImage && Array.isArray(ports)) {
    for (const raw of ports) {
      const trimmed = (raw ?? '').trim();
      if (!trimmed) continue;
      const arrowIdx = trimmed.indexOf('->');
      if (arrowIdx >= 0) {
        const ctrSide = trimmed.slice(arrowIdx + 2).trim();
        if (/^3306(?:\/tcp)?$/i.test(ctrSide)) {
          return true;
        }
      } else if (/(?:^|:)3306(?:\/tcp)?$/i.test(trimmed)) {
        return true;
      }
    }
  }

  return false;
}

interface SqlToken {
  kind: 'word' | 'ident' | 'string' | 'paren_open' | 'paren_close' | 'semi' | 'other';
  upper: string;
  depth: number;
}

/**
 * 感知单双引号、反引号、行注释（-- / #）、块注释及 MySQL 条件执行注释（/*! ... * /）的词法切分器。
 */
function tokenizeMySQL(sql: string): SqlToken[][] {
  const statements: SqlToken[][] = [];
  let current: SqlToken[] = [];
  let depth = 0;
  let inConditionalComment = false;
  const n = sql.length;
  let i = 0;

  const flushStmt = () => {
    if (current.length > 0) {
      statements.push(current);
      current = [];
    }
    depth = 0;
  };

  while (i < n) {
    const ch = sql[i];

    // MySQL 条件执行注释结束符 */
    if (inConditionalComment && ch === '*' && sql[i + 1] === '/') {
      inConditionalComment = false;
      i += 2;
      continue;
    }

    // 空白符
    if (ch <= ' ' && /\s/.test(ch)) {
      i++;
      continue;
    }

    // -- 行注释（MySQL 规范要求后接空白、控制字符或输入末尾；也兼容末尾 --）
    if (
      ch === '-' &&
      sql[i + 1] === '-' &&
      (i + 2 >= n || sql.charCodeAt(i + 2) <= 32 || /\s/.test(sql[i + 2]))
    ) {
      i += 2;
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }

    // # 行注释
    if (ch === '#') {
      i++;
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }

    // /* 块注释或 /*!50000 ... */ 条件执行注释
    if (ch === '/' && sql[i + 1] === '*') {
      if (sql[i + 2] === '!') {
        inConditionalComment = true;
        i += 3;
        let digits = 0;
        while (i < n && digits < 6 && sql[i] >= '0' && sql[i] <= '9') {
          i++;
          digits++;
        }
        continue;
      }
      const closeIdx = sql.indexOf('*/', i + 2);
      i = closeIdx >= 0 ? closeIdx + 2 : n;
      continue;
    }

    // 单引号 / 双引号字符串（处理 \' 与 '' 转义）
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      while (i < n) {
        if (sql[i] === '\\') {
          i += 2;
        } else if (sql[i] === quote && sql[i + 1] === quote) {
          i += 2;
        } else if (sql[i] === quote) {
          i++;
          break;
        } else {
          i++;
        }
      }
      current.push({ kind: 'string', upper: '', depth });
      continue;
    }

    // 反引号标识符（MySQL 反引号内仅 `` 转义，不处理 \）
    if (ch === '`') {
      i++;
      while (i < n) {
        if (sql[i] === '`' && sql[i + 1] === '`') {
          i += 2;
        } else if (sql[i] === '`') {
          i++;
          break;
        } else {
          i++;
        }
      }
      current.push({ kind: 'ident', upper: '', depth });
      continue;
    }

    if (ch === ';') {
      flushStmt();
      i++;
      continue;
    }

    if (ch === '(') {
      current.push({ kind: 'paren_open', upper: '(', depth });
      depth++;
      i++;
      continue;
    }

    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      current.push({ kind: 'paren_close', upper: ')', depth });
      i++;
      continue;
    }

    if (/[A-Za-z_@$]/.test(ch)) {
      const start = i;
      i++;
      while (i < n && /[A-Za-z0-9_@$.]/.test(sql[i])) {
        i++;
      }
      const word = sql.slice(start, i).toUpperCase();
      current.push({ kind: 'word', upper: word, depth });
      continue;
    }

    current.push({ kind: 'other', upper: ch, depth });
    i++;
  }

  flushStmt();
  return statements;
}

function hasSelectOutfile(tokens: readonly SqlToken[]): boolean {
  for (let i = 0; i < tokens.length - 1; i++) {
    if (
      tokens[i].kind === 'word' &&
      tokens[i].depth === 0 &&
      tokens[i].upper === 'INTO' &&
      tokens[i + 1].kind === 'word' &&
      (tokens[i + 1].upper === 'OUTFILE' || tokens[i + 1].upper === 'DUMPFILE')
    ) {
      return true;
    }
  }
  return false;
}

function hasTopLevelWhere(tokens: readonly SqlToken[]): boolean {
  return tokens.some((t) => t.kind === 'word' && t.depth === 0 && t.upper === 'WHERE');
}

function classifySingleStatement(tokens: readonly SqlToken[]): {
  isWrite: boolean;
  isDangerous: boolean;
  reason?: string;
} {
  const firstWordIdx = tokens.findIndex((t) => t.kind === 'word');
  if (firstWordIdx < 0) {
    return { isWrite: false, isDangerous: false };
  }

  const firstWord = tokens[firstWordIdx];
  const lead = firstWord.upper;

  // (SELECT ...) UNION (SELECT ...) 括号包裹只读查询
  if (tokens[0].kind === 'paren_open' && lead === 'SELECT') {
    if (hasSelectOutfile(tokens)) {
      return {
        isWrite: true,
        isDangerous: true,
        reason: '检测到 SELECT INTO OUTFILE / DUMPFILE 文件写出语句',
      };
    }
    return { isWrite: false, isDangerous: false };
  }

  if (lead === 'EXPLAIN' || lead === 'DESCRIBE' || lead === 'DESC' || lead === 'SHOW' || lead === 'HELP' || lead === 'VALUES') {
    return { isWrite: false, isDangerous: false };
  }

  if (lead === 'SELECT') {
    if (hasSelectOutfile(tokens)) {
      return {
        isWrite: true,
        isDangerous: true,
        reason: '检测到 SELECT INTO OUTFILE / DUMPFILE 文件写出语句',
      };
    }
    return { isWrite: false, isDangerous: false };
  }

  // WITH cte AS (...) SELECT / UPDATE / DELETE
  if (lead === 'WITH') {
    const topWords = tokens.filter((t) => t.kind === 'word' && t.depth === 0).map((t) => t.upper);
    if (topWords.includes('DELETE')) {
      return hasTopLevelWhere(tokens)
        ? { isWrite: true, isDangerous: false }
        : {
            isWrite: true,
            isDangerous: true,
            reason: '检测到无 WHERE 条件的 DELETE 语句，可能清空整表数据',
          };
    }
    if (topWords.includes('UPDATE')) {
      return hasTopLevelWhere(tokens)
        ? { isWrite: true, isDangerous: false }
        : {
            isWrite: true,
            isDangerous: true,
            reason: '检测到无 WHERE 条件的 UPDATE 语句，可能覆盖整表数据',
          };
    }
    if (topWords.includes('INSERT') || topWords.includes('REPLACE')) {
      return { isWrite: true, isDangerous: false };
    }
    if (hasSelectOutfile(tokens)) {
      return {
        isWrite: true,
        isDangerous: true,
        reason: '检测到 SELECT INTO OUTFILE / DUMPFILE 文件写出语句',
      };
    }
    return { isWrite: false, isDangerous: false };
  }

  if (lead === 'DROP') {
    return { isWrite: true, isDangerous: true, reason: '检测到 DROP 高危删除结构语句' };
  }
  if (lead === 'TRUNCATE') {
    return { isWrite: true, isDangerous: true, reason: '检测到 TRUNCATE 清空表数据语句' };
  }
  if (lead === 'ALTER') {
    return { isWrite: true, isDangerous: true, reason: '检测到 ALTER 表结构变更语句' };
  }
  if (lead === 'GRANT') {
    return { isWrite: true, isDangerous: true, reason: '检测到 GRANT 权限授予语句' };
  }
  if (lead === 'REVOKE') {
    return { isWrite: true, isDangerous: true, reason: '检测到 REVOKE 权限回收语句' };
  }

  if (lead === 'SET') {
    const nextWord = tokens.slice(firstWordIdx + 1).find((t) => t.kind === 'word')?.upper ?? '';
    if (
      nextWord === 'GLOBAL' ||
      nextWord === 'PERSIST' ||
      nextWord === 'PERSIST_ONLY' ||
      nextWord.startsWith('@@GLOBAL.') ||
      nextWord.startsWith('@@PERSIST.') ||
      nextWord.startsWith('@@PERSIST_ONLY.')
    ) {
      return {
        isWrite: true,
        isDangerous: true,
        reason: '检测到 SET GLOBAL / PERSIST 全局变量修改语句',
      };
    }
    return { isWrite: true, isDangerous: false };
  }

  if (lead === 'DELETE') {
    if (!hasTopLevelWhere(tokens)) {
      return {
        isWrite: true,
        isDangerous: true,
        reason: '检测到无 WHERE 条件的 DELETE 语句，可能清空整表数据',
      };
    }
    return { isWrite: true, isDangerous: false };
  }

  if (lead === 'UPDATE') {
    if (!hasTopLevelWhere(tokens)) {
      return {
        isWrite: true,
        isDangerous: true,
        reason: '检测到无 WHERE 条件的 UPDATE 语句，可能覆盖整表数据',
      };
    }
    return { isWrite: true, isDangerous: false };
  }

  return { isWrite: true, isDangerous: false };
}

/**
 * 前端引号/注释感知 SQL 预检：区分纯只读查询、普通写入语句与高危语句（无 WHERE 的 UPDATE/DELETE、DROP/TRUNCATE/ALTER/GRANT/REVOKE/SET GLOBAL）。
 */
export function detectClientDangerousSql(sql: string): {
  isWrite: boolean;
  isDangerous: boolean;
  reason?: string;
} {
  if (!sql || !sql.trim()) {
    return { isWrite: false, isDangerous: false };
  }
  const statements = tokenizeMySQL(sql);
  let isWrite = false;
  for (const stmt of statements) {
    const res = classifySingleStatement(stmt);
    if (res.isDangerous) {
      return { isWrite: true, isDangerous: true, reason: res.reason };
    }
    if (res.isWrite) {
      isWrite = true;
    }
  }
  return { isWrite, isDangerous: false };
}

const TRAILING_TOKEN_RE = /([`A-Za-z0-9_$]+(?:\.[`A-Za-z0-9_$]*)?)$/;

function stripBackticks(s: string): string {
  return s.replace(/`/g, '');
}

/**
 * 基于当前光标处词缀返回 MySQL 关键字、表名、列名及 table.column 补全候选列表（零遮挡芯片栏数据源）。
 */
export function getSqlCompletions(
  prefix: string,
  tables: readonly string[],
  columnsByTable?: Readonly<Record<string, readonly string[]>>,
): string[] {
  if (!prefix) return [];
  const m = TRAILING_TOKEN_RE.exec(prefix);
  if (!m) return [];
  const rawToken = m[1];
  if (!rawToken) return [];

  const out: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (item: string) => {
    if (!item || seen.has(item)) return;
    seen.add(item);
    out.push(item);
  };

  const dotIdx = rawToken.indexOf('.');
  if (dotIdx >= 0) {
    const rawTablePart = rawToken.slice(0, dotIdx);
    const cleanTable = stripBackticks(rawTablePart);
    const colPrefixLower = stripBackticks(rawToken.slice(dotIdx + 1)).toLowerCase();
    if (!cleanTable || !columnsByTable) return [];

    const matchedKey =
      Object.keys(columnsByTable).find((k) => k === cleanTable) ??
      Object.keys(columnsByTable).find((k) => k.toLowerCase() === cleanTable.toLowerCase());
    if (!matchedKey) return [];

    const cols = columnsByTable[matchedKey] ?? [];
    for (const col of cols) {
      if (!colPrefixLower || col.toLowerCase().startsWith(colPrefixLower)) {
        pushUnique(`${rawTablePart}.${col}`);
      }
      if (out.length >= 24) break;
    }
    return out;
  }

  const tokenClean = stripBackticks(rawToken);
  if (!tokenClean) return [];
  const tokenLower = tokenClean.toLowerCase();

  // 1. 表名优先
  for (const tbl of tables) {
    if (tbl.toLowerCase().startsWith(tokenLower)) {
      pushUnique(tbl);
    }
  }

  // 2. 字段名
  if (columnsByTable) {
    for (const cols of Object.values(columnsByTable)) {
      for (const col of cols) {
        if (col.toLowerCase().startsWith(tokenLower)) {
          pushUnique(col);
        }
      }
    }
  }

  // 3. MySQL 常用关键字
  for (const kw of MYSQL_KEYWORDS) {
    if (kw.toLowerCase().startsWith(tokenLower)) {
      pushUnique(kw);
    }
  }

  // 4. table.column 限定名
  if (columnsByTable) {
    for (const [tbl, cols] of Object.entries(columnsByTable)) {
      if (!tbl.toLowerCase().startsWith(tokenLower)) continue;
      for (const col of cols) {
        pushUnique(`${tbl}.${col}`);
        if (out.length >= 24) break;
      }
      if (out.length >= 24) break;
    }
  }

  return out.slice(0, 24);
}

const MAX_FULL_JSON_PARSE_LEN = 8192;

function isFastStructuralJson(raw: string): boolean {
  let start = 0;
  const len = raw.length;
  while (start < len && raw.charCodeAt(start) <= 32) start++;
  let end = len - 1;
  while (end > start && raw.charCodeAt(end) <= 32) end--;
  if (end - start < 1) return false;

  const first = raw[start];
  const last = raw[end];
  if (first === '{' && last === '}') {
    const head = raw.slice(start, Math.min(end + 1, start + 64));
    return /^\{\s*(?:"|\})/.test(head);
  }
  if (first === '[' && last === ']') {
    const head = raw.slice(start, Math.min(end + 1, start + 96));
    return /^\[\s*(?:["{\[\]]|(?:true|false|null)\s*[,\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\s*[,\]]\s*)/.test(
      head,
    );
  }
  return false;
}

function isJsonObjectOrArray(raw: string): boolean {
  if (raw.length < 2) return false;
  if (raw.length > MAX_FULL_JSON_PARSE_LEN) {
    return isFastStructuralJson(raw);
  }
  const trimmed = raw.trim();
  if (trimmed.length < 2) return false;
  const isObj = trimmed.startsWith('{') && trimmed.endsWith('}');
  const isArr = trimmed.startsWith('[') && trimmed.endsWith(']');
  if (!isObj && !isArr) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === 'object';
  } catch {
    return false;
  }
}

/**
 * 格式化单元格单行预览：明确区分 NULL、JSON 对象/数组、布尔/数值及超长截断文本。
 * 对 >8KB 的大文本跳过 JSON.parse 与全量字符串替换，确保 60FPS 零卡顿渲染。
 */
export function formatCellPreview(
  val: DBCellValue,
  maxLen = 80,
): { text: string; isNull: boolean; isJson: boolean; truncated: boolean } {
  if (val === null || val === undefined) {
    return { text: 'NULL', isNull: true, isJson: false, truncated: false };
  }
  if (typeof val === 'boolean') {
    return { text: val ? 'true' : 'false', isNull: false, isJson: false, truncated: false };
  }
  if (typeof val === 'number') {
    return { text: String(val), isNull: false, isJson: false, truncated: false };
  }

  const isJson = isJsonObjectOrArray(val);
  const limit = Math.max(1, maxLen);
  const sliceCap = limit * 2 + 4;
  const sample = val.length > sliceCap ? val.slice(0, sliceCap) : val;
  const singleLine = sample.replace(/\r\n|\r|\n/g, ' ');
  if (singleLine.length > limit || val.length > sample.length) {
    return {
      text: `${singleLine.slice(0, limit)}…`,
      isNull: false,
      isJson,
      truncated: true,
    };
  }
  return {
    text: singleLine,
    isNull: false,
    isJson,
    truncated: false,
  };
}

const TINYINT_ONE_COL_RE = /^tinyint\s*\(\s*1\s*\)(?:\s|$)/i;
const INT_BASE_TYPES = new Set([
  'tinyint',
  'smallint',
  'mediumint',
  'int',
  'integer',
  'bigint',
  'year',
]);
const FLOAT_BASE_TYPES = new Set(['float', 'double', 'real']);

/**
 * 将单元格原始值格式化为编辑器初始草稿文本：
 * - NULL / undefined -> ''
 * - boolean 统一格式化为 '1' / '0'（绝不在 tinyint(1) 列产生 'true' / 'false'）
 */
export function formatCellEditDraft(value: unknown, columnType?: string): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'string') {
    if (TINYINT_ONE_COL_RE.test((columnType ?? '').trim())) {
      const lower = value.trim().toLowerCase();
      if (lower === 'true') return '1';
      if (lower === 'false') return '0';
    }
    return value;
  }
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/**
 * 将用户编辑后的草稿字符串按 MySQL 列类型安全强转为 DBCellValue：
 * 支持 tinyint(1)、整数（含超大 BIGINT 字符串保真）、浮点数、DECIMAL/NUMERIC 定点数保真、BIT、YEAR、BOOL/BOOLEAN 及 JSON/普通文本。
 */
export function coerceCellDraftValue(
  raw: string,
  originalValue: unknown,
  columnType?: string,
): DBCellValue {
  const cleanType = (columnType ?? '').trim().toLowerCase();
  const baseType = /^[a-z]+/.exec(cleanType)?.[0] ?? '';
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();

  if (TINYINT_ONE_COL_RE.test(cleanType)) {
    if (trimmed === '') return raw;
    if (lower === 'true' || trimmed === '1') return 1;
    if (lower === 'false' || trimmed === '0') return 0;
    if (/^-?\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n)) return n;
    }
    return raw;
  }

  if (
    baseType === 'bool' ||
    baseType === 'boolean' ||
    (!baseType && typeof originalValue === 'boolean')
  ) {
    if (lower === 'true' || trimmed === '1') return true;
    if (lower === 'false' || trimmed === '0') return false;
    return raw;
  }

  if (baseType === 'bit') {
    if (trimmed === '') return raw;
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isSafeInteger(n) ? n : trimmed;
    }
    const binMatch = /^(?:0b|b')([01]+)'?$/i.exec(trimmed);
    if (binMatch) {
      const parsed = Number.parseInt(binMatch[1], 2);
      return Number.isSafeInteger(parsed) ? parsed : trimmed;
    }
    return trimmed;
  }

  if (baseType === 'decimal' || baseType === 'numeric') {
    if (trimmed !== '' && /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
      return trimmed;
    }
    return raw;
  }

  if (
    INT_BASE_TYPES.has(baseType) ||
    (!baseType && typeof originalValue === 'number' && Number.isInteger(originalValue))
  ) {
    if (trimmed !== '' && /^-?\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isSafeInteger(n) ? n : trimmed;
    }
    return raw;
  }

  if (FLOAT_BASE_TYPES.has(baseType) || (!baseType && typeof originalValue === 'number')) {
    if (trimmed !== '' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n)) return n;
    }
    return raw;
  }

  return raw;
}

/**
 * 尝试将字符串解析并美化为 2 空格缩进的 JSON（仅针对 JSON 对象与数组；非 JSON 返回 null）。
 */
export function tryPrettyJson(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== 'object') {
      return null;
    }
    return JSON.stringify(parsed, null, 2);
  } catch {
    return null;
  }
}

function escapeMySQLIdent(ident: string): string {
  return `\`${ident.replace(/`/g, '``')}\``;
}

function escapeMySQLValue(val: DBCellValue): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'number') {
    return Number.isFinite(val) ? String(val) : 'NULL';
  }
  if (typeof val === 'boolean') {
    return val ? 'TRUE' : 'FALSE';
  }
  const escaped = val
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "''")
    .replace(/\0/g, '\\0')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\x1a/g, '\\Z');
  return `'${escaped}'`;
}

/**
 * 将单行数据构造为安全的 MySQL INSERT 语句（反引号转义表名/列名，安全转义单引号、反斜杠、控制字符、NULL、数值与布尔值）。
 */
export function buildRowInsertSql(
  table: string,
  columns: readonly string[],
  row: readonly DBCellValue[],
): string {
  const quotedTable = escapeMySQLIdent(table);
  const quotedCols = columns.map(escapeMySQLIdent).join(', ');
  const values = columns
    .map((_, idx) => escapeMySQLValue(idx < row.length ? row[idx] : null))
    .join(', ');
  return `INSERT INTO ${quotedTable} (${quotedCols}) VALUES (${values});`;
}

/**
 * 从 AI 回复的 Markdown 文本中提取 ```sql / ```mysql 围栏代码块，供一键填入 SQL 编辑器。
 */
export function extractSqlBlocksFromMarkdown(markdown: string): string[] {
  if (!markdown) return [];
  const blocks: string[] = [];
  const fallbackBlocks: string[] = [];
  const fenceRe = /```([A-Za-z0-9_-]*)\s*\r?\n([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = fenceRe.exec(markdown)) !== null) {
    const lang = (m[1] ?? '').trim().toLowerCase();
    const code = (m[2] ?? '').trim();
    if (!code) continue;
    if (lang === 'sql' || lang === 'mysql' || lang === 'mariadb') {
      blocks.push(code);
    } else if (!lang) {
      fallbackBlocks.push(code);
    }
  }
  return blocks.length > 0 ? blocks : fallbackBlocks;
}
