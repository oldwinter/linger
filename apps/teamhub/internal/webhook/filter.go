package webhook

import (
	"bytes"
	"encoding/json"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	maxWhereRules       = 32
	maxPickPaths        = 64
	maxPathDepth        = 8
	maxPathLength       = 128
	maxSubjectRunes     = 256
	maxWhereValuesLen   = 64
	maxWhereValueRunes  = 512
	maxPayloadJSONDepth = 64
)

var pathSegmentPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// NormalizeFilterConfig validates and canonicalizes a webhook endpoint's
// declarative where/pick/subject_from configuration.
func NormalizeFilterConfig(cfg FilterConfig) (FilterConfig, error) {
	if len(cfg.Where) > maxWhereRules || len(cfg.Pick) > maxPickPaths {
		return FilterConfig{}, ErrInvalid
	}
	out := FilterConfig{}
	if len(cfg.Where) > 0 {
		out.Where = make([]WhereRule, 0, len(cfg.Where))
		for _, rule := range cfg.Where {
			path, err := normalizeFilterPath(rule.Path)
			if err != nil {
				return FilterConfig{}, err
			}
			op, err := normalizeWhereOp(rule.Op)
			if err != nil {
				return FilterConfig{}, err
			}
			normalized := WhereRule{Path: path, Op: op}
			switch op {
			case "exists", "not_exists":
				if rule.Value != nil || len(rule.Values) > 0 {
					return FilterConfig{}, ErrInvalid
				}
			case "in":
				if rule.Value != nil || len(rule.Values) == 0 || len(rule.Values) > maxWhereValuesLen {
					return FilterConfig{}, ErrInvalid
				}
				vals := make([]any, 0, len(rule.Values))
				for _, item := range rule.Values {
					if !validWhereScalar(item) {
						return FilterConfig{}, ErrInvalid
					}
					vals = append(vals, item)
				}
				normalized.Values = vals
			case "eq", "neq", "contains":
				if rule.Value == nil || len(rule.Values) > 0 || !validWhereScalar(rule.Value) {
					return FilterConfig{}, ErrInvalid
				}
				normalized.Value = rule.Value
			}
			out.Where = append(out.Where, normalized)
		}
	}
	if len(cfg.Pick) > 0 {
		out.Pick = make([]string, 0, len(cfg.Pick))
		for _, rawPath := range cfg.Pick {
			path, err := normalizeFilterPath(rawPath)
			if err != nil {
				return FilterConfig{}, err
			}
			if !slices.Contains(out.Pick, path) {
				out.Pick = append(out.Pick, path)
			}
		}
	}
	if strings.TrimSpace(cfg.SubjectFrom) != "" {
		path, err := normalizeFilterPath(cfg.SubjectFrom)
		if err != nil {
			return FilterConfig{}, err
		}
		out.SubjectFrom = path
	}
	return out, nil
}

func normalizeFilterPath(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > maxPathLength {
		return "", ErrInvalid
	}
	segments := strings.Split(trimmed, ".")
	if len(segments) == 0 || len(segments) > maxPathDepth {
		return "", ErrInvalid
	}
	for _, seg := range segments {
		if !pathSegmentPattern.MatchString(seg) {
			return "", ErrInvalid
		}
	}
	return strings.Join(segments, "."), nil
}

func normalizeWhereOp(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "eq", "=":
		return "eq", nil
	case "neq", "!=":
		return "neq", nil
	case "in":
		return "in", nil
	case "contains":
		return "contains", nil
	case "exists":
		return "exists", nil
	case "not_exists", "!exists":
		return "not_exists", nil
	default:
		return "", ErrInvalid
	}
}

// LookupPath traverses a decoded JSON object using a dot-separated path.
// Numeric path segments also index into JSON arrays.
func LookupPath(doc map[string]any, path string) (any, bool) {
	if doc == nil || path == "" || len(path) > maxPathLength {
		return nil, false
	}
	segments := strings.Split(path, ".")
	if len(segments) > maxPathDepth {
		return nil, false
	}
	var current any = doc
	for _, segment := range segments {
		if segment == "" {
			return nil, false
		}
		switch node := current.(type) {
		case map[string]any:
			next, ok := node[segment]
			if !ok {
				return nil, false
			}
			current = next
		case []any:
			idx, err := strconv.Atoi(segment)
			if err != nil || idx < 0 || idx >= len(node) {
				return nil, false
			}
			current = node[idx]
		default:
			return nil, false
		}
	}
	return current, true
}

// MatchWhere reports whether doc satisfies every rule in rules (logical AND).
func MatchWhere(doc map[string]any, rules []WhereRule) bool {
	for _, rule := range rules {
		if ok, _ := evalWhereRule(doc, rule); !ok {
			return false
		}
	}
	return true
}

// EvaluateWhere evaluates every rule in rules against doc using the exact same
// semantics as MatchWhere and returns the full list of failing rules with safe,
// concise explanations.
func EvaluateWhere(doc map[string]any, rules []WhereRule) (bool, []WhereRuleFailure) {
	failures := make([]WhereRuleFailure, 0)
	for index, rule := range rules {
		if ok, reason := evalWhereRule(doc, rule); !ok {
			failures = append(failures, WhereRuleFailure{
				RuleIndex: index,
				Path:      rule.Path,
				Op:        rule.Op,
				Reason:    reason,
			})
		}
	}
	return len(failures) == 0, failures
}

func evalWhereRule(doc map[string]any, rule WhereRule) (bool, string) {
	val, found := LookupPath(doc, rule.Path)
	switch rule.Op {
	case "exists":
		if !found {
			return false, "path not found"
		}
		if val == nil {
			return false, "value is null"
		}
		return true, ""
	case "not_exists":
		if found && val != nil {
			return false, "path exists with non-null value"
		}
		return true, ""
	case "eq":
		if !found {
			return false, "path not found"
		}
		if !scalarEqual(val, rule.Value) {
			return false, "value did not equal expected rule value"
		}
		return true, ""
	case "neq":
		if found && scalarEqual(val, rule.Value) {
			return false, "value matched excluded rule value"
		}
		return true, ""
	case "in":
		if !found {
			return false, "path not found"
		}
		if !slices.ContainsFunc(rule.Values, func(candidate any) bool {
			return scalarEqual(val, candidate)
		}) {
			return false, "value not in allowed set"
		}
		return true, ""
	case "contains":
		if !found {
			return false, "path not found"
		}
		if !valueContains(val, rule.Value) {
			return false, "value did not contain expected substring or element"
		}
		return true, ""
	default:
		return false, "unsupported operator"
	}
}

// DecodeCheckPayload decodes a dry-run sample JSON object after enforcing the
// strict size cap and JSON nesting depth guard.
func DecodeCheckPayload(raw []byte) (map[string]any, error) {
	if len(raw) > MaxCheckPayloadBytes {
		return nil, ErrPayloadTooLarge
	}
	return decodeWebhookObject(raw)
}

// ExpandPickedSummary reconstructs nested object paths from flattened dot-path
// keys produced by ApplyPick so stored delivery payload_summary maps can be
// replayed faithfully through LookupPath, EvaluateWhere, ApplyPick, and
// ExtractSubject.
func ExpandPickedSummary(summary map[string]any) map[string]any {
	if len(summary) == 0 {
		return map[string]any{}
	}
	expanded := make(map[string]any, len(summary))
	for k, v := range summary {
		if !strings.Contains(k, ".") {
			expanded[k] = v
		}
	}
	for k, v := range summary {
		if !strings.Contains(k, ".") {
			continue
		}
		segments := strings.Split(k, ".")
		if len(segments) > maxPathDepth {
			continue
		}
		valid := true
		for _, seg := range segments {
			if !pathSegmentPattern.MatchString(seg) {
				valid = false
				break
			}
		}
		if !valid {
			continue
		}
		cursor := expanded
		for i := 0; i < len(segments)-1; i++ {
			seg := segments[i]
			existing, ok := cursor[seg]
			if ok {
				nested, isMap := existing.(map[string]any)
				if !isMap {
					cursor = nil
					break
				}
				cursor = nested
				continue
			}
			child := make(map[string]any)
			cursor[seg] = child
			cursor = child
		}
		if cursor != nil {
			cursor[segments[len(segments)-1]] = v
		}
	}
	return expanded
}

// EvaluateFilterCheck dry-runs filters against doc using the real where, pick,
// and subject_from evaluation engine without side effects.
func EvaluateFilterCheck(doc map[string]any, filters FilterConfig) (bool, []WhereRuleFailure, string, map[string]any) {
	matched, failures := EvaluateWhere(doc, filters.Where)
	subject := ExtractSubject(doc, filters.SubjectFrom)
	preview := ApplyPick(doc, filters.Pick)
	return matched, failures, subject, preview
}

// ApplyPick projects doc to the requested dot-separated paths when paths is
// non-empty, or returns a bounded copy of doc otherwise. The returned map's
// JSON encoding is bounded to MaxPayloadSummaryBytes.
func ApplyPick(doc map[string]any, paths []string) map[string]any {
	if doc == nil {
		return map[string]any{}
	}
	var result map[string]any
	if len(paths) > 0 {
		result = make(map[string]any, len(paths))
		for _, path := range paths {
			if val, ok := LookupPath(doc, path); ok {
				result[path] = trimValue(val, 0)
			}
		}
	} else {
		result = trimMap(doc, 0)
	}
	return boundSummaryMap(result, MaxPayloadSummaryBytes)
}

// ExtractSubject reads subjectFrom from doc and returns a canonical folding
// subject token, or empty string when absent or non-scalar.
func ExtractSubject(doc map[string]any, subjectFrom string) string {
	if strings.TrimSpace(subjectFrom) == "" || doc == nil {
		return ""
	}
	val, ok := LookupPath(doc, subjectFrom)
	if !ok || val == nil {
		return ""
	}
	raw := scalarToString(val)
	if raw == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(len(raw))
	count := 0
	for _, r := range strings.TrimSpace(raw) {
		if unicode.IsControl(r) {
			continue
		}
		if unicode.IsSpace(r) {
			b.WriteByte('-')
		} else {
			b.WriteRune(r)
		}
		count++
		if count >= maxSubjectRunes {
			break
		}
	}
	return strings.Trim(b.String(), "-")
}

func scalarEqual(a, b any) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	if af, aok := asFloat(a); aok {
		if bf, bok := asFloat(b); bok {
			return math.Abs(af-bf) < 1e-9
		}
		return false
	}
	if ab, aok := a.(bool); aok {
		bb, bok := b.(bool)
		return bok && ab == bb
	}
	if as, aok := a.(string); aok {
		bs, bok := b.(string)
		return bok && as == bs
	}
	// Fail closed for non-scalar objects/arrays to avoid expensive fmt.Sprint
	// formatting DoS and string-collision type confusion.
	return false
}

func validWhereScalar(v any) bool {
	switch x := v.(type) {
	case string:
		return utf8.ValidString(x) && !strings.ContainsRune(x, '\x00') && utf8.RuneCountInString(x) <= maxWhereValueRunes
	case bool:
		return true
	default:
		_, ok := asFloat(v)
		return ok
	}
}

func valueContains(target, needle any) bool {
	if needle == nil || target == nil {
		return false
	}
	switch v := target.(type) {
	case string:
		ns, ok := needle.(string)
		return ok && strings.Contains(v, ns)
	case []any:
		for _, elem := range v {
			if scalarEqual(elem, needle) {
				return true
			}
		}
		return false
	default:
		return false
	}
}

func asFloat(v any) (float64, bool) {
	var f float64
	switch n := v.(type) {
	case float64:
		f = n
	case float32:
		f = float64(n)
	case int:
		f = float64(n)
	case int64:
		f = float64(n)
	case int32:
		f = float64(n)
	case json.Number:
		parsed, err := n.Float64()
		if err != nil {
			return 0, false
		}
		f = parsed
	default:
		return 0, false
	}
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return 0, false
	}
	return f, true
}

func scalarToString(v any) string {
	switch x := v.(type) {
	case string:
		return strings.TrimSpace(x)
	case bool:
		return strconv.FormatBool(x)
	case float64:
		if math.Trunc(x) == x && !math.IsInf(x, 0) && !math.IsNaN(x) {
			return strconv.FormatInt(int64(x), 10)
		}
		return strconv.FormatFloat(x, 'f', -1, 64)
	case int:
		return strconv.Itoa(x)
	case int64:
		return strconv.FormatInt(x, 10)
	case json.Number:
		return x.String()
	default:
		return ""
	}
}

func trimMap(m map[string]any, depth int) map[string]any {
	if depth >= 4 {
		return map[string]any{"_truncated": true}
	}
	out := make(map[string]any, min(len(m), 32))
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	for i, k := range keys {
		if i >= 32 {
			out["_omitted_keys"] = len(keys) - i
			break
		}
		cleanKey := strings.ReplaceAll(k, "\x00", "")
		out[cleanKey] = trimValue(m[k], depth+1)
	}
	return out
}

func trimValue(v any, depth int) any {
	switch x := v.(type) {
	case string:
		const maxStr = 512
		cleaned := strings.ReplaceAll(x, "\x00", "")
		runes := []rune(cleaned)
		if len(runes) > maxStr {
			return string(runes[:maxStr]) + "..."
		}
		return cleaned
	case map[string]any:
		return trimMap(x, depth)
	case []any:
		if depth >= 4 {
			return []any{"[truncated]"}
		}
		limit := min(len(x), 16)
		arr := make([]any, 0, limit)
		for i := 0; i < limit; i++ {
			arr = append(arr, trimValue(x[i], depth+1))
		}
		return arr
	default:
		return v
	}
}

func boundSummaryMap(m map[string]any, maxBytes int) map[string]any {
	if maxBytes <= 0 {
		return map[string]any{}
	}
	if encoded, err := json.Marshal(m); err == nil && len(encoded) <= maxBytes {
		return m
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	budget := max(maxBytes-64, 0)
	bounded := make(map[string]any, len(keys))
	for _, k := range keys {
		bounded[k] = m[k]
		encoded, err := json.Marshal(bounded)
		if err != nil || len(encoded) > budget {
			delete(bounded, k)
			bounded["_truncated"] = true
			break
		}
	}
	if encoded, err := json.Marshal(bounded); err != nil || len(encoded) > maxBytes {
		return map[string]any{}
	}
	return bounded
}

// decodeWebhookObject decodes a top-level JSON object after enforcing a strict
// maximum nesting depth in O(n) to prevent deeply nested JSON stack/CPU DoS.
func decodeWebhookObject(raw []byte) (map[string]any, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, ErrPayloadInvalid
	}
	if !withinJSONDepth(trimmed, maxPayloadJSONDepth) {
		return nil, ErrPayloadInvalid
	}
	var doc map[string]any
	if err := json.Unmarshal(trimmed, &doc); err != nil || doc == nil {
		return nil, ErrPayloadInvalid
	}
	return doc, nil
}

func withinJSONDepth(raw []byte, maxDepth int) bool {
	depth := 0
	inString := false
	escaped := false
	for _, b := range raw {
		if inString {
			if escaped {
				escaped = false
				continue
			}
			if b == '\\' {
				escaped = true
			} else if b == '"' {
				inString = false
			}
			continue
		}
		switch b {
		case '"':
			inString = true
		case '{', '[':
			depth++
			if depth > maxDepth {
				return false
			}
		case '}', ']':
			depth--
			if depth < 0 {
				return false
			}
		}
	}
	return !inString && depth == 0
}
