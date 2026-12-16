package cache

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"maps"
	"reflect"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func compileCachePatterns(exprs ...string) []*regexp.Regexp {
	out := make([]*regexp.Regexp, 0, len(exprs))
	for _, expr := range exprs {
		out = append(out, regexp.MustCompile(expr))
	}
	return out
}

var (
	cacheSensitiveValuePatterns = compileCachePatterns(
		// PEM full and truncated private key blocks (TeamHub agentruntimestate parity).
		`(?is)-----begin [a-z0-9 -]*private key(?: block)?-----`+
			`[\s\S]*?(?:-----end [a-z0-9 -]*private key(?: block)?-----|$)`,
		`(?im)(?:[A-Za-z0-9+/=_-]{16,}[ \t]*\r?\n)*`+
			`(?:^[ \t]*[A-Za-z0-9+/=_-]{4,}[ \t]*\r?\n)*`+
			`[ \t]*-----end [a-z0-9 -]*private key(?: block)?-----`,
		// Webhook ingest URLs, raw IDs, and signing secrets.
		`(?i)/(?:hooks/v1|webhooks|ingest)/[^\s"'`+"`"+`<>)}\]]+`,
		`(?i)hooks\.slack\.com/[^\s"'`+"`"+`<>)}\]]+`,
		`(?i)\bwhsec_[A-Za-z0-9+/=_-]{6,}`,
		`(?i)\bwh_[A-Za-z0-9_-]{8,}\b`,
		// Bearer tokens and JWTs.
		`(?i)\bbearer[ \t]+[A-Za-z0-9._~+/=-]{8,}`,
		`(?i)\bbearer-[A-Za-z0-9._~+/=-]+`,
		`\beyJ[A-Za-z0-9_-]{10,}\.`+`[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?\b`,
		// Cloud, GitHub, Slack, Google, OpenAI/Anthropic/Stripe, Linear, and TeamHub tokens.
		`(?i)\bakia[a-z0-9_-]{8,}`,
		`(?i)\b(?:asia|abia|acca)[a-z0-9]{16}\b`,
		`(?i)\b(?:github_pat_[a-z0-9_]{6,}|`+`(?:ghp|gho|ghu|ghs|ghr)_[a-z0-9_]{6,})`,
		`(?i)\bxox[abprsec]-[a-z0-9-]{8,}\b`,
		`(?i)\bxapp-[0-9]+-[a-z0-9-]{10,}\b`,
		`\bAIza[0-9A-Za-z_-]{20,}\b`,
		`(?i)\bsk-(?:proj-|ant-|live-|test-)?[a-z0-9_-]{8,}`,
		`(?i)\b(?:sk|rk)_(?:live|test)_[a-z0-9_]{6,}`,
		`(?i)\blin_api_[A-Za-z0-9_-]{8,}`,
		`(?i)\bth_(?:agent|run|sess|usr|api|pat)_[A-Za-z0-9._-]{12,}\b`,
	)
	cacheBasicAuthPattern         = regexp.MustCompile(`(?i)\bbasic[ \t]+([A-Za-z0-9+/]{6,}={0,2})`)
	cacheSafeGitHubWaitKeyPattern = regexp.MustCompile(`(?i)^[a-z0-9._-]+/[a-z0-9._-]+#(?:run:)?[1-9][0-9]*$`)
	cacheSafeLinearWaitKeyPattern = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9]{0,15}-[1-9][0-9]*$`)
)

func isEncodedBasicCredential(token string) bool {
	var decoded []byte
	var err error
	if strings.Contains(token, "=") || len(token)%4 == 0 {
		decoded, err = base64.StdEncoding.DecodeString(token)
	} else {
		decoded, err = base64.RawStdEncoding.DecodeString(token)
	}
	if err != nil || len(decoded) < 3 || !utf8.Valid(decoded) || !bytes.Contains(decoded, []byte(":")) {
		return false
	}
	for _, r := range string(decoded) {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

func hasSensitiveCacheText(raw string) bool {
	if raw == "" {
		return false
	}
	for _, pat := range cacheSensitiveValuePatterns {
		if pat.MatchString(raw) {
			return true
		}
	}
	for _, m := range cacheBasicAuthPattern.FindAllStringSubmatch(raw, -1) {
		if len(m) >= 2 && isEncodedBasicCredential(m[1]) {
			return true
		}
	}
	return false
}

func sanitizeCacheText(raw string) string {
	if raw == "" {
		return raw
	}
	out := raw
	for _, pat := range cacheSensitiveValuePatterns {
		out = pat.ReplaceAllString(out, "[REDACTED]")
	}
	out = cacheBasicAuthPattern.ReplaceAllStringFunc(out, func(match string) string {
		parts := cacheBasicAuthPattern.FindStringSubmatch(match)
		if len(parts) >= 2 && isEncodedBasicCredential(parts[1]) {
			return "[REDACTED]"
		}
		return match
	})
	return out
}

// sanitizeWaitEventKeyForCache applies a fail-closed projection for wait_event_key
// across current, previous, and suggested schedules. Only canonical public GitHub
// PR/run references and Linear issue identifiers are retained in SQLite; all
// opaque wait keys (including webhook and channel waits) are projected to
// "[redacted]" while the live owner object stays unmodified in memory.
func sanitizeWaitEventKeyForCache(source, raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return raw
	}
	switch strings.ToLower(strings.TrimSpace(source)) {
	case "github":
		if cacheSafeGitHubWaitKeyPattern.MatchString(trimmed) && !hasSensitiveCacheText(trimmed) {
			return trimmed
		}
	case "linear":
		if cacheSafeLinearWaitKeyPattern.MatchString(trimmed) && !hasSensitiveCacheText(trimmed) {
			return trimmed
		}
	}
	return "[redacted]"
}

func sanitizeSuggestionMirroredValue(raw, hiddenKey string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return raw
	}
	if hiddenKey != "" && strings.EqualFold(trimmed, hiddenKey) {
		return "[redacted]"
	}
	return sanitizeCacheText(raw)
}

func sanitizeCacheStringPtr(src *string) *string {
	if src == nil {
		return nil
	}
	cleaned := sanitizeCacheText(*src)
	return &cleaned
}

func sanitizeCacheJSONValue(v any, forceRedact bool) any {
	switch x := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(x))
		waitSource, _ := x["wait_event_source"].(string)
		for k, val := range x {
			lowerKey := strings.ToLower(strings.TrimSpace(k))
			if lowerKey == "wait_event_key" {
				if s, ok := val.(string); ok {
					if forceRedact && strings.TrimSpace(s) != "" {
						out[k] = "[redacted]"
					} else {
						out[k] = sanitizeWaitEventKeyForCache(waitSource, s)
					}
					continue
				}
			}
			redactField := forceRedact ||
				lowerKey == "webhook_id" ||
				lowerKey == "ingest_path" ||
				lowerKey == "wait_event_key"
			out[k] = sanitizeCacheJSONValue(val, redactField)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, elem := range x {
			out[i] = sanitizeCacheJSONValue(elem, forceRedact)
		}
		return out
	case string:
		if forceRedact && strings.TrimSpace(x) != "" {
			return "[redacted]"
		}
		return sanitizeCacheText(x)
	default:
		return v
	}
}

func sanitizeCadenceRawForCache(raw json.RawMessage) json.RawMessage {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	var parsed any
	if err := dec.Decode(&parsed); err != nil {
		return json.RawMessage(sanitizeCacheText(string(trimmed)))
	}
	sanitized := sanitizeCacheJSONValue(parsed, false)
	encoded, err := json.Marshal(sanitized)
	if err != nil {
		return json.RawMessage(sanitizeCacheText(string(trimmed)))
	}
	return json.RawMessage(encoded)
}

// SanitizeRoutineForCache deep-copies a Routine and redacts any raw webhook IDs
// (`wh_...`), ingest paths, and secret-shaped tokens across all cadence variants
// and metadata fields so sensitive owner values are never persisted to SQLite.
func SanitizeRoutineForCache(rt api.Routine) api.Routine {
	cp := rt
	cp.Name = sanitizeCacheText(rt.Name)
	cp.Instruction = sanitizeCacheText(rt.Instruction)
	cp.PrecheckCommand = sanitizeCacheStringPtr(rt.PrecheckCommand)
	if len(rt.Cadence) > 0 {
		cp.Cadence = sanitizeCadenceRawForCache(rt.Cadence)
	}
	if len(rt.Listener) > 0 {
		cp.Listener = sanitizeCadenceRawForCache(rt.Listener)
	}
	if len(rt.EventUpgradePreviousCadence) > 0 {
		cp.EventUpgradePreviousCadence = sanitizeCadenceRawForCache(rt.EventUpgradePreviousCadence)
	}
	if rt.EventUpgradeSuggestion != nil {
		orig := rt.EventUpgradeSuggestion
		sugg := *orig
		origWaitKey := strings.TrimSpace(orig.WaitEventKey)
		sugg.WaitEventKey = sanitizeWaitEventKeyForCache(sugg.WaitEventSource, sugg.WaitEventKey)
		hiddenKey := ""
		if origWaitKey != "" && sugg.WaitEventKey == "[redacted]" {
			hiddenKey = origWaitKey
		}
		sugg.SourceLabel = sanitizeSuggestionMirroredValue(sugg.SourceLabel, hiddenKey)
		sugg.MatchedTarget = sanitizeSuggestionMirroredValue(sugg.MatchedTarget, hiddenKey)
		if len(orig.WaitEventKinds) > 0 {
			kindsCopy := make([]string, len(orig.WaitEventKinds))
			for i, kind := range orig.WaitEventKinds {
				kindsCopy[i] = sanitizeSuggestionMirroredValue(kind, hiddenKey)
			}
			sugg.WaitEventKinds = kindsCopy
		}
		if orig.RecommendedEventRule.WebhookID != nil && strings.TrimSpace(*orig.RecommendedEventRule.WebhookID) != "" {
			redacted := "[redacted]"
			sugg.RecommendedEventRule.WebhookID = &redacted
		}
		if len(orig.RecommendedEventRule.In) > 0 {
			inCopy := make([]string, len(orig.RecommendedEventRule.In))
			for i, entry := range orig.RecommendedEventRule.In {
				inCopy[i] = sanitizeSuggestionMirroredValue(entry, hiddenKey)
			}
			sugg.RecommendedEventRule.In = inCopy
		}
		if orig.RecommendedEventRule.Subject != nil {
			cleaned := sanitizeSuggestionMirroredValue(*orig.RecommendedEventRule.Subject, hiddenKey)
			ruleSource := strings.ToLower(strings.TrimSpace(orig.RecommendedEventRule.Source))
			if cleaned != "[redacted]" && (ruleSource == "webhook" || ruleSource == "channel") {
				cleaned = sanitizeWaitEventKeyForCache(ruleSource, cleaned)
			}
			sugg.RecommendedEventRule.Subject = &cleaned
		}
		cp.EventUpgradeSuggestion = &sugg
	}
	cp.ResultsToTarget = sanitizeCacheStringPtr(rt.ResultsToTarget)
	cp.LastFireDetail = sanitizeCacheStringPtr(rt.LastFireDetail)
	cp.LastFireError = sanitizeCacheStringPtr(rt.LastFireError)
	if len(rt.WebhookProvisioning) > 0 {
		provs := make([]api.RoutineWebhookProvisioningSummary, len(rt.WebhookProvisioning))
		for i, entry := range rt.WebhookProvisioning {
			provs[i] = api.RoutineWebhookProvisioningSummary{
				Provider: entry.Provider,
				Target:   sanitizeCacheText(entry.Target),
				Status:   entry.Status,
				Hint:     sanitizeCacheText(entry.Hint),
			}
		}
		cp.WebhookProvisioning = provs
	}
	return cp
}

// SanitizeRoutinesForCache returns a deep-copied, cache-safe slice of routines.
func SanitizeRoutinesForCache(items []api.Routine) []api.Routine {
	if items == nil {
		return nil
	}
	out := make([]api.Routine, len(items))
	for i, rt := range items {
		out[i] = SanitizeRoutineForCache(rt)
	}
	return out
}

// SanitizeRoutinePagesForCache returns a deep-copied, cache-safe RoutinePages map.
func SanitizeRoutinePagesForCache(pages RoutinePages) RoutinePages {
	if pages == nil {
		return RoutinePages{}
	}
	out := make(RoutinePages, len(pages))
	for room, rows := range pages {
		out[room] = SanitizeRoutinesForCache(rows)
	}
	return out
}

// RoutinePages retains the source Room of each response. A shared routine can
// have the same ID (and canonical RoomID) in more than one Room's list.
type RoutinePages map[string][]api.Routine

// Visible returns one current copy per ID, independent of response order.
func (pages RoutinePages) Visible() []api.Routine {
	byID := make(map[string]api.Routine)
	for _, room := range slices.Sorted(maps.Keys(pages)) {
		for _, rt := range pages[room] {
			prev, ok := byID[rt.ID]
			if !ok || rt.Revision > prev.Revision || (rt.Revision == prev.Revision && rt.UpdatedAt.After(prev.UpdatedAt)) {
				byID[rt.ID] = rt
			}
		}
	}
	out := slices.Collect(maps.Values(byID))
	sort.Slice(out, func(i, j int) bool {
		if !out[i].UpdatedAt.Equal(out[j].UpdatedAt) {
			return out[i].UpdatedAt.After(out[j].UpdatedAt)
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// RoutinePages reads only the active tenant within this host database.
func (s *Store) RoutinePages(ctx context.Context, tenant string) (RoutinePages, error) {
	pages := RoutinePages{}
	rows, err := s.db.Query(ctx, `SELECT room_id, payload_json FROM routine_pages WHERE tenant_id=?`, tenant)
	if err != nil {
		return nil, err
	}
	for _, r := range rows.Values {
		var items []api.Routine
		if err := json.Unmarshal([]byte(r[1].(string)), &items); err != nil {
			return nil, err
		}
		pages[r[0].(string)] = items
	}
	return pages, nil
}

const deleteRoutineEmbedding = "DELETE FROM entity_embeddings WHERE entity_type='routine' AND entity_id=?"

// SyncRoutines commits source changes and the active tenant's searchable view
// together. Other tenants keep their own source pages, never searchable here.
// Every Routine is deep-copied and sanitized before writing to either
// `routine_pages` or `routines` so raw `wh_` IDs and secrets never hit SQLite.
func (s *Store) SyncRoutines(ctx context.Context, tenant string, pages RoutinePages, visible []api.Routine) error {
	cleanPages := SanitizeRoutinePagesForCache(pages)
	cleanVisible := SanitizeRoutinesForCache(visible)
	oldPages, err := s.RoutinePages(ctx, tenant)
	if err != nil {
		return err
	}
	existing, err := s.ListRoutines(ctx)
	if err != nil {
		return err
	}
	var stmts []Statement
	for room := range oldPages {
		if _, ok := cleanPages[room]; !ok {
			stmts = append(stmts, Statement{SQL: "DELETE FROM routine_pages WHERE tenant_id=? AND room_id=?", Args: []any{tenant, room}})
		}
	}
	for room, rows := range cleanPages {
		if old, ok := oldPages[room]; ok && reflect.DeepEqual(old, rows) {
			continue
		}
		data, err := json.Marshal(rows)
		if err != nil {
			return err
		}
		stmts = append(stmts, Statement{SQL: "INSERT OR REPLACE INTO routine_pages(tenant_id, room_id, payload_json) VALUES (?, ?, ?)", Args: []any{tenant, room, string(data)}})
	}
	previous := make(map[string]api.Routine, len(existing))
	for _, rt := range existing {
		previous[rt.ID] = rt
	}
	for _, rt := range cleanVisible {
		if old, ok := previous[rt.ID]; ok && reflect.DeepEqual(old, rt) {
			delete(previous, rt.ID)
			continue
		}
		delete(previous, rt.ID)
		raw, err := json.Marshal(rt)
		if err != nil {
			return err
		}
		enabledInt := 0
		if rt.Enabled {
			enabledInt = 1
		}
		stmts = append(stmts,
			Statement{
				SQL: `INSERT INTO routines(routine_id, room_id, name, instruction, enabled, payload_json, updated_at)
				      VALUES (?, ?, ?, ?, ?, ?, ?)
				      ON CONFLICT(routine_id) DO UPDATE SET
				        room_id=excluded.room_id, name=excluded.name, instruction=excluded.instruction, enabled=excluded.enabled,
				        payload_json=excluded.payload_json, updated_at=excluded.updated_at`,
				Args: []any{rt.ID, rt.RoomID, rt.Name, rt.Instruction, enabledInt, string(raw), rt.UpdatedAt.UTC().Format(time.RFC3339Nano)},
			},
			Statement{SQL: `DELETE FROM search_fts WHERE entity_type='routine' AND entity_id=?`, Args: []any{rt.ID}},
			Statement{SQL: `INSERT INTO search_fts(entity_type, entity_id, room_id, title, body) VALUES ('routine', ?, ?, ?, ?)`, Args: []any{rt.ID, rt.RoomID, rt.Name, rt.Instruction}},
		)
		stmts = append(stmts, Statement{SQL: deleteRoutineEmbedding, Args: []any{rt.ID}})
		if embStmt, ok := s.buildEmbeddingStatement("routine", rt.ID, rt.RoomID, rt.Name, rt.Instruction); ok {
			stmts = append(stmts, embStmt)
		}
	}

	for id := range previous {
		stmts = append(stmts,
			Statement{SQL: "DELETE FROM routines WHERE routine_id=?", Args: []any{id}},
			Statement{SQL: "DELETE FROM search_fts WHERE entity_type='routine' AND entity_id=?", Args: []any{id}},
			Statement{SQL: deleteRoutineEmbedding, Args: []any{id}},
		)
	}
	if len(stmts) == 0 {
		return nil
	}
	return s.db.Transaction(ctx, stmts)
}
