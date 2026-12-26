// Package logclean 负责服务器日志的去噪、敏感信息脱敏、多行堆栈折叠、
// 严重级别分类以及 Drain3 模板提取。
package logclean

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

var (
	// 覆盖 CSI（含 256 色与私有模式）及 OSC（BEL 或 ESC \ 结尾）ANSI 转义序列。
	ansiRE          = regexp.MustCompile(`\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))`)
	pemBeginRE      = regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----`)
	pemEndRE        = regexp.MustCompile(`-----END [A-Z0-9 ]*PRIVATE KEY-----`)
	pemLeadTimeRE   = regexp.MustCompile(`^(?:\[\d{2}:\d{2}:\d{2}\]\s*|\d{4}[/-]\d{2}[/-]\d{2}[ T]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?\s*)`)
	pemBodyRE       = regexp.MustCompile(`^(?:(?:Proc-Type|DEK-Info):.*|[A-Za-z0-9+/]+={0,2})$`)
	urlCredRE       = regexp.MustCompile(`([a-zA-Z][a-zA-Z0-9+.-]*://[^:\s/@]*:)[^@\s/]+(@)`)
	goMysqlDSNRE    = regexp.MustCompile(`([A-Za-z0-9._-]+:)[^@\s/]+(@(?:tcp|unix)\()`)
	bearerRE        = regexp.MustCompile(`(?i)\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}`)
	authHeaderRE    = regexp.MustCompile(`(?i)(\bauthorization\s*[:=]\s*(?:bearer|basic|token|digest)\s+)[A-Za-z0-9._~+/=-]{8,}`)
	jwtRE           = regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b`)
	tokenPrefixRE   = regexp.MustCompile(`\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|npm_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|LTAI[A-Za-z0-9]{12,})\b`)
	cookieHeaderRE  = regexp.MustCompile(`(?im)((?:^|[\s|\[;("']|\\")(?:set-cookie|cookie)\\?["']?\s*[:=]\s*)(?:\\"[^"\\\r\n]*\\"|"(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*'|[^\r\n}]+)`)
	querySecretRE   = regexp.MustCompile(`(?i)([?&](?:api[_-]?key|access[_-]?token|auth|pass|password|secret(?:[_-]?key)?|key|sig|signature|x-amz-signature|x-amz-credential)=)[^&\s"'<>]+`)
	cliPassFlagRE   = regexp.MustCompile(`(?i)(\b(?:mysql|mysqldump|mariadb|mariadb-dump)\b[^\n;|&]*?\s(?-i:-p))(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s;|]+)`)
	redisAuthFlagRE = regexp.MustCompile(`(?i)(\bredis-cli\b[^\n;|&]*?\s-a\s+)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s;|]+)`)
	dockerLogPipeRE = regexp.MustCompile(`(?i)((?:echo|printf)\s+(?:[^\n|]*?\s)?)(?:"((?:[^"\\\r\n]|\\.)*)"|'([^'\r\n]*)'|([^"'\s|]+))(\s*\|\s*docker\s+login\b)`)
	dockerLogFlagRE = regexp.MustCompile(`(?i)(\bdocker\s+login\b[^\n;|&]*?(?:\s-p\s*|\s--password(?:=|\s+)))(?:"((?:[^"\\\r\n]|\\.)*)"|'([^'\r\n]*)'|([^"'\s]+))`)
	secretKVRE      = regexp.MustCompile(`(?im)((?:^|[^A-Za-z0-9_-])(?:(?:[A-Za-z0-9_]*[_-])?(?:[A-Za-z0-9]*(?:password|passwd|pwd|passphrase|secret|credentials?|sessionid))|(?:(?:[A-Za-z0-9_]*[_-])?(?:api|auth|access|refresh|client|jwt|csrf|session|bearer|oauth|private|secret|webhook|hmac|app|bot|github|gitlab|slack|npm|personal|user|admin|service|id|signing|encryption|master|ssh|lbs|verify|reset|invite)[_-]?)?token|(?:[A-Za-z0-9_]*[_-])?(?:api|access|private|secret|signing|encryption|master|app|ssh|lbs)[_-]?key|(?:db|redis|mysql|pg)_pass|(?:rediscli|db|api|client)_auth|authorization)\\?["']?\s*[:=]\s*)(?:\\"[^"\\\r\n]*\\"|"(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*'|\\"[^"\\\r\n]*$|"(?:[^"\\\r\n]|\\.)*$|'[^'\r\n]*$|\[REDACTED_[A-Z_]+\]|[^"'\s,;}\]]+)`)
	mobileRE        = regexp.MustCompile(`\b(1[3-9]\d)\d{4}(\d{4})\b`)
)

// StripANSI 移除日志文本中的 ANSI CSI/OSC 控制序列；不含 ESC 字节时零分配原样返回。
func StripANSI(text string) string {
	if strings.IndexByte(text, '\x1b') == -1 {
		return text
	}
	return ansiRE.ReplaceAllString(text, "")
}

// pemScrubber 维护单套流式多行 PEM 私钥块脱敏状态机，同时服务于 StripPEMBlocks 与 StreamFilter/ProcessWithStats。
type pemScrubber struct {
	inPEM bool
}

func (ps *pemScrubber) step(line string) (out string, drop bool) {
	trimmedCR := strings.TrimRight(line, "\r")
	if ps.inPEM {
		if endLoc := pemEndRE.FindStringIndex(trimmedCR); endLoc != nil {
			ps.inPEM = false
			trailing := strings.TrimSpace(trimmedCR[endLoc[1]:])
			if trailing == "" {
				return "", true
			}
			trimmedCR = trailing
		} else {
			payload := strings.TrimSpace(pemLeadTimeRE.ReplaceAllString(trimmedCR, ""))
			if payload == "" || pemBodyRE.MatchString(payload) {
				return "", true
			}
			ps.inPEM = false
		}
	}
	beginLoc := pemBeginRE.FindStringIndex(trimmedCR)
	if beginLoc == nil {
		return line, false
	}
	if endLoc := pemEndRE.FindStringIndex(trimmedCR[beginLoc[1]:]); endLoc != nil {
		endIdx := beginLoc[1] + endLoc[1]
		return trimmedCR[:beginLoc[0]] + "[REDACTED_PRIVATE_KEY]" + trimmedCR[endIdx:], false
	}
	ps.inPEM = true
	return trimmedCR[:beginLoc[0]] + "[REDACTED_PRIVATE_KEY]", false
}

// StripPEMBlocks 剥离并脱敏单行或多行 PEM 私钥块（含带时间戳前缀的容器日志行及未闭合截断块），保留前后正常日志。
func StripPEMBlocks(s string) string {
	if !strings.Contains(s, "-----BEGIN") {
		return s
	}
	lines := strings.Split(s, "\n")
	out := make([]string, 0, len(lines))
	var ps pemScrubber
	for _, line := range lines {
		replaced, drop := ps.step(line)
		if drop {
			continue
		}
		out = append(out, replaced)
	}
	return strings.Join(out, "\n")
}

// Redact 在入库前对凭据、令牌、DSN 密码、PEM 私钥块、Cookie 和手机号进行脱敏。
func Redact(text string) string {
	if text == "" {
		return ""
	}
	s := StripANSI(text)
	s = StripPEMBlocks(s)
	s = urlCredRE.ReplaceAllString(s, "${1}***${2}")
	s = goMysqlDSNRE.ReplaceAllString(s, "${1}***${2}")
	s = authHeaderRE.ReplaceAllString(s, "${1}[REDACTED]")
	s = bearerRE.ReplaceAllString(s, "${1} [REDACTED]")
	s = jwtRE.ReplaceAllString(s, "[REDACTED_JWT]")
	s = tokenPrefixRE.ReplaceAllString(s, "[REDACTED_TOKEN]")
	s = cookieHeaderRE.ReplaceAllString(s, "${1}[REDACTED]")
	s = querySecretRE.ReplaceAllString(s, "${1}***")
	s = cliPassFlagRE.ReplaceAllString(s, "${1}***")
	s = redisAuthFlagRE.ReplaceAllString(s, "${1}***")
	s = dockerLogPipeRE.ReplaceAllString(s, "${1}***${5}")
	s = dockerLogFlagRE.ReplaceAllString(s, "${1}***")
	s = secretKVRE.ReplaceAllString(s, "${1}***")
	s = mobileRE.ReplaceAllString(s, "${1}****${2}")
	return s
}

// TruncateRunes 按 Unicode 字符数截断文本，超出时附加省略号。
func TruncateRunes(s string, maxLen int) string {
	if maxLen <= 0 {
		return ""
	}
	if len(s) <= maxLen {
		return s
	}
	r := []rune(s)
	if len(r) <= maxLen {
		return s
	}
	return string(r[:maxLen]) + "…"
}

// TruncateUTF8 按 maxBytes 截断文本，避免拆断多字节 UTF-8 字符，且保证结果长度不超过 maxBytes。
func TruncateUTF8(text string, maxBytes int) string {
	if maxBytes <= 0 {
		return ""
	}
	if len(text) <= maxBytes {
		return text
	}
	const marker = "\n...[已截断]"
	limit := maxBytes - len(marker)
	if limit <= 0 {
		limit = maxBytes
		for limit > 0 && !utf8.RuneStart(text[limit]) {
			limit--
		}
		return text[:limit]
	}
	for limit > 0 && !utf8.RuneStart(text[limit]) {
		limit--
	}
	return text[:limit] + marker
}
