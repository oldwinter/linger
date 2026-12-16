package cache

import (
	"bytes"
	"context"
	"encoding/json"
	"maps"
	"reflect"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

var cacheSensitiveValuePattern = regexp.MustCompile(
	`(?i)(?:/(?:hooks/v1|webhooks|ingest)/[^\s"'` + "`" + `<>)}\]]+|hooks\.slack\.com/[^\s"'` + "`" + `<>)}\]]+|\bwh_[A-Za-z0-9_-]{8,}\b|\bwhsec_[A-Za-z0-9+/=_-]{6,}|\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9_]{6,}|\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}|\b(?:github_pat_[A-Za-z0-9_]{6,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{6,})|\bxox[baprs]-[A-Za-z0-9-]{8,}|\blin_api_[A-Za-z0-9_-]{8,}|\bAKIA[A-Z0-9_-]{8,}|\b(?:ASIA|ABIA|ACCA)[A-Z0-9]{16}\b|\b(?:bearer|basic)[ \t]+\S{8,}|-----begin [a-z0-9 -]*private key[\s\S]*)`,
)

func sanitizeCacheText(raw string) string {
	if raw == "" {
		return raw
	}
	return cacheSensitiveValuePattern.ReplaceAllString(raw, "[REDACTED]")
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
		isWebhookWait := strings.EqualFold(strings.TrimSpace(waitSource), "webhook")
		for k, val := range x {
			lowerKey := strings.ToLower(strings.TrimSpace(k))
			redactField := forceRedact ||
				lowerKey == "webhook_id" ||
				lowerKey == "ingest_path" ||
				(lowerKey == "wait_event_key" && isWebhookWait)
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
		sugg := *rt.EventUpgradeSuggestion
		sugg.MatchedTarget = sanitizeCacheText(sugg.MatchedTarget)
		sugg.WaitEventKey = sanitizeCacheText(sugg.WaitEventKey)
		if strings.EqualFold(strings.TrimSpace(sugg.WaitEventSource), "webhook") && strings.TrimSpace(sugg.WaitEventKey) != "" {
			sugg.WaitEventKey = "[redacted]"
		}
		if sugg.RecommendedEventRule.WebhookID != nil && strings.TrimSpace(*sugg.RecommendedEventRule.WebhookID) != "" {
			redacted := "[redacted]"
			sugg.RecommendedEventRule.WebhookID = &redacted
		}
		if len(sugg.RecommendedEventRule.In) > 0 {
			inCopy := make([]string, len(sugg.RecommendedEventRule.In))
			for i, entry := range sugg.RecommendedEventRule.In {
				inCopy[i] = sanitizeCacheText(entry)
			}
			sugg.RecommendedEventRule.In = inCopy
		}
		if sugg.RecommendedEventRule.Subject != nil {
			sugg.RecommendedEventRule.Subject = sanitizeCacheStringPtr(sugg.RecommendedEventRule.Subject)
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
