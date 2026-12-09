//go:build corebridge

package i18n

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"math"
	"strconv"
	"strings"
	"time"
)

var pureCatalogs map[string]map[string]string

func initCatalogBackend() {
	pureCatalogs = make(map[string]map[string]string, 2)
	for _, lang := range []string{LocaleEN, LocaleZhHans} {
		raw, err := fs.ReadFile(localesFS, "locales/"+lang+".json")
		if err != nil {
			panic(err)
		}
		var m map[string]string
		if err := json.Unmarshal(raw, &m); err != nil {
			panic(err)
		}
		pureCatalogs[lang] = m
	}
}

func hasCatalogMessage(locale, key string) bool {
	m, ok := pureCatalogs[locale]
	if !ok {
		return false
	}
	_, exists := m[key]
	return exists
}

func formatCatalog(locale, key string, args map[string]any) string {
	tmpl, ok := pureCatalogs[locale][key]
	if !ok {
		tmpl, ok = pureCatalogs[LocaleEN][key]
		if !ok {
			return key
		}
	}
	if len(args) == 0 && !strings.ContainsAny(tmpl, "{") {
		return tmpl
	}
	out, err := renderICUMessage(locale, tmpl, args, "")
	if err != nil {
		return tmpl
	}
	return out
}

func validateICUMessage(tmpl string) error {
	_, err := renderICUMessage(LocaleEN, tmpl, nil, "")
	return err
}

func renderICUMessage(locale, tmpl string, args map[string]any, poundValue string) (string, error) {
	var b strings.Builder
	b.Grow(len(tmpl))
	i := 0
	for i < len(tmpl) {
		ch := tmpl[i]
		if ch == '\'' {
			if i+1 < len(tmpl) && tmpl[i+1] == '\'' {
				b.WriteByte('\'')
				i += 2
				continue
			}
			// ICU quoting applies only when immediately preceding syntax chars ('{', '}', '#').
			if i+1 < len(tmpl) && (tmpl[i+1] == '{' || tmpl[i+1] == '}' || (poundValue != "" && tmpl[i+1] == '#')) {
				i++
				for i < len(tmpl) {
					if tmpl[i] == '\'' {
						if i+1 < len(tmpl) && tmpl[i+1] == '\'' {
							b.WriteByte('\'')
							i += 2
							continue
						}
						i++
						break
					}
					b.WriteByte(tmpl[i])
					i++
				}
				continue
			}
			b.WriteByte('\'')
			i++
			continue
		}
		if ch == '#' && poundValue != "" {
			b.WriteString(poundValue)
			i++
			continue
		}
		if ch == '}' {
			return "", errors.New("i18n: unmatched closing brace")
		}
		if ch != '{' {
			b.WriteByte(ch)
			i++
			continue
		}
		end, err := findMatchingBrace(tmpl, i)
		if err != nil {
			return "", err
		}
		expr := tmpl[i+1 : end]
		rendered, err := evalICUExpr(locale, expr, args)
		if err != nil {
			return "", err
		}
		b.WriteString(rendered)
		i = end + 1
	}
	return b.String(), nil
}

func findMatchingBrace(s string, openIdx int) (int, error) {
	depth := 0
	for i := openIdx; i < len(s); i++ {
		switch s[i] {
		case '\'':
			if i+1 < len(s) && s[i+1] == '\'' {
				i++
				continue
			}
			// ICU single-quote escaping applies when immediately preceding '{', '}', or '#'.
			if i+1 < len(s) && (s[i+1] == '{' || s[i+1] == '}' || s[i+1] == '#') {
				i++
				for i < len(s) {
					if s[i] == '\'' {
						if i+1 < len(s) && s[i+1] == '\'' {
							i += 2
							continue
						}
						break
					}
					i++
				}
			}
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				return i, nil
			}
		}
	}
	return -1, errors.New("i18n: unclosed opening brace")
}

func evalICUExpr(locale, expr string, args map[string]any) (string, error) {
	comma := strings.IndexByte(expr, ',')
	if comma < 0 {
		name := strings.TrimSpace(expr)
		if name == "" {
			return "", errors.New("i18n: empty placeholder name")
		}
		if args == nil {
			return "{" + name + "}", nil
		}
		val, ok := args[name]
		if !ok || val == nil {
			return "", nil
		}
		return formatArgValue(val), nil
	}
	name := strings.TrimSpace(expr[:comma])
	rest := strings.TrimSpace(expr[comma+1:])
	comma2 := strings.IndexByte(rest, ',')
	if comma2 < 0 {
		return "", fmt.Errorf("i18n: malformed ICU expression %q", expr)
	}
	kind := strings.ToLower(strings.TrimSpace(rest[:comma2]))
	body := strings.TrimSpace(rest[comma2+1:])
	if kind != "plural" && kind != "select" {
		return "", fmt.Errorf("i18n: unsupported ICU format %q", kind)
	}
	branches, err := parseICUBranches(body)
	if err != nil {
		return "", err
	}
	if _, hasOther := branches["other"]; !hasOther {
		return "", fmt.Errorf("i18n: missing required 'other' branch in %q", expr)
	}
	if args == nil {
		// Validation pass: ensure every branch parses cleanly.
		for _, br := range branches {
			if _, err := renderICUMessage(locale, br, nil, "0"); err != nil {
				return "", err
			}
		}
		return "", nil
	}
	rawVal := args[name]
	if kind == "select" {
		key := formatArgValue(rawVal)
		chosen, ok := branches[key]
		if !ok {
			chosen = branches["other"]
		}
		return renderICUMessage(locale, chosen, args, "")
	}
	num, numText := toPluralNumber(rawVal)
	exactKey := "=" + numText
	chosen, ok := branches[exactKey]
	if !ok {
		cat := pluralCategory(locale, num)
		if c, exists := branches[cat]; exists {
			chosen = c
		} else {
			chosen = branches["other"]
		}
	}
	return renderICUMessage(locale, chosen, args, numText)
}

func parseICUBranches(body string) (map[string]string, error) {
	branches := map[string]string{}
	i := 0
	for i < len(body) {
		for i < len(body) && (body[i] == ' ' || body[i] == '\t' || body[i] == '\n' || body[i] == '\r') {
			i++
		}
		if i >= len(body) {
			break
		}
		start := i
		for i < len(body) && body[i] != '{' && body[i] != ' ' && body[i] != '\t' && body[i] != '\n' && body[i] != '\r' {
			i++
		}
		selector := body[start:i]
		for i < len(body) && (body[i] == ' ' || body[i] == '\t' || body[i] == '\n' || body[i] == '\r') {
			i++
		}
		if selector == "" || i >= len(body) || body[i] != '{' {
			return nil, fmt.Errorf("i18n: expected branch block after selector %q", selector)
		}
		end, err := findMatchingBrace(body, i)
		if err != nil {
			return nil, err
		}
		branches[selector] = body[i+1 : end]
		i = end + 1
	}
	return branches, nil
}

func pluralCategory(locale string, n float64) string {
	if locale == LocaleZhHans {
		return "other"
	}
	if n == 1 {
		return "one"
	}
	return "other"
}

func toPluralNumber(v any) (float64, string) {
	switch x := v.(type) {
	case int:
		return float64(x), strconv.Itoa(x)
	case int8:
		return float64(x), strconv.FormatInt(int64(x), 10)
	case int16:
		return float64(x), strconv.FormatInt(int64(x), 10)
	case int32:
		return float64(x), strconv.FormatInt(int64(x), 10)
	case int64:
		return float64(x), strconv.FormatInt(x, 10)
	case uint:
		return float64(x), strconv.FormatUint(uint64(x), 10)
	case uint32:
		return float64(x), strconv.FormatUint(uint64(x), 10)
	case uint64:
		return float64(x), strconv.FormatUint(x, 10)
	case float32:
		f := float64(x)
		if isExactInt64Float(f) {
			return f, strconv.FormatInt(int64(f), 10)
		}
		return f, strconv.FormatFloat(f, 'f', -1, 32)
	case float64:
		if isExactInt64Float(x) {
			return x, strconv.FormatInt(int64(x), 10)
		}
		return x, strconv.FormatFloat(x, 'f', -1, 64)
	case string:
		if iv, err := strconv.ParseInt(strings.TrimSpace(x), 10, 64); err == nil {
			return float64(iv), strconv.FormatInt(iv, 10)
		}
		if fv, err := strconv.ParseFloat(strings.TrimSpace(x), 64); err == nil {
			return fv, strings.TrimSpace(x)
		}
		return 0, x
	default:
		return 0, "0"
	}
}

func isExactInt64Float(f float64) bool {
	const (
		minInt64Float          = -9223372036854775808.0 // -2^63
		maxInt64FloatExclusive = 9223372036854775808.0  //  2^63
	)
	return !math.IsNaN(f) && !math.IsInf(f, 0) && f == math.Trunc(f) && f >= minInt64Float && f < maxInt64FloatExclusive
}

func formatArgValue(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case int:
		return strconv.Itoa(x)
	case int64:
		return strconv.FormatInt(x, 10)
	case int32:
		return strconv.FormatInt(int64(x), 10)
	case uint64:
		return strconv.FormatUint(x, 10)
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	case float32:
		return strconv.FormatFloat(float64(x), 'f', -1, 32)
	case bool:
		return strconv.FormatBool(x)
	default:
		return fmt.Sprint(x)
	}
}

func formatDateSkeleton(locale string, t time.Time, skeleton string) string {
	if locale == LocaleZhHans {
		switch skeleton {
		case "MMMdHm":
			return t.Format("1\u67082\u65e5 15:04")
		case "MMMd":
			return t.Format("1\u67082\u65e5")
		case "Hm":
			return t.Format("15:04")
		default:
			return t.Format("2006/1/2 15:04")
		}
	}
	switch skeleton {
	case "MMMdHm":
		return t.Format("Jan 2, 15:04")
	case "MMMd":
		return t.Format("Jan 2")
	case "Hm":
		return t.Format("15:04")
	default:
		return t.Format(time.RFC3339)
	}
}
