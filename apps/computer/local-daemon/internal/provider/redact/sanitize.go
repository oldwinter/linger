// Package redact removes credentials at diagnostic and tool-input boundaries.
package redact

import (
	"sort"
	"strings"
	"unicode/utf8"
)

const hidden = "[REDACTED]"
const depthLimitPlaceholder = "[REDACTED DEPTH LIMIT]"

// InputMap copies JSON-shaped inputs. Secret field names are significant even
// when a value has no recognizable token prefix. No input container is mutated.
func InputMap(input map[string]any) map[string]any {
	if input == nil {
		return nil
	}
	return copyValue(input, 0).(map[string]any)
}

func copyValue(value any, level int) any {
	if level == 32 {
		return depthLimitPlaceholder
	}
	switch value := value.(type) {
	case string:
		return Text(value)
	case map[string]any:
		if value == nil {
			return map[string]any(nil)
		}
		out := make(map[string]any, len(value))
		for key, item := range value {
			if credentialName(key) {
				out[key] = hideValue(item)
			} else {
				out[key] = copyValue(item, level+1)
			}
		}
		return out
	case map[string]string:
		if value == nil {
			return map[string]string(nil)
		}
		out := make(map[string]string, len(value))
		for key, item := range value {
			if credentialName(key) {
				out[key] = hideValue(item).(string)
			} else {
				out[key] = Text(item)
			}
		}
		return out
	case []any:
		if value == nil {
			return []any(nil)
		}
		out := make([]any, len(value))
		for i := range value {
			out[i] = copyValue(value[i], level+1)
		}
		return out
	case []string:
		if value == nil {
			return []string(nil)
		}
		out := make([]string, len(value))
		for i := range value {
			out[i] = Text(value[i])
		}
		return out
	default:
		return value
	}
}

func hideValue(value any) any {
	if s, ok := value.(string); ok {
		if s == "" {
			return ""
		}
		if strings.HasPrefix(s, "[REDACTED") && strings.IndexByte(s, ']') == len(s)-1 {
			return s
		}
		if safe := Text(s); strings.HasPrefix(safe, "[REDACTED") && strings.IndexByte(safe, ']') == len(safe)-1 {
			return safe
		}
	}
	return hidden
}

func credentialName(name string) bool {
	name = strings.ToLower(strings.NewReplacer("-", "_", ".", "_").Replace(name))
	switch name {
	case "auth", "authorization", "proxy_authorization", "cookie", "set_cookie", "password", "passwd", "secret", "token", "credentials", "credential", "database_url", "db_url", "redis_url", "private_key", "gateway_key", "magpie_key", "caller_key", "callerkey", "totp_secret", "totp_input", "totp_code", "vault_master_key", "master_key_base64":
		return true
	}
	name = "_" + name
	for _, suffix := range []string{"_api_key", "_apikey", "_secret", "_secret_key", "_secret_access_key", "_access_key", "_token", "_pass", "_passwd", "_password", "_private_key", "_gateway_key", "_magpie_key", "_caller_key", "_callerkey", "_totp_secret", "_master_key"} {
		if strings.HasSuffix(name, suffix) {
			return true
		}
	}
	return false
}

type removal struct {
	start, end int
	label      string
}

// Match the delimiter itself, even when a diff marker precedes the footer.
// An incomplete key must stay hidden through the end of the input.
func privateKeyEnd(s string) int {
	const begin = "-----BEGIN "
	if len(s) < len(begin) || !strings.EqualFold(s[:len(begin)], begin) {
		return 0
	}
	kind, body, found := strings.Cut(s[len(begin):], "-----")
	if !found || strings.ContainsAny(kind, "\r\n") {
		return 0
	}
	kind = strings.ToUpper(kind)
	if !strings.HasSuffix(kind, "PRIVATE KEY") && !strings.HasSuffix(kind, "PRIVATE KEY BLOCK") {
		return 0
	}
	footer := "-----END " + kind + "-----"
	for len(body) >= len(footer) {
		at := strings.Index(body, "-----")
		if at < 0 {
			break
		}
		body = body[at:]
		if len(body) >= len(footer) && strings.EqualFold(body[:len(footer)], footer) {
			return len(s) - len(body) + len(footer)
		}
		body = body[1:]
	}
	return len(s)
}

func escapedQuote(s string, at int) bool {
	return at+1 < len(s) && s[at] == '\\' && (s[at+1] == '"' || s[at+1] == '\'')
}

// In JSON embedded in a string, a closing quote has one backslash and
// an embedded quote has three. A literal backslash adds four more.
func quotedValue(s string, at int) (int, int) {
	escaped := s[at] == '\\'
	if escaped {
		at++
	}
	quote := s[at]
	at++
	slashes := 0
	for end := at; end < len(s); end++ {
		if s[end] == '\\' {
			slashes++
			continue
		}
		if s[end] == quote {
			if escaped && slashes%4 == 1 {
				return at, end - 1
			}
			if !escaped && slashes%2 == 0 {
				return at, end
			}
		}
		slashes = 0
	}
	return at, len(s)
}

// Text finds spans in the original input before replacing any of them, so
// replacement markers cannot be reinterpreted as credentials. Paths stay usable.
func Text(input string) string {
	var spans []removal
	for i := 0; i < len(input); {
		if input[i] == '-' {
			if n := privateKeyEnd(input[i:]); n > 0 {
				spans = append(spans, removal{i, i + n, "[REDACTED PRIVATE KEY]"})
				i += n
				continue
			}
		}
		// Keep the unified diff marker outside the next word or key block.
		if (i == 0 || input[i-1] == '\n') && (input[i] == '-' || input[i] == '+') {
			i++
			continue
		}
		if !word(input[i]) {
			// Redact loopback proxy capability prefix paths ("/p/<hex>/" or trailing "/p/<hex>").
			if strings.HasPrefix(input[i:], "/p/") {
				if hexStart, hexEnd, ok := matchCapabilityPrefixHex(input, i+3); ok {
					spans = append(spans, removal{hexStart, hexEnd, hidden})
					i = hexEnd
					continue
				}
			}
			i++
			continue
		}
		start := i
		for i < len(input) && word(input[i]) {
			i++
		}
		atom := input[start:i]
		if label := tokenLabel(atom); label != "" {
			spans = append(spans, removal{start, start + len(strings.TrimRight(atom, ".")), label})
		}
		if strings.EqualFold(atom, "Bearer") || strings.EqualFold(atom, "Basic") {
			at := skipSpace(input, i)
			end := valueEnd(input, at)
			if at > i && end > at && !strings.HasPrefix(input[at:], hidden) {
				spans = append(spans, removal{at, end, hidden})
			}
		}
		// Parse named assignments in JSON, shell output and HTTP headers.
		if credentialName(atom) {
			at := skipSpace(input, i)
			if escapedQuote(input, at) {
				at += 2
			} else if start > 0 && (input[start-1] == '"' || input[start-1] == '\'') && at < len(input) && input[at] == input[start-1] {
				at++
			}
			at = skipSpace(input, at)
			if at < len(input) && input[at] == ']' {
				at = skipSpace(input, at+1)
			}
			if at < len(input) && (input[at] == ':' || input[at] == '=') {
				at = skipSpace(input, at+1)
				end := valueEnd(input, at)
				if at < len(input) && (input[at] == '"' || input[at] == '\'' || escapedQuote(input, at)) {
					at, end = quotedValue(input, at)
				} else if strings.EqualFold(atom, "authorization") || strings.EqualFold(atom, "proxy-authorization") || strings.EqualFold(atom, "proxy_authorization") || strings.EqualFold(atom, "cookie") || strings.EqualFold(atom, "set-cookie") {
					var enclosing byte
					if start > 0 && (input[start-1] == '\'' || input[start-1] == '"') {
						enclosing = input[start-1]
					}
					end = at
					for end < len(input) && input[end] != '\n' && input[end] != '\r' && (enclosing == 0 || input[end] != enclosing) {
						end++
					}
				}
				if end > at && !strings.HasPrefix(input[at:], "[REDACTED") {
					spans = append(spans, removal{at, end, hidden})
				}
			}
		}
		// URL userinfo is sensitive for every scheme, including HTTP proxies.
		if strings.HasPrefix(input[i:], "://") {
			at := i + 3
			end := at
			for end < len(input) && !strings.ContainsRune("/\r\n\t ?#\"'<>}", rune(input[end])) {
				end++
			}
			if separator := strings.LastIndexByte(input[at:end], '@'); separator > 0 {
				spans = append(spans, removal{at, at + separator, hidden})
			}
			// Redact otpauth:// provisioning URI secret parameters completely.
			if strings.EqualFold(atom, "otpauth") {
				uriEnd := end
				for uriEnd < len(input) && !strings.ContainsRune(" \t\r\n\"'<>)}", rune(input[uriEnd])) {
					uriEnd++
				}
				if uriEnd > at {
					spans = append(spans, removal{start, uriEnd, "[REDACTED TOTP URI]"})
					i = uriEnd
					continue
				}
			}
		}
	}
	if len(spans) == 0 {
		return input
	}
	sort.Slice(spans, func(i, j int) bool {
		if spans[i].start == spans[j].start {
			return spans[i].end > spans[j].end
		}
		return spans[i].start < spans[j].start
	})
	var out strings.Builder
	previous := 0
	for i := 0; i < len(spans); i++ {
		span := spans[i]
		for i+1 < len(spans) && spans[i+1].start < span.end {
			i++
			if spans[i].end > span.end {
				span.end = spans[i].end
			}
		}
		out.WriteString(input[previous:span.start])
		out.WriteString(span.label)
		previous = span.end
	}
	out.WriteString(input[previous:])
	return out.String()
}

func isHexByte(c byte) bool {
	return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
}

func isCapabilityTokenContByte(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-'
}

// matchCapabilityPrefixHex matches a hex capability token immediately after
// "/p/" with at least 16 contiguous hex characters not followed by [A-Za-z0-9_-]
// (so escaped quotes '\\', backticks '`', '&', '.', '/', EOF, etc. all terminate
// the token cleanly). Idempotent once replaced with "[REDACTED]".
func matchCapabilityPrefixHex(s string, start int) (int, int, bool) {
	end := start
	for end < len(s) && isHexByte(s[end]) {
		end++
	}
	if end-start < 16 {
		return 0, 0, false
	}
	if end < len(s) && isCapabilityTokenContByte(s[end]) {
		return 0, 0, false
	}
	return start, end, true
}

func word(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '-' || c == '.'
}
func skipSpace(s string, at int) int {
	for at < len(s) && (s[at] == ' ' || s[at] == '\t') {
		at++
	}
	return at
}
func valueEnd(s string, at int) int {
	for at < len(s) && !strings.ContainsRune(" \t\r\n,;\"'<>)}]", rune(s[at])) {
		at++
	}
	return at
}

func tokenLabel(token string) string {
	token = strings.TrimRight(token, ".")
	if (strings.HasPrefix(token, "sk-") || strings.HasPrefix(token, "pk-") || strings.HasPrefix(token, "rk-")) && len(token) >= 19 {
		return "[REDACTED API KEY]"
	}
	if (strings.HasPrefix(token, "AKIA") || strings.HasPrefix(token, "ASIA")) && len(token) == 20 {
		return "[REDACTED AWS KEY]"
	}
	if strings.HasPrefix(token, "AIza") && len(token) == 39 {
		return "[REDACTED GOOGLE API KEY]"
	}
	if strings.HasPrefix(token, "github_pat_") && len(token) >= 24 {
		return "[REDACTED GITHUB TOKEN]"
	}
	for _, prefix := range []string{"ghp_", "gho_", "ghu_", "ghs_", "ghr_"} {
		if strings.HasPrefix(token, prefix) && len(token) >= 24 {
			return "[REDACTED GITHUB TOKEN]"
		}
	}
	if strings.HasPrefix(token, "glpat-") && len(token) >= 26 {
		return "[REDACTED GITLAB TOKEN]"
	}
	for _, prefix := range []string{"xoxb-", "xoxp-", "xoxo-", "xoxr-", "xoxa-", "xoxs-", "xoxe-", "xapp-"} {
		if strings.HasPrefix(token, prefix) && len(token) >= 15 {
			return "[REDACTED SLACK TOKEN]"
		}
	}
	if (strings.HasPrefix(token, "sk_live_") || strings.HasPrefix(token, "rk_live_") || strings.HasPrefix(token, "whsec_")) && len(token) >= 24 {
		return "[REDACTED STRIPE KEY]"
	}
	if (strings.HasPrefix(token, "hf_") || strings.HasPrefix(token, "npm_")) && len(token) >= 20 {
		return "[REDACTED API KEY]"
	}
	if parts := strings.Split(token, "."); len(parts) == 3 && strings.HasPrefix(parts[0], "ey") && len(parts[0]) >= 12 && len(parts[1]) >= 10 && len(parts[2]) >= 10 {
		return "[REDACTED JWT]"
	}
	return ""
}

// Tail trims trailing whitespace and bounds text to at most maxBytes from the
// end on a valid UTF-8 line boundary.
func Tail(text string, maxBytes int) string {
	text = strings.TrimRight(text, " \t\r\n")
	if maxBytes <= 0 || len(text) <= maxBytes {
		return text
	}
	cut := len(text) - maxBytes
	for cut < len(text) && !utf8.RuneStart(text[cut]) {
		cut++
	}
	if newline := strings.IndexByte(text[cut:], '\n'); newline >= 0 && newline < len(text)-cut-1 {
		cut += newline + 1
	}
	return text[cut:]
}
