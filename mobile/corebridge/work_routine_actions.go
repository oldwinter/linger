package corebridge

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/i18n"
)

func compileBridgeRegexes(exprs ...string) []*regexp.Regexp {
	out := make([]*regexp.Regexp, 0, len(exprs))
	for _, expr := range exprs {
		out = append(out, regexp.MustCompile(expr))
	}
	return out
}

var (
	routineModelOverridePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,127}$`)
	redactedMarkerPattern       = regexp.MustCompile(`(?i)\[redacted(?:-path)?\]`)
	// Mirrors TeamHub apps/teamhub/internal/webhook/filter.go:32-42, 658-679
	// family-specific delimiters (including non-alphanumeric separators such as `_`
	// for GitHub and AWS token families) plus client-side token families.
	webhookSensitiveNamePatterns = compileBridgeRegexes(
		`(?i)/(?:hooks/v1|webhooks|ingest)/[^\s"'`+"`"+`<>)}\]]+`,
		`(?i)hooks\.slack\.com/[^\s"'`+"`"+`<>)}\]]+`,
		`(?i)whsec_`,
		`(?i)github_pat_`,
		`(?i)\bwh_[A-Za-z0-9_-]{8,}\b`,
		`(?i)(?:^|[^a-z0-9])wh_[0-9a-f]{16,32}(?:$|[^a-z0-9])`,
		`(?i)(?:^|[^a-z0-9_])bearer[ \t]+[a-z0-9._~+/=-]{8,}`,
		`(?i)(?:^|[^a-z0-9_])bearer-[a-z0-9._~+/=-]+`,
		`(?i)(?:^|[^a-z0-9])akia[a-z0-9_-]{8,}`,
		`(?:^|[^A-Za-z0-9])(?:ASIA|ABIA|ACCA)[A-Z0-9]{16}(?:$|[^A-Za-z0-9])`,
		`(?i)(?:^|[^a-z0-9])(?:ghp|gho|ghu|ghs|ghr)_[a-z0-9_]{6,}`,
		`(?i)(?:^|[^a-z0-9_-])sk-(?:proj-|ant-|live-|test-)?[a-z0-9_-]{8,}`,
		`(?i)(?:^|[^a-z0-9_])(?:sk|rk)_(?:live|test)_[a-z0-9_]{6,}`,
		`(?i)\bxox[abprsec]-[A-Za-z0-9-]{8,}\b`,
		`(?i)\bxapp-[0-9]+-[A-Za-z0-9-]{10,}\b`,
		`(?i)\bth_(?:agent|run|sess|usr|api|pat)_[A-Za-z0-9._-]{12,}\b`,
		`\bAIza[0-9A-Za-z_-]{20,}\b`,
		`\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?\b`,
		`(?i)\blin_api_[A-Za-z0-9_-]{8,}`,
		`(?i)-----begin [a-z0-9 -]*private key|-----end [a-z0-9 -]*private key`,
	)
	webhookSensitivePrefixRegexp = regexp.MustCompile(
		`(?i)^(?:xox[abprsec]-|xapp-|th_(?:agent|run|sess|usr|api|pat)_|(?:sk|rk)_[a-z0-9]+_|gh[pousr]_|github_pat_|lin_api_|whsec_|hooks\.slack\.com|bearer[ \t]|bearer-|bearer_)`,
	)
	webhookBasicAuthPattern = regexp.MustCompile(`(?i)(?:^|[^a-z0-9_])basic[ \t]+([A-Za-z0-9+/]{4,}={0,2})(?:$|[^A-Za-z0-9+/=])`)
)

func containsWebhookBasicAuth(trimmed string) bool {
	lowerTrimmed := strings.ToLower(trimmed)
	for _, m := range webhookBasicAuthPattern.FindAllStringSubmatch(trimmed, -1) {
		if len(m) < 2 {
			continue
		}
		tok := m[1]
		var decoded []byte
		var err error
		if strings.Contains(tok, "=") || len(tok)%4 == 0 {
			decoded, err = base64.StdEncoding.DecodeString(tok)
		} else {
			decoded, err = base64.RawStdEncoding.DecodeString(tok)
		}
		if err == nil && len(decoded) >= 3 && utf8.Valid(decoded) && bytes.Contains(decoded, []byte(":")) {
			printable := true
			for _, r := range string(decoded) {
				if r < 0x20 || r == 0x7f {
					printable = false
					break
				}
			}
			if printable {
				return true
			}
		}
		isOpaque := len(tok) >= 8 && (strings.ContainsAny(tok, "+/=") || func() bool {
			var hasL, hasU, hasD bool
			for _, r := range tok {
				switch {
				case r >= 'a' && r <= 'z':
					hasL = true
				case r >= 'A' && r <= 'Z':
					hasU = true
				case r >= '0' && r <= '9':
					hasD = true
				}
			}
			return (hasD && (hasL || hasU)) || (hasL && hasU)
		}())
		if (len(tok) >= 16 && isOpaque) ||
			(strings.HasPrefix(lowerTrimmed, "basic ") && strings.TrimSpace(trimmed[len("basic "):]) == tok && isOpaque) {
			return true
		}
	}
	return false
}

func matchesWebhookSensitiveName(trimmed string) bool {
	for _, pat := range webhookSensitiveNamePatterns {
		if pat.MatchString(trimmed) {
			return true
		}
	}
	return false
}

func sanitizeWebhookDisplayName(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.ContainsAny(trimmed, "\r\n\x00") {
		return ""
	}
	if redactedMarkerPattern.MatchString(trimmed) ||
		matchesWebhookSensitiveName(trimmed) ||
		webhookSensitivePrefixRegexp.MatchString(trimmed) ||
		containsWebhookBasicAuth(trimmed) {
		return ""
	}
	return trimmed
}

// --- Routines ---

func (r *Runtime) handleWorkRoutineList(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Refresh bool   `json:"refresh,omitempty"`
		RoomID  string `json:"room_id,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomFilter := strings.TrimSpace(p.RoomID)

	if r.hasDemo() {
		ws := r.workState()
		demo := r.workDemo()
		ws.mu.Lock()
		all := append([]api.Routine(nil), demo.routines...)
		ws.mu.Unlock()
		out := filterRoutinesByRoom(all, roomFilter)
		return WorkRoutineListResultDTO{Items: nonNilSlice(out), Demo: true}, "", nil
	}

	snap := r.store.Snapshot()
	client := r.store.SessionFor(ctx).Client
	if roomFilter != "" && (client != nil || snap.WorkspaceScope != "") {
		items, offline, err := r.store.RoomRoutines(ctx, client, roomFilter, snap.Online && snap.WorkspaceVerified)
		if err != nil {
			code, mappedErr := classifyRoutineAPIError(client, err, false)
			return nil, code, mappedErr
		}
		return WorkRoutineListResultDTO{Items: nonNilSlice(items), Offline: offline}, "", nil
	}
	if client == nil || !snap.Online {
		items := filterRoutinesByRoom(snap.Routines, roomFilter)
		if roomFilter == "" {
			items = filterGlobalRoutinesForActiveHelpers(snap, items)
		}
		return WorkRoutineListResultDTO{Items: nonNilSlice(items), Offline: true}, "", nil
	}

	if p.Refresh {
		if err := r.store.RefreshRoutines(ctx); err != nil {
			code, mappedErr := classifyRoutineAPIError(client, err, false)
			return nil, code, mappedErr
		}
		snap = r.store.Snapshot()
	}
	return WorkRoutineListResultDTO{Items: nonNilSlice(filterGlobalRoutinesForActiveHelpers(snap, snap.Routines))}, "", nil
}

// handleWorkRoutineGet performs a fresh live owner fetch for one routine before
// editing, bypassing sanitized SQLite caches so raw owner webhook IDs are never
// persisted to disk yet remain editable while online.
func (r *Runtime) handleWorkRoutineGet(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoutineID string `json:"routine_id"`
		RoomID    string `json:"room_id,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	routineID, err := validateSafePathID("routine_id", p.RoutineID)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID := strings.TrimSpace(p.RoomID)
	if roomID != "" {
		roomID, err = validateSafePathID("room_id", roomID)
		if err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
	}

	if r.hasDemo() {
		ws := r.workState()
		demo := r.workDemo()
		ws.mu.Lock()
		defer ws.mu.Unlock()
		for _, rt := range demo.routines {
			if rt.ID == routineID {
				return map[string]any{"routine": rt, "demo": true}, "", nil
			}
		}
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo routine %q not found", routineID)
	}

	snap := r.store.Snapshot()
	client := r.store.SessionFor(ctx).Client
	if client == nil || !snap.Online {
		return nil, "NOT_CONNECTED", errors.New("corebridge: online connection required to edit automation rules")
	}
	if roomID == "" {
		for _, rt := range snap.Routines {
			if rt.ID == routineID && strings.TrimSpace(rt.RoomID) != "" {
				roomID = strings.TrimSpace(rt.RoomID)
				break
			}
		}
	}
	if roomID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: room_id is required to fetch routine for edit")
	}
	fresh, found, err := r.store.FetchRoutineForEdit(ctx, client, roomID, routineID)
	if err != nil {
		code, mappedErr := classifyRoutineAPIError(client, err, false)
		return nil, code, mappedErr
	}
	if !found {
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: routine %q not found", routineID)
	}
	return map[string]any{"routine": fresh}, "", nil
}

// handleWorkRoutineWebhooks fetches owned inbound webhooks live (never cached in
// SQLite) and applies the sensitive display-name guard before returning items to
// mobile UI pickers.
func (r *Runtime) handleWorkRoutineWebhooks(ctx context.Context, _ json.RawMessage) (any, string, error) {
	if r.hasDemo() {
		return map[string]any{
			"items": []api.WebhookEndpointSummary{
				{ID: "wh_demo_deploy_0001", Name: "Deploy Hook", Adapter: "generic", Enabled: true},
			},
			"demo": true,
		}, "", nil
	}
	snap := r.store.Snapshot()
	client := r.store.SessionFor(ctx).Client
	if client == nil || !snap.Online {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	tenantID := strings.TrimSpace(snap.TenantID)
	if tenantID == "" {
		return map[string]any{"items": []api.WebhookEndpointSummary{}}, "", nil
	}
	items, err := client.ListTenantWebhooks(ctx, tenantID, 100)
	if err != nil {
		var apiErr *api.APIError
		if errors.As(err, &apiErr) {
			if (apiErr.StatusCode == http.StatusForbidden && apiErr.IsCode("FORBIDDEN_PATH")) ||
				(client.Mode() != api.AuthModeDirect && (apiErr.StatusCode == http.StatusForbidden || apiErr.StatusCode == http.StatusNotFound)) {
				return nil, "WEBHOOKS_UNSUPPORTED_VIA_GATEWAY", errors.New("corebridge: named webhook listing is unavailable on paired connection")
			}
		}
		code, mappedErr := classifyRoutineAPIError(client, err, false)
		return nil, code, mappedErr
	}
	sanitized := make([]api.WebhookEndpointSummary, 0, len(items))
	for _, item := range items {
		sanitized = append(sanitized, api.WebhookEndpointSummary{
			ID:      item.ID,
			Name:    sanitizeWebhookDisplayName(item.Name),
			Adapter: item.Adapter,
			Enabled: item.Enabled,
		})
	}
	return map[string]any{"items": sanitized}, "", nil
}

func (r *Runtime) handleWorkRoutineCreate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoomID                  string             `json:"room_id"`
		Name                    string             `json:"name"`
		Instruction             string             `json:"instruction"`
		Cadence                 api.RoutineCadence `json:"cadence"`
		Enabled                 *bool              `json:"enabled,omitempty"`
		MentionActorID          *string            `json:"mention_actor_id,omitempty"`
		ModelOverride           *string            `json:"model_override,omitempty"`
		ReasoningEffortOverride *string            `json:"reasoning_effort_override,omitempty"`
		WorkItemID              *string            `json:"work_item_id,omitempty"`
		MissedRunGraceMinutes   *int               `json:"missed_run_grace_minutes,omitempty"`
		RunsInMode              *string            `json:"runs_in_mode,omitempty"`
		ResultsToMode           *string            `json:"results_to_mode,omitempty"`
		ResultsToTarget         *string            `json:"results_to_target,omitempty"`
		PrecheckCommand         *string            `json:"precheck_command,omitempty"`
		QuietWhenUnchanged      *bool              `json:"quiet_when_unchanged,omitempty"`
		FailLoudOnMissingSource *bool              `json:"fail_loud_on_missing_source,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID, err := validateSafePathID("room_id", p.RoomID)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	name := strings.TrimSpace(p.Name)
	instr := strings.TrimSpace(p.Instruction)
	if name == "" || instr == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: work.routine.create requires room_id, name, and instruction")
	}
	cadence, cadErr := normalizeRoutineCadence(p.Cadence)
	if cadErr != nil {
		return nil, "INVALID_PAYLOAD", cadErr
	}
	mentionPtr := trimOptionalStringPtr(p.MentionActorID)
	modelPtr := trimOptionalStringPtr(p.ModelOverride)
	effortPtr := trimLowerOptionalStringPtr(p.ReasoningEffortOverride)
	workItemPtr := trimOptionalStringPtr(p.WorkItemID)
	runsInPtr := trimLowerOptionalStringPtr(p.RunsInMode)
	resultsToPtr := trimLowerOptionalStringPtr(p.ResultsToMode)
	resultsToTargetPtr := trimOptionalStringPtr(p.ResultsToTarget)
	precheckPtr := trimOptionalStringPtr(p.PrecheckCommand)
	if cadence.Kind == "event_listener" && precheckPtr != nil {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: precheck_command is not supported on event_listener cadences")
	}
	if err := validateRoutineOrchestrationModes(runsInPtr, resultsToPtr); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	if err := validateRoutineExternalTarget(resultsToPtr, resultsToTargetPtr, true); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	if err := validateRoutineOptionalFields(modelPtr, precheckPtr); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}

	if r.hasDemo() {
		ws := r.workState()
		demo := r.workDemo()
		cadRaw, _ := json.Marshal(cadence)
		enabled := true
		if p.Enabled != nil {
			enabled = *p.Enabled
		}
		quietWhenUnchanged := true
		if p.QuietWhenUnchanged != nil {
			quietWhenUnchanged = *p.QuietWhenUnchanged
		}
		failLoud := true
		if p.FailLoudOnMissingSource != nil {
			failLoud = *p.FailLoudOnMissingSource
		}
		now := time.Now().UTC()
		next := now.Add(time.Hour)
		ws.mu.Lock()
		demo.seq++
		rt := api.Routine{
			ID:                      fmt.Sprintf("rt_demo_%d", demo.seq),
			RoomID:                  roomID,
			Name:                    name,
			Instruction:             instr,
			Enabled:                 enabled,
			Revision:                1,
			MentionActorID:          mentionPtr,
			Cadence:                 cadRaw,
			ModelOverride:           modelPtr,
			ReasoningEffortOverride: effortPtr,
			WorkItemID:              workItemPtr,
			MissedRunGraceMinutes:   p.MissedRunGraceMinutes,
			RunsInMode:              runsInPtr,
			ResultsToMode:           resultsToPtr,
			ResultsToTarget:         resultsToTargetPtr,
			PrecheckCommand:         precheckPtr,
			QuietWhenUnchanged:      &quietWhenUnchanged,
			FailLoudOnMissingSource: &failLoud,
			NextRunAt:               &next,
			CreatedByActorID:        "act_alex",
			CreatedAt:               now,
			UpdatedAt:               now,
		}
		demo.routines = append([]api.Routine{rt}, demo.routines...)
		ws.mu.Unlock()
		r.coalescer.MarkDirty("work")
		return map[string]any{"routine": rt, "demo": true}, "", nil
	}

	client := r.store.SessionFor(ctx).Client
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	saved, err := client.CreateRoomRoutineTyped(ctx, roomID, api.RoutineCreateInput{
		Name:                    name,
		Instruction:             instr,
		Cadence:                 cadence,
		Enabled:                 p.Enabled,
		MentionActorID:          mentionPtr,
		ModelOverride:           modelPtr,
		ReasoningEffortOverride: effortPtr,
		WorkItemID:              workItemPtr,
		MissedRunGraceMinutes:   p.MissedRunGraceMinutes,
		RunsInMode:              runsInPtr,
		ResultsToMode:           resultsToPtr,
		ResultsToTarget:         resultsToTargetPtr,
		PrecheckCommand:         precheckPtr,
		QuietWhenUnchanged:      p.QuietWhenUnchanged,
		FailLoudOnMissingSource: p.FailLoudOnMissingSource,
	})
	if err != nil {
		code, mappedErr := classifyRoutineAPIError(client, err, false)
		return nil, code, mappedErr
	}
	r.store.ApplyRoutineChange(ctx, client, saved.ID, &saved)
	r.coalescer.MarkDirty("work")
	return map[string]any{"routine": saved}, "", nil
}

func (r *Runtime) handleWorkRoutineUpdate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoutineID               string              `json:"routine_id"`
		ExpectedRevision        int64               `json:"expected_revision"`
		Name                    *string             `json:"name,omitempty"`
		Instruction             *string             `json:"instruction,omitempty"`
		Cadence                 *api.RoutineCadence `json:"cadence,omitempty"`
		Enabled                 *bool               `json:"enabled,omitempty"`
		MentionActorID          api.OptionalString  `json:"mention_actor_id"`
		ModelOverride           api.OptionalString  `json:"model_override"`
		ReasoningEffortOverride api.OptionalString  `json:"reasoning_effort_override"`
		WorkItemID              api.OptionalString  `json:"work_item_id"`
		MissedRunGraceMinutes   api.OptionalInt     `json:"missed_run_grace_minutes"`
		RunsInMode              *string             `json:"runs_in_mode,omitempty"`
		ResultsToMode           *string             `json:"results_to_mode,omitempty"`
		ResultsToTarget         api.OptionalString  `json:"results_to_target"`
		PrecheckCommand         api.OptionalString  `json:"precheck_command"`
		QuietWhenUnchanged      *bool               `json:"quiet_when_unchanged,omitempty"`
		FailLoudOnMissingSource *bool               `json:"fail_loud_on_missing_source,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	routineID, err := validateSafePathID("routine_id", p.RoutineID)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	var namePtr *string
	if p.Name != nil {
		trimmed := strings.TrimSpace(*p.Name)
		if trimmed == "" {
			return nil, "INVALID_PAYLOAD", errors.New("corebridge: routine name cannot be empty")
		}
		if containsRedactedMarker(trimmed) {
			return nil, "INVALID_PAYLOAD", errors.New("corebridge: redacted routine name placeholder cannot be submitted")
		}
		namePtr = &trimmed
	}
	var instrPtr *string
	if p.Instruction != nil {
		trimmed := strings.TrimSpace(*p.Instruction)
		if trimmed == "" {
			return nil, "INVALID_PAYLOAD", errors.New("corebridge: routine instruction cannot be empty")
		}
		if containsRedactedMarker(trimmed) {
			return nil, "INVALID_PAYLOAD", errors.New("corebridge: redacted routine instruction placeholder cannot be submitted")
		}
		instrPtr = &trimmed
	}
	var cadPtr *api.RoutineCadence
	if p.Cadence != nil {
		norm, cadErr := normalizeRoutineCadence(*p.Cadence)
		if cadErr != nil {
			return nil, "INVALID_PAYLOAD", cadErr
		}
		cadPtr = &norm
	}
	mentionOpt := normalizeOptionalString(p.MentionActorID, false)
	modelOpt := normalizeOptionalString(p.ModelOverride, false)
	effortOpt := normalizeOptionalString(p.ReasoningEffortOverride, true)
	workItemOpt := normalizeOptionalString(p.WorkItemID, false)
	precheckOpt := normalizeOptionalString(p.PrecheckCommand, false)
	runsInPtr := trimLowerOptionalStringPtr(p.RunsInMode)
	resultsToPtr := trimLowerOptionalStringPtr(p.ResultsToMode)
	resultsToTargetOpt := normalizeOptionalString(p.ResultsToTarget, false)
	if cadPtr != nil && cadPtr.Kind == "event_listener" && precheckOpt.Value != nil {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: precheck_command is not supported on event_listener cadences")
	}
	if err := validateRoutineOrchestrationModes(runsInPtr, resultsToPtr); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	if err := validateRoutineExternalTarget(resultsToPtr, resultsToTargetOpt.Value, resultsToPtr != nil && resultsToTargetOpt.Set); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	if precheckOpt.Set && precheckOpt.Value != nil && containsRedactedMarker(*precheckOpt.Value) {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: redacted precheck_command placeholder cannot be submitted")
	}
	if resultsToTargetOpt.Set && resultsToTargetOpt.Value != nil && containsRedactedMarker(*resultsToTargetOpt.Value) {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: redacted results_to_target placeholder cannot be submitted")
	}
	if err := validateRoutineOptionalFields(modelOpt.Value, precheckOpt.Value); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	hasField := namePtr != nil || instrPtr != nil || cadPtr != nil || p.Enabled != nil ||
		mentionOpt.Set || modelOpt.Set || effortOpt.Set || workItemOpt.Set ||
		p.MissedRunGraceMinutes.Set || runsInPtr != nil || resultsToPtr != nil ||
		resultsToTargetOpt.Set || precheckOpt.Set ||
		p.QuietWhenUnchanged != nil || p.FailLoudOnMissingSource != nil
	if !hasField {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: work.routine.update requires at least one field")
	}

	if r.hasDemo() {
		ws := r.workState()
		demo := r.workDemo()
		ws.mu.Lock()
		defer ws.mu.Unlock()
		for i := range demo.routines {
			if demo.routines[i].ID == routineID {
				if namePtr != nil {
					demo.routines[i].Name = *namePtr
				}
				if instrPtr != nil {
					demo.routines[i].Instruction = *instrPtr
				}
				if p.Enabled != nil {
					demo.routines[i].Enabled = *p.Enabled
				}
				if cadPtr != nil {
					raw, _ := json.Marshal(*cadPtr)
					demo.routines[i].Cadence = raw
				}
				if mentionOpt.Set {
					demo.routines[i].MentionActorID = mentionOpt.Value
				}
				if modelOpt.Set {
					demo.routines[i].ModelOverride = modelOpt.Value
				}
				if effortOpt.Set {
					demo.routines[i].ReasoningEffortOverride = effortOpt.Value
				}
				if workItemOpt.Set {
					demo.routines[i].WorkItemID = workItemOpt.Value
				}
				if p.MissedRunGraceMinutes.Set {
					demo.routines[i].MissedRunGraceMinutes = p.MissedRunGraceMinutes.Value
				}
				if runsInPtr != nil {
					demo.routines[i].RunsInMode = runsInPtr
				}
				if resultsToPtr != nil {
					demo.routines[i].ResultsToMode = resultsToPtr
				}
				if resultsToTargetOpt.Set {
					demo.routines[i].ResultsToTarget = resultsToTargetOpt.Value
				}
				if precheckOpt.Set {
					demo.routines[i].PrecheckCommand = precheckOpt.Value
				}
				if p.QuietWhenUnchanged != nil {
					v := *p.QuietWhenUnchanged
					demo.routines[i].QuietWhenUnchanged = &v
				}
				if p.FailLoudOnMissingSource != nil {
					v := *p.FailLoudOnMissingSource
					demo.routines[i].FailLoudOnMissingSource = &v
				}
				demo.routines[i].Revision++
				demo.routines[i].UpdatedAt = time.Now().UTC()
				updated := demo.routines[i]
				r.coalescer.MarkDirty("work")
				return map[string]any{"routine": updated, "demo": true}, "", nil
			}
		}
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo routine %q not found", routineID)
	}

	client := r.store.SessionFor(ctx).Client
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	rev := r.resolveRoutineRevision(routineID, p.ExpectedRevision)
	updated, err := client.UpdateRoutineTyped(ctx, routineID, api.RoutineUpdateInput{
		ExpectedRevision:        rev,
		Name:                    namePtr,
		Instruction:             instrPtr,
		Cadence:                 cadPtr,
		Enabled:                 p.Enabled,
		MentionActorID:          mentionOpt,
		ModelOverride:           modelOpt,
		ReasoningEffortOverride: effortOpt,
		WorkItemID:              workItemOpt,
		MissedRunGraceMinutes:   p.MissedRunGraceMinutes,
		RunsInMode:              runsInPtr,
		ResultsToMode:           resultsToPtr,
		ResultsToTarget:         resultsToTargetOpt,
		PrecheckCommand:         precheckOpt,
		QuietWhenUnchanged:      p.QuietWhenUnchanged,
		FailLoudOnMissingSource: p.FailLoudOnMissingSource,
	})
	if err != nil {
		code, mappedErr := classifyRoutineAPIError(client, err, false)
		return nil, code, mappedErr
	}
	r.store.ApplyRoutineChange(ctx, client, updated.ID, &updated)
	r.coalescer.MarkDirty("work")
	return map[string]any{"routine": updated}, "", nil
}

func (r *Runtime) handleWorkRoutineRunNow(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoutineID string `json:"routine_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	routineID, err := validateSafePathID("routine_id", p.RoutineID)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}

	if r.hasDemo() {
		ws := r.workState()
		demo := r.workDemo()
		ws.mu.Lock()
		defer ws.mu.Unlock()
		for i := range demo.routines {
			if demo.routines[i].ID == routineID {
				demo.routines[i].UpdatedAt = time.Now().UTC()
				updated := demo.routines[i]
				r.coalescer.MarkDirty("work")
				return map[string]any{"routine": updated, "demo": true}, "", nil
			}
		}
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo routine %q not found", routineID)
	}

	client := r.store.SessionFor(ctx).Client
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	updated, err := client.RunRoutineNowTyped(ctx, routineID)
	if err != nil {
		code, mappedErr := classifyRoutineAPIError(client, err, false)
		return nil, code, mappedErr
	}
	r.store.ApplyRoutineChange(ctx, client, updated.ID, &updated)
	r.coalescer.MarkDirty("work")
	return map[string]any{"routine": updated}, "", nil
}

func (r *Runtime) handleWorkRoutineDelete(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoutineID        string `json:"routine_id"`
		ExpectedRevision int64  `json:"expected_revision"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	routineID, err := validateSafePathID("routine_id", p.RoutineID)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}

	if r.hasDemo() {
		ws := r.workState()
		demo := r.workDemo()
		ws.mu.Lock()
		defer ws.mu.Unlock()
		kept := make([]api.Routine, 0, len(demo.routines))
		found := false
		for _, rt := range demo.routines {
			if rt.ID == routineID {
				found = true
				continue
			}
			kept = append(kept, rt)
		}
		if !found {
			return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo routine %q not found", routineID)
		}
		demo.routines = kept
		r.coalescer.MarkDirty("work")
		return map[string]any{"deleted": true, "routine_id": routineID, "demo": true}, "", nil
	}

	client := r.store.SessionFor(ctx).Client
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	rev := r.resolveRoutineRevision(routineID, p.ExpectedRevision)
	if err := client.DeleteRoutineWithRevision(ctx, routineID, rev); err != nil {
		code, mappedErr := classifyRoutineAPIError(client, err, false)
		return nil, code, mappedErr
	}
	r.store.ApplyRoutineChange(ctx, client, routineID, nil)
	r.coalescer.MarkDirty("work")
	return map[string]any{"deleted": true, "routine_id": routineID}, "", nil
}

func (r *Runtime) handleWorkRoutineRuns(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoutineID string `json:"routine_id"`
		Limit     int    `json:"limit,omitempty"`
		Cursor    string `json:"cursor,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	routineID, err := validateSafePathID("routine_id", p.RoutineID)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	limit := p.Limit
	if limit <= 0 {
		limit = 20
	}

	if r.hasDemo() {
		ws := r.workState()
		demo := r.workDemo()
		ws.mu.Lock()
		items := append([]api.RoutineRun(nil), demo.routineRuns[routineID]...)
		ws.mu.Unlock()
		return WorkRoutineRunListResultDTO{
			RoutineID: routineID,
			Items:     nonNilSlice(items),
			Demo:      true,
		}, "", nil
	}

	client := r.store.SessionFor(ctx).Client
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	page, err := client.ListRoutineRuns(ctx, routineID, limit, strings.TrimSpace(p.Cursor))
	if err != nil {
		code, mappedErr := classifyRoutineAPIError(client, err, false)
		return nil, code, mappedErr
	}
	nextCursor := ""
	if page.Page.NextCursor != nil {
		nextCursor = strings.TrimSpace(*page.Page.NextCursor)
	}
	return WorkRoutineRunListResultDTO{
		RoutineID:  routineID,
		Items:      nonNilSlice(page.Items),
		NextCursor: nextCursor,
		HasMore:    page.Page.HasMore,
	}, "", nil
}

func (r *Runtime) handleWorkRoutineRunCancel(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoutineID string `json:"routine_id"`
		RunID     string `json:"run_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	routineID, err := validateSafePathID("routine_id", p.RoutineID)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	runID, err := validateSafePathID("run_id", p.RunID)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}

	if r.hasDemo() {
		ws := r.workState()
		demo := r.workDemo()
		ws.mu.Lock()
		defer ws.mu.Unlock()
		runs := demo.routineRuns[routineID]
		for i := range runs {
			if runs[i].ID == runID {
				if runs[i].Status != "running" {
					return nil, "CONFLICT", errors.New("corebridge: demo routine run is no longer running")
				}
				now := time.Now().UTC()
				if strings.HasSuffix(runID, "_async") {
					runs[i].CancellationRequestedAt = &now
					runs[i].UpdatedAt = now
					demo.routineRuns[routineID] = runs
					r.coalescer.MarkDirty("work")
					return WorkRoutineRunCancelResultDTO{
						Run:        runs[i],
						StatusCode: http.StatusAccepted,
						Accepted:   true,
						Demo:       true,
					}, "", nil
				}
				runs[i].Status = "canceled"
				runs[i].FinishedAt = &now
				runs[i].UpdatedAt = now
				demo.routineRuns[routineID] = runs
				r.coalescer.MarkDirty("work")
				return WorkRoutineRunCancelResultDTO{
					Run:        runs[i],
					StatusCode: http.StatusOK,
					Accepted:   false,
					Demo:       true,
				}, "", nil
			}
		}
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo routine run %q not found", runID)
	}

	client := r.store.SessionFor(ctx).Client
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	run, statusCode, err := client.CancelRoutineRun(ctx, routineID, runID)
	if err != nil {
		code, mappedErr := classifyRoutineAPIError(client, err, true)
		return nil, code, mappedErr
	}
	r.coalescer.MarkDirty("work")
	return WorkRoutineRunCancelResultDTO{
		Run:        run,
		StatusCode: statusCode,
		Accepted:   statusCode == http.StatusAccepted,
	}, "", nil
}

func filterRoutinesByRoom(items []api.Routine, roomID string) []api.Routine {
	if roomID == "" {
		return items
	}
	out := make([]api.Routine, 0, len(items))
	for _, rt := range items {
		if rt.RoomID == roomID {
			out = append(out, rt)
		}
	}
	return out
}

// Match TeamHub RRuleSchedule.validSpan without interpreting calendar filters
// or evaluating the server's start time and remaining fire count.
func validRoutineRRuleSpan(raw string) bool {
	if len(raw) >= 6 && strings.EqualFold(raw[:6], "RRULE:") {
		raw = strings.TrimSpace(raw[6:])
	}
	if len(raw) > 512 {
		return false
	}
	var periods, interval, count int
	for field := range strings.SplitSeq(strings.ToUpper(raw), ";") {
		key, value, _ := strings.Cut(field, "=")
		switch key {
		case "FREQ":
			if periods != 0 {
				return false
			}
			switch value {
			case "HOURLY":
				periods = 2_562_047
			case "DAILY":
				periods = 106_751
			case "WEEKLY":
				periods = 15_250
			case "MONTHLY":
				periods = 3_504
			default:
				return false
			}
		case "INTERVAL", "COUNT":
			n, err := strconv.ParseUint(value, 10, 32)
			if err != nil || n == 0 || n > 100_000 {
				return false
			}
			if key == "INTERVAL" {
				if interval != 0 || n > 1000 {
					return false
				}
				interval = int(n)
			} else {
				if count != 0 {
					return false
				}
				count = int(n)
			}
		}
	}
	return periods != 0 && count <= periods/max(1, interval)
}

func normalizeRoutineCadence(cad api.RoutineCadence) (api.RoutineCadence, error) {
	cad.Kind = strings.ToLower(strings.TrimSpace(cad.Kind))
	if cad.Kind == "" {
		return api.RoutineCadence{}, errors.New("corebridge: cadence.kind is required")
	}
	cad.Timezone = strings.TrimSpace(cad.Timezone)
	if cad.Timezone == "" {
		cad.Timezone = "UTC"
	}
	cad.RRule = trimOptionalStringPtr(cad.RRule)
	if cad.Kind == "rrule" && cad.RRule == nil {
		return api.RoutineCadence{}, errors.New("corebridge: cadence.rrule is required when kind=rrule")
	}
	if cad.Kind == "rrule" && !validRoutineRRuleSpan(*cad.RRule) {
		return api.RoutineCadence{}, errors.New("corebridge: invalid cadence.rrule frequency, interval or count span")
	}
	cad.WaitEventSource = trimLowerOptionalStringPtr(cad.WaitEventSource)
	cad.WaitEventKey = trimOptionalStringPtr(cad.WaitEventKey)
	if cad.WaitEventKey != nil && containsRedactedMarker(*cad.WaitEventKey) {
		return api.RoutineCadence{}, errors.New("corebridge: redacted wait_event_key placeholder cannot be submitted")
	}
	if len(cad.WaitEventKinds) > 0 {
		cleaned := make([]string, 0, len(cad.WaitEventKinds))
		for _, k := range cad.WaitEventKinds {
			v := strings.ToLower(strings.TrimSpace(k))
			if v != "" && !slices.Contains(cleaned, v) {
				if containsRedactedMarker(v) {
					return api.RoutineCadence{}, errors.New("corebridge: redacted wait_event_kinds placeholder cannot be submitted")
				}
				cleaned = append(cleaned, v)
			}
		}
		cad.WaitEventKinds = cleaned
	}
	if cad.Kind == "event_listener" {
		if len(cad.EventRules) == 0 || len(cad.EventRules) > 8 {
			return api.RoutineCadence{}, errors.New("corebridge: event_listener cadence requires between 1 and 8 event_rules")
		}
		normalizedRules := make([]json.RawMessage, 0, len(cad.EventRules))
		for idx, rawRule := range cad.EventRules {
			cleanRule, err := normalizeRoutineEventRuleRaw(rawRule)
			if err != nil {
				return api.RoutineCadence{}, fmt.Errorf("corebridge: event_rules[%d]: %w", idx, err)
			}
			normalizedRules = append(normalizedRules, cleanRule)
		}
		cad.EventRules = normalizedRules
	}
	return cad, nil
}

func normalizeRoutineEventRuleRaw(raw json.RawMessage) (json.RawMessage, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var fields map[string]any
	if err := dec.Decode(&fields); err != nil || len(fields) == 0 {
		return nil, errors.New("must be a JSON object")
	}
	src, _ := fields["source"].(string)
	evt, _ := fields["event"].(string)
	src = strings.ToLower(strings.TrimSpace(src))
	evt = strings.ToLower(strings.TrimSpace(evt))
	if src == "" || evt == "" {
		return nil, errors.New("source and event are required")
	}
	fields["source"] = src
	fields["event"] = evt
	if containsRedactedMarker(fields) {
		return nil, errors.New("redacted event_rules placeholder cannot be submitted")
	}
	encoded, err := json.Marshal(fields)
	if err != nil {
		return nil, err
	}
	return json.RawMessage(encoded), nil
}

func containsRedactedMarker(value any) bool {
	switch v := value.(type) {
	case string:
		return redactedMarkerPattern.MatchString(v)
	case []any:
		for _, item := range v {
			if containsRedactedMarker(item) {
				return true
			}
		}
	case map[string]any:
		for key, item := range v {
			if redactedMarkerPattern.MatchString(key) || containsRedactedMarker(item) {
				return true
			}
		}
	}
	return false
}

func trimOptionalStringPtr(v *string) *string {
	if v == nil {
		return nil
	}
	trimmed := strings.TrimSpace(*v)
	if trimmed == "" {
		return nil
	}
	return &trimmed
}

func trimLowerOptionalStringPtr(v *string) *string {
	if v == nil {
		return nil
	}
	trimmed := strings.ToLower(strings.TrimSpace(*v))
	if trimmed == "" {
		return nil
	}
	return &trimmed
}

func normalizeOptionalString(opt api.OptionalString, lower bool) api.OptionalString {
	if !opt.Set {
		return opt
	}
	if lower {
		return api.OptionalString{Set: true, Value: trimLowerOptionalStringPtr(opt.Value)}
	}
	return api.OptionalString{Set: true, Value: trimOptionalStringPtr(opt.Value)}
}

func validateRoutineOrchestrationModes(runsIn, resultsTo *string) error {
	if runsIn == nil || resultsTo == nil {
		return nil
	}
	if *runsIn == "new_thread" && (*resultsTo == "room" || *resultsTo == "none" || *resultsTo == "external_channel" || *resultsTo == "linear_issue") {
		return errors.New("corebridge: runs_in_mode=new_thread requires results_to_mode=thread")
	}
	if *runsIn == "fresh_session" && *resultsTo == "thread" {
		return errors.New("corebridge: runs_in_mode=fresh_session cannot be combined with results_to_mode=thread")
	}
	return nil
}

func validateRoutineExternalTarget(resultsTo, target *string, requireTarget bool) error {
	if resultsTo == nil {
		return nil
	}
	if *resultsTo == "external_channel" || *resultsTo == "linear_issue" {
		if requireTarget && target == nil {
			return errors.New("corebridge: results_to_target is required for external delivery modes")
		}
		if target != nil {
			if utf8.RuneCountInString(*target) > 256 || strings.ContainsAny(*target, "\r\n\x00 \t") {
				return errors.New("corebridge: results_to_target cannot contain whitespace or control characters")
			}
		}
	}
	return nil
}

func validateRoutineOptionalFields(modelOverride, precheckCommand *string) error {
	if modelOverride != nil && !routineModelOverridePattern.MatchString(*modelOverride) {
		return errors.New("corebridge: model_override cannot contain whitespace and must be a valid model identifier")
	}
	if precheckCommand != nil {
		if utf8.RuneCountInString(*precheckCommand) > 1000 || strings.ContainsAny(*precheckCommand, "\r\n\x00") {
			return errors.New("corebridge: precheck_command must be a single line up to 1000 characters")
		}
	}
	return nil
}

func classifyRoutineAPIError(client *api.Client, err error, isRunCancel bool) (string, error) {
	var apiErr *api.APIError
	if !errors.As(err, &apiErr) {
		return "", err
	}
	if isRunCancel {
		if (apiErr.StatusCode == http.StatusForbidden && apiErr.IsCode("FORBIDDEN_PATH")) ||
			(apiErr.StatusCode == http.StatusNotFound && client != nil && client.Mode() != api.AuthModeDirect && !apiErr.IsCode("NOT_FOUND")) {
			return "CANCEL_UNSUPPORTED_VIA_GATEWAY", errors.New(i18n.T("work.routines.err.cancel_unsupported_gateway"))
		}
	}
	code := strings.ToUpper(strings.TrimSpace(apiErr.Code))
	switch code {
	case "ROUTINE_APP_LISTENER", "ROUTINE_AGENT_UNAVAILABLE", "REMINDER_LIMIT_REACHED", "ROOM_ARCHIVED":
		return code, err
	}
	switch {
	case apiErr.IsUnauthenticated():
		return "UNAUTHORIZED", err
	case apiErr.IsConflict():
		return "CONFLICT", err
	case apiErr.StatusCode == http.StatusNotFound || code == "NOT_FOUND":
		return "NOT_FOUND", err
	case apiErr.StatusCode == http.StatusForbidden || code == "FORBIDDEN":
		return "FORBIDDEN", err
	case apiErr.StatusCode == http.StatusTooManyRequests || code == "RATE_LIMITED":
		return "RATE_LIMITED", err
	case apiErr.StatusCode == http.StatusBadRequest || code == "INVALID_REQUEST":
		return "INVALID_REQUEST", err
	default:
		return "", err
	}
}
