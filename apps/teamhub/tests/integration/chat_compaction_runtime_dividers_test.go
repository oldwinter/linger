package integration_test

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
)

type timelineMessageEnvelope struct {
	Items []timelineMessageItem `json:"items"`
}

type timelineMessageItem struct {
	ID          string         `json:"id"`
	RoomSeq     int64          `json:"room_seq"`
	MessageKind string         `json:"message_kind"`
	RawMessage  string         `json:"raw_message"`
	Notice      map[string]any `json:"notice"`
}

func TestRuntimeSwitchedNoticePersistenceDeduplicationAndScope(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRegistrationEnv(t, &recordingAgentManagement{})
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":         "Divider Switch Agent",
		"instructions": "Help with coding tasks.",
		"runtime": map[string]any{
			"model":            "gpt-5",
			"reasoning_effort": "medium",
			"placement": map[string]any{
				"type":               "local",
				"computer_id":        fixtureComputerID,
				"runtime_type":       "codex",
				"workspace_grant_id": "grant_files",
			},
		},
	}, "register-divider-switch-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("register Agent status=%d body=%s", status, body)
	}
	var agent tenantAgentUpdateView
	decode(t, body, &agent)

	// Open the Sponsor-Agent Direct Room (still empty — no conversation messages yet).
	status, _, directBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/direct-rooms", map[string]any{
		"peer_actor_id": agent.Actor.ID,
	}, "direct-divider-"+suffix)
	if status != http.StatusOK && status != http.StatusCreated {
		t.Fatalf("create Direct Room status=%d body=%s", status, directBody)
	}
	var directRoom struct {
		ID string `json:"id"`
	}
	decode(t, directBody, &directRoom)

	// Create a second group Room containing both Alice and the Agent.
	groupRoomID := createPrivateRoom(t, env, alice, "Divider Group "+suffix, "group-divider-"+suffix)
	if addStatus, addBody := putRoomMember(t, env, alice, groupRoomID, agent.Actor.ID, "member"); addStatus != http.StatusOK && addStatus != http.StatusCreated {
		t.Fatalf("add Agent to Group Room status=%d body=%s", addStatus, addBody)
	}

	updatePath := "/v0/tenants/" + acmeTenant + "/agents/" + agent.Actor.ID
	listMessages := func(roomID string) []timelineMessageItem {
		t.Helper()
		code, _, raw := env.request(alice, http.MethodGet, "/v0/rooms/"+roomID+"/messages?limit=50", nil, "")
		if code != http.StatusOK {
			t.Fatalf("list messages room=%s status=%d body=%s", roomID, code, raw)
		}
		var page timelineMessageEnvelope
		decode(t, raw, &page)
		return page.Items
	}
	runtimeNoticeCount := func(items []timelineMessageItem) int {
		count := 0
		for _, item := range items {
			if item.MessageKind == "room_notice" && item.Notice != nil && item.Notice["type"] == "runtime_switched" {
				count++
			}
		}
		return count
	}

	// 1. Switch without source_room_id while Direct Room has no conversation history:
	// must NOT spam untouched empty Direct Rooms.
	status, _, body = env.request(alice, http.MethodPatch, updatePath, map[string]any{
		"expected_configuration_revision": 1,
		"runtime": map[string]any{
			"model":            "claude-sonnet-4-6",
			"reasoning_effort": "high",
			"placement": map[string]any{
				"type":               "local",
				"computer_id":        fixtureComputerID,
				"runtime_type":       "claude",
				"workspace_grant_id": "grant_files",
			},
		},
	}, "switch-empty-direct-"+suffix)
	if status != http.StatusOK {
		t.Fatalf("switch without source_room_id status=%d body=%s", status, body)
	}
	if got := runtimeNoticeCount(listMessages(directRoom.ID)); got != 0 {
		t.Fatalf("untouched empty Direct Room received %d runtime_switched notices, want 0", got)
	}

	// 2. Switch with source_room_id targeting the active group Room:
	// lands a structured runtime_switched notice in that Room.
	status, _, body = env.request(alice, http.MethodPatch, updatePath, map[string]any{
		"expected_configuration_revision": 2,
		"source_room_id":                  groupRoomID,
		"runtime": map[string]any{
			"model":            "gpt-5.4",
			"reasoning_effort": "medium",
			"placement": map[string]any{
				"type":               "local",
				"computer_id":        fixtureComputerID,
				"runtime_type":       "codex",
				"workspace_grant_id": "grant_files",
			},
		},
	}, "switch-group-room-"+suffix)
	if status != http.StatusOK {
		t.Fatalf("switch with source_room_id status=%d body=%s", status, body)
	}
	groupItems := listMessages(groupRoomID)
	if got := runtimeNoticeCount(groupItems); got != 1 {
		t.Fatalf("group Room runtime_switched notices=%d, want 1 (items=%+v)", got, groupItems)
	}
	var groupNotice timelineMessageItem
	for _, item := range groupItems {
		if item.Notice != nil && item.Notice["type"] == "runtime_switched" {
			groupNotice = item
		}
	}
	if groupNotice.Notice["from_runtime_type"] != "claude" ||
		groupNotice.Notice["from_model"] != "claude-sonnet-4-6" ||
		groupNotice.Notice["to_runtime_type"] != "codex" ||
		groupNotice.Notice["to_model"] != "gpt-5.4" ||
		groupNotice.Notice["scope"] != "agent" {
		t.Fatalf("unexpected group runtime_switched payload: %+v", groupNotice.Notice)
	}
	if strings.HasPrefix(strings.TrimSpace(groupNotice.RawMessage), "{") || !strings.Contains(groupNotice.RawMessage, "→") {
		t.Fatalf("expected human-readable fallback raw_message, got %q", groupNotice.RawMessage)
	}

	// 3. Profile-only / no-op runtime update (same runtime/model/effort):
	// must NOT emit a duplicate runtime_switched notice.
	status, _, body = env.request(alice, http.MethodPatch, updatePath, map[string]any{
		"expected_configuration_revision": 3,
		"source_room_id":                  groupRoomID,
		"instructions":                    "Updated prompt only.",
		"runtime": map[string]any{
			"model":            "gpt-5.4",
			"reasoning_effort": "medium",
			"placement": map[string]any{
				"type":               "local",
				"computer_id":        fixtureComputerID,
				"runtime_type":       "codex",
				"workspace_grant_id": "grant_files",
			},
		},
	}, "noop-runtime-"+suffix)
	if status != http.StatusOK {
		t.Fatalf("noop runtime update status=%d body=%s", status, body)
	}
	if got := runtimeNoticeCount(listMessages(groupRoomID)); got != 1 {
		t.Fatalf("no-op runtime update emitted extra notice: count=%d, want 1", got)
	}

	// 4. Once the Direct Room has conversation messages, a switch without
	// source_room_id lands in the Direct Room after the user message in order.
	env.createMessage(alice, directRoom.ID, "Let's review the migration plan.", "direct-first-msg-"+suffix)
	status, _, body = env.request(alice, http.MethodPatch, updatePath, map[string]any{
		"expected_configuration_revision": 4,
		"runtime": map[string]any{
			"model": "gemini-3.1-pro",
			"placement": map[string]any{
				"type":               "local",
				"computer_id":        fixtureComputerID,
				"runtime_type":       "antigravity",
				"workspace_grant_id": "grant_files",
			},
		},
	}, "switch-active-direct-"+suffix)
	if status != http.StatusOK {
		t.Fatalf("switch into active Direct Room status=%d body=%s", status, body)
	}
	directItems := listMessages(directRoom.ID)
	if len(directItems) < 2 {
		t.Fatalf("expected user message + runtime_switched notice in Direct Room, got %+v", directItems)
	}
	last := directItems[len(directItems)-1]
	if last.MessageKind != "room_notice" || last.Notice["type"] != "runtime_switched" ||
		last.Notice["from_runtime_type"] != "codex" || last.Notice["to_runtime_type"] != "antigravity" ||
		last.Notice["to_model"] != "gemini-3.1-pro" {
		t.Fatalf("unexpected final Direct Room notice: %+v", last)
	}
}

func TestContextCompactedNoticeInRunAndStandaloneIdempotency(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRuntimeStateTestEnv(t)

	submitted, err := env.service.SubmitTrustedTurn(t.Context(), agentruntimestate.SubmitTrustedTurnInput{
		ContextKey: env.contextKey,
		Epoch:      env.epoch,
		Inputs:     []agentruntimestate.RuntimeInput{runtimeInput("compact-divider-input", "trusted_turn", "", "compact me")},
	})
	if err != nil {
		t.Fatal(err)
	}
	claimed, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "compact-divider-claim", ContextKey: env.contextKey, Epoch: env.epoch,
	})
	if err != nil || claimed.Run == nil {
		t.Fatalf("claim: %+v %v", claimed, err)
	}

	recordOp := func(svc *agentruntimestate.Service, opID, usage string) {
		t.Helper()
		input := agentruntimestate.RecordRunOperationInput{
			ContextKey:  env.contextKey,
			Epoch:       env.epoch,
			RunID:       submitted.RunID,
			OperationID: opID,
			RuntimeType: "codex",
		}
		if usage != "" {
			input.Usage = json.RawMessage(usage)
		}
		if err := svc.RecordRunOperation(t.Context(), input); err != nil {
			t.Fatalf("RecordRunOperation(%s): %v", opID, err)
		}
	}

	// 1. In-run compaction with real pre/post token counts.
	const withTokensUsage = `[{"provider":"openai","model":"gpt-5.4","input":2000,"cache_read":48000,"cache_write":0,"output":1300,"compaction_count":1,"compaction_pre_tokens":195100,"compaction_post_tokens":51300}]`
	recordOp(env.service, "op-compact-with-tokens", "")
	recordOp(env.service, "op-compact-with-tokens", withTokensUsage)
	// Replay on a fresh service instance must NOT create a duplicate notice.
	restarted := agentruntimestate.New(env.pool)
	recordOp(restarted, "op-compact-with-tokens", withTokensUsage)

	// 2. In-run compaction with no token counts (graceful degradation, never fabricated).
	const degradedUsage = `[{"provider":"openai","model":"gpt-5.4","input":500,"cache_read":0,"cache_write":0,"output":120,"compaction_count":1}]`
	recordOp(env.service, "op-compact-degraded", "")
	recordOp(env.service, "op-compact-degraded", degradedUsage)

	// 3. Standalone periodic compaction via RecordUsageTotals with deterministic compact_id.
	standaloneInput := agentruntimestate.RecordUsageTotalsInput{
		RuntimeType:  "claude",
		Usage:        json.RawMessage(`[{"provider":"anthropic","model":"claude-opus-4-6","input":1200,"cache_read":0,"cache_write":0,"output":300,"compaction_count":1,"compaction_pre_tokens":148000,"compaction_post_tokens":39200}]`),
		TenantID:     acmeTenant,
		AgentActorID: "actor_acme_official",
		RoomID:       testRuntimeInboxRoom,
		WorkloadKind: "compaction",
		CompactID:    "cmp-standalone-dedup-1",
	}
	if err := env.service.RecordUsageTotals(t.Context(), standaloneInput); err != nil {
		t.Fatalf("RecordUsageTotals first: %v", err)
	}
	if err := restarted.RecordUsageTotals(t.Context(), standaloneInput); err != nil {
		t.Fatalf("RecordUsageTotals replay: %v", err)
	}

	rows, err := env.pool.Query(t.Context(), `
		SELECT id, body, notice
		FROM messages
		WHERE room_id = $1 AND message_kind = 'room_notice'
		ORDER BY room_seq ASC
	`, testRuntimeInboxRoom)
	if err != nil {
		t.Fatalf("query room notices: %v", err)
	}
	defer rows.Close()

	type noticeRow struct {
		id         string
		rawMessage string
		payload    map[string]any
	}
	var notices []noticeRow
	for rows.Next() {
		var id, raw string
		var payloadBytes []byte
		if err := rows.Scan(&id, &raw, &payloadBytes); err != nil {
			t.Fatal(err)
		}
		var payload map[string]any
		if err := json.Unmarshal(payloadBytes, &payload); err != nil {
			t.Fatal(err)
		}
		if payload["type"] == "context_compacted" {
			notices = append(notices, noticeRow{id: id, rawMessage: raw, payload: payload})
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if len(notices) != 3 {
		t.Fatalf("context_compacted notice count=%d, want 3 (notices=%+v)", len(notices), notices)
	}

	// Verify 1st notice: auto in-run compaction with real pre/post tokens.
	if notices[0].payload["trigger"] != "auto" ||
		notices[0].payload["runtime_type"] != "codex" ||
		notices[0].payload["model"] != "gpt-5.4" ||
		notices[0].payload["tokens_before"] != float64(195100) ||
		notices[0].payload["tokens_after"] != float64(51300) {
		t.Fatalf("unexpected 1st compaction notice: %+v", notices[0])
	}
	if !strings.Contains(notices[0].rawMessage, "195.1k") || !strings.Contains(notices[0].rawMessage, "51.3k") {
		t.Fatalf("unexpected 1st fallback text: %q", notices[0].rawMessage)
	}

	// Verify 2nd notice: degraded compaction omits token fields cleanly.
	if notices[1].payload["trigger"] != "auto" {
		t.Fatalf("unexpected 2nd compaction trigger: %+v", notices[1])
	}
	if _, hasBefore := notices[1].payload["tokens_before"]; hasBefore {
		t.Fatalf("degraded compaction must not fabricate tokens_before: %+v", notices[1])
	}
	if _, hasAfter := notices[1].payload["tokens_after"]; hasAfter {
		t.Fatalf("degraded compaction must not fabricate tokens_after: %+v", notices[1])
	}

	// Verify 3rd notice: periodic standalone compaction deduplicated by compact_id.
	if notices[2].payload["trigger"] != "periodic" ||
		notices[2].payload["runtime_type"] != "claude" ||
		notices[2].payload["model"] != "claude-opus-4-6" ||
		notices[2].payload["tokens_before"] != float64(148000) ||
		notices[2].payload["tokens_after"] != float64(39200) {
		t.Fatalf("unexpected 3rd compaction notice: %+v", notices[2])
	}
}
