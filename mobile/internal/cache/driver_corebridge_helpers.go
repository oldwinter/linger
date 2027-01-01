package cache

import (
	"fmt"
	"sort"
	"strings"
)

func queryRetractedMessagesRows(tbl map[[2]string]struct{}) Rows {
	if len(tbl) == 0 {
		return Rows{}
	}
	keys := make([][2]string, 0, len(tbl))
	for k := range tbl {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		if keys[i][0] != keys[j][0] {
			return keys[i][0] < keys[j][0]
		}
		return keys[i][1] < keys[j][1]
	})
	vals := make([][]any, len(keys))
	for i, k := range keys {
		vals[i] = []any{k[0], k[1]}
	}
	return Rows{Values: vals}
}

func normalizeSQL(raw string) string {
	return strings.Join(strings.Fields(strings.TrimSpace(raw)), " ")
}

func extractQuotedAfter(s, prefix string) string {
	idx := strings.Index(s, prefix)
	if idx < 0 {
		return ""
	}
	rest := s[idx+len(prefix):]
	end := strings.IndexByte(rest, '\'')
	if end < 0 {
		return rest
	}
	return rest[:end]
}

func asString(args []any, i int) string {
	if i >= len(args) || args[i] == nil {
		return ""
	}
	if s, ok := args[i].(string); ok {
		return s
	}
	return fmt.Sprint(args[i])
}

func optionalStringArg(args []any, i int) string {
	if i >= len(args) {
		return ""
	}
	return asString(args, i)
}

func asInt64(args []any, i int) int64 {
	if i >= len(args) || args[i] == nil {
		return 0
	}
	switch v := args[i].(type) {
	case int64:
		return v
	case int:
		return int64(v)
	case int32:
		return int64(v)
	case float64:
		return int64(v)
	default:
		return 0
	}
}

func asFloat64(args []any, i int) float64 {
	if i >= len(args) || args[i] == nil {
		return 0
	}
	switch v := args[i].(type) {
	case float64:
		return v
	case float32:
		return float64(v)
	case int64:
		return float64(v)
	case int:
		return float64(v)
	default:
		return 0
	}
}
