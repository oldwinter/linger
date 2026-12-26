package collaboration

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
)

func TestMessageActivityRecordMatchesNativeTurn(t *testing.T) {
	t.Parallel()
	callIDs := map[string]struct{}{"call-target": {}}
	turnIDs := map[string]struct{}{"turn-target": {}}
	tests := []struct {
		name   string
		record roomagent.RuntimeHistoryRecord
		want   bool
	}{
		{name: "same turn reasoning", record: roomagent.RuntimeHistoryRecord{TurnID: "turn-target", Category: "reasoning"}, want: true},
		{name: "same turn tool", record: roomagent.RuntimeHistoryRecord{TurnID: "turn-target", ToolCallID: "call-target"}, want: true},
		{name: "same call other turn", record: roomagent.RuntimeHistoryRecord{TurnID: "turn-other", ToolCallID: "call-target"}, want: false},
		{name: "other turn", record: roomagent.RuntimeHistoryRecord{TurnID: "turn-other"}, want: false},
		{name: "same call without turn", record: roomagent.RuntimeHistoryRecord{ToolCallID: "call-target"}, want: true},
		{name: "other call without turn", record: roomagent.RuntimeHistoryRecord{ToolCallID: "call-other"}, want: false},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := messageActivityRecordMatches(test.record, callIDs, turnIDs); got != test.want {
				t.Fatalf("match=%t want=%t", got, test.want)
			}
		})
	}
}

func TestMessageActivityRecordFallsBackToExactCallWithoutNativeTurn(t *testing.T) {
	t.Parallel()
	callIDs := map[string]struct{}{"call-target": {}}
	if !messageActivityRecordMatches(roomagent.RuntimeHistoryRecord{ToolCallID: "call-target"}, callIDs, nil) {
		t.Fatal("exact tool call did not match")
	}
	if messageActivityRecordMatches(roomagent.RuntimeHistoryRecord{ToolCallID: "call-other"}, callIDs, nil) {
		t.Fatal("unrelated tool call matched")
	}
}

func TestMessageActivityHistoryReadsTheCompleteExactNativeTurn(t *testing.T) {
	t.Parallel()
	inspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
		"": {
			Status: "available", ProviderKind: "codex", PreviousCursor: "earlier",
			Records: []roomagent.RuntimeHistoryRecord{
				{Ordinal: 4, TurnID: "turn-target", Category: "reasoning"},
				{Ordinal: 5, TurnID: "turn-target", Category: "message"},
				{Ordinal: 6, TurnID: "turn-neighbor", Category: "message"},
			},
		},
		"earlier": {
			Status: "available", ProviderKind: "codex",
			Records: []roomagent.RuntimeHistoryRecord{
				{Ordinal: 0, Category: "lifecycle"},
				{Ordinal: 1, TurnID: "turn-target", Category: "message"},
				{Ordinal: 2, TurnID: "turn-target", ToolCallID: "call-target", Category: "tool_call"},
				{Ordinal: 3, TurnID: "turn-target", ToolCallID: "call-target", Category: "tool_result"},
			},
		},
	}}
	target := roomagent.RuntimeContextTarget{TenantID: "tenant-1", ContextKey: "context-1"}
	activityIDs := map[string]struct{}{"call-target": {}}

	identity, err := findMessageActivityIdentity(context.Background(), inspector, target, activityIDs, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, found := identity.turnIDs["turn-target"]; !found {
		t.Fatalf("turn IDs=%v", identity.turnIDs)
	}
	records, truncated, err := readMessageActivityRecords(context.Background(), inspector, target, identity)
	if err != nil {
		t.Fatal(err)
	}
	if truncated {
		t.Fatal("ordinary exact turn was truncated")
	}
	ordinals := make([]int, 0, len(records))
	for _, record := range records {
		ordinals = append(ordinals, record.Ordinal)
	}
	want := []int{1, 2, 3, 4, 5}
	if len(ordinals) != len(want) {
		t.Fatalf("ordinals=%v want=%v", ordinals, want)
	}
	for index := range want {
		if ordinals[index] != want[index] {
			t.Fatalf("ordinals=%v want=%v", ordinals, want)
		}
	}
}

func TestMessageActivityHistoryUsesPersistedNativeActivities(t *testing.T) {
	t.Parallel()
	inspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
		"": {Status: "available", ProviderKind: "codex", Records: []roomagent.RuntimeHistoryRecord{
			{Ordinal: 1, TurnID: "target-turn", ToolCallID: "call_cli", Category: "tool_call"},
			{Ordinal: 2, TurnID: "target-turn", Category: "reasoning"},
			{Ordinal: 3, TurnID: "other-turn", ToolCallID: "call_other", Category: "tool_call"},
		}},
	}}
	// A native activity ID: "native-" and the SHA-256 of the tool-call ID.
	for _, activityID := range []string{
		"native-" + "fc510e7a61a20c005db8225b6f1412ae2a8c2c0da9761b75e4667b1d692f676e",
		"call_cli", // Host Claude tool-use ID.
		"activity-" + "e3bb0c30dd84b186f252f69cd20cc9c5", // Local Computer, stable across recovery.
	} {
		activities := map[string]struct{}{activityID: {}}
		identity, err := findMessageActivityIdentity(context.Background(), inspector, roomagent.RuntimeContextTarget{}, activities, nil, []string{"operation_local"})
		if err != nil {
			t.Fatal(err)
		}
		records, _, err := readMessageActivityRecords(context.Background(), inspector, roomagent.RuntimeContextTarget{}, identity)
		if err != nil || len(records) != 2 || records[0].TurnID != "target-turn" || records[1].TurnID != "target-turn" {
			t.Fatalf("activity=%s records=%+v err=%v", activityID, records, err)
		}
	}
}

func TestMessageActivityHistoryReadsRecordedTurnWithoutLinkedCall(t *testing.T) {
	t.Parallel()
	// The published activity names a nested call the native history never
	// records, as Codex code mode does; the Run's recorded turn still links.
	inspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
		"": {Status: "available", ProviderKind: "codex", Records: []roomagent.RuntimeHistoryRecord{
			{Ordinal: 1, TurnID: "turn-earlier", Category: "message"},
			{Ordinal: 2, TurnID: "turn-run", Category: "lifecycle"},
			{Ordinal: 3, TurnID: "turn-run", ToolCallID: "call_outer", Category: "tool_call"},
			{Ordinal: 4, TurnID: "turn-run", ToolCallID: "call_outer", Category: "tool_result"},
			{Ordinal: 5, TurnID: "turn-run", Category: "message"},
		}},
	}}
	activities := map[string]struct{}{"activity-0123456789abcdef0123456789abcdef": {}}
	runTurns := []string{"turn-run", "turn-unrecorded"}
	identity, err := findMessageActivityIdentity(context.Background(), inspector, roomagent.RuntimeContextTarget{}, activities, runTurns, []string{"operation_local"})
	if err != nil {
		t.Fatal(err)
	}
	if len(identity.turnIDs) != 1 {
		t.Fatalf("turn IDs=%v, want only the turn the native history records", identity.turnIDs)
	}
	records, _, err := readMessageActivityRecords(context.Background(), inspector, roomagent.RuntimeContextTarget{}, identity)
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 4 || records[0].Ordinal != 2 || records[3].Ordinal != 5 {
		t.Fatalf("records=%+v", records)
	}
}

func TestMessageActivityHistoryKeepsLinkedCallsAnOlderDaemonLeftWithoutTurn(t *testing.T) {
	t.Parallel()
	// A Daemon that does not carry Codex turns forward stamps only the
	// lifecycle records; its linked calls still belong to the Run.
	inspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
		"": {Status: "available", ProviderKind: "codex", Records: []roomagent.RuntimeHistoryRecord{
			{Ordinal: 1, TurnID: "turn-run", Category: "lifecycle"},
			{Ordinal: 2, ToolCallID: "call-target", Category: "tool_call"},
			{Ordinal: 3, ToolCallID: "call-target", Category: "tool_result"},
			{Ordinal: 4, ToolCallID: "call-other", Category: "tool_call"},
			{Ordinal: 5, TurnID: "turn-run", Category: "lifecycle"},
		}},
	}}
	activities := map[string]struct{}{"call-target": {}}
	identity, err := findMessageActivityIdentity(context.Background(), inspector, roomagent.RuntimeContextTarget{}, activities, []string{"turn-run"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	records, _, err := readMessageActivityRecords(context.Background(), inspector, roomagent.RuntimeContextTarget{}, identity)
	if err != nil {
		t.Fatal(err)
	}
	ordinals := make([]int, 0, len(records))
	for _, record := range records {
		ordinals = append(ordinals, record.Ordinal)
	}
	if want := []int{1, 2, 3, 5}; fmt.Sprint(ordinals) != fmt.Sprint(want) {
		t.Fatalf("ordinals=%v want=%v", ordinals, want)
	}
}

func TestMessageActivityHistoryLinksPiAndAntigravityHashedCallsAndMultiTurnIsolation(t *testing.T) {
	t.Parallel()
	hashActivity := func(opID, prefix, rawCallID string) string {
		callDigest := sha256.Sum256([]byte(rawCallID))
		invocationID := prefix + hex.EncodeToString(callDigest[:])
		localDigest := sha256.Sum256([]byte(opID + "\x00" + invocationID))
		return "activity-" + hex.EncodeToString(localDigest[:16])
	}

	t.Run("pi hashed call links in-flight toolCall without waiting for toolResult", func(t *testing.T) {
		inspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
			"": {Status: "available", ProviderKind: "pi", Records: []roomagent.RuntimeHistoryRecord{
				{Ordinal: 1, TurnID: "u1", Category: "message", Role: "user"},
				{
					Ordinal: 2, TurnID: "u1", Category: "message", Role: "assistant",
					NativeRecord: map[string]any{
						"type": "message",
						"message": map[string]any{
							"role": "assistant",
							"content": []any{
								map[string]any{"type": "toolCall", "id": "pi_native_call_1", "name": "read"},
							},
						},
					},
				},
				{Ordinal: 3, TurnID: "u2", Category: "message", Role: "user"},
				{Ordinal: 4, TurnID: "u2", Category: "message", Role: "assistant"},
			}},
		}}
		activities := map[string]struct{}{hashActivity("op-pi", "pi-call-", "pi_native_call_1"): {}}
		identity, err := findMessageActivityIdentity(context.Background(), inspector, roomagent.RuntimeContextTarget{}, activities, nil, []string{"op-pi"})
		if err != nil {
			t.Fatal(err)
		}
		records, _, err := readMessageActivityRecords(context.Background(), inspector, roomagent.RuntimeContextTarget{}, identity)
		if err != nil {
			t.Fatal(err)
		}
		if len(records) != 2 || records[0].Ordinal != 1 || records[1].Ordinal != 2 {
			t.Fatalf("pi in-flight records = %+v, want ordinals [1, 2]", records)
		}
	})

	t.Run("antigravity hashed call links planner tool_calls and isolates turns", func(t *testing.T) {
		inspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
			"": {Status: "available", ProviderKind: "antigravity", Records: []roomagent.RuntimeHistoryRecord{
				{Ordinal: 0, TurnID: "step-0", Category: "message", Role: "user"},
				{
					Ordinal: 1, TurnID: "step-0", Category: "tool_call", ToolCallID: "agy_call_first",
					NativeRecord: map[string]any{
						"type": "PLANNER_RESPONSE",
						"tool_calls": []any{
							map[string]any{"id": "agy_call_first", "name": "view_file"},
							map[string]any{"id": "agy_call_second", "name": "run_command"},
						},
					},
				},
				{Ordinal: 2, TurnID: "step-0", Category: "tool_result", ToolCallID: "agy_call_second"},
				{Ordinal: 3, TurnID: "step-3", Category: "message", Role: "user"},
				{Ordinal: 4, TurnID: "step-3", Category: "message", Role: "assistant"},
			}},
		}}
		activities := map[string]struct{}{hashActivity("op-agy", "antigravity-call-", "agy_call_second"): {}}
		identity, err := findMessageActivityIdentity(context.Background(), inspector, roomagent.RuntimeContextTarget{}, activities, nil, []string{"op-agy"})
		if err != nil {
			t.Fatal(err)
		}
		records, _, err := readMessageActivityRecords(context.Background(), inspector, roomagent.RuntimeContextTarget{}, identity)
		if err != nil {
			t.Fatal(err)
		}
		if len(records) != 3 || records[0].Ordinal != 0 || records[2].Ordinal != 2 {
			t.Fatalf("antigravity records = %+v, want ordinals [0, 1, 2]", records)
		}
	})

	t.Run("unmatched run never inherits neighboring turn records", func(t *testing.T) {
		inspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
			"": {Status: "available", ProviderKind: "antigravity", Records: []roomagent.RuntimeHistoryRecord{
				{Ordinal: 0, TurnID: "antigravity-turn-1", Category: "message", Role: "user"},
				{Ordinal: 1, TurnID: "antigravity-turn-1", Category: "tool_call"},
				{Ordinal: 2, TurnID: "antigravity-turn-1", Category: "tool_result"},
				{Ordinal: 3, TurnID: "antigravity-turn-2", Category: "message", Role: "user"},
				{Ordinal: 4, TurnID: "antigravity-turn-2", Category: "message", Role: "assistant"},
			}},
		}}
		// Matching run 2 (no-tool turn) selects only ordinals 3 and 4.
		identity2, err := findMessageActivityIdentity(context.Background(), inspector, roomagent.RuntimeContextTarget{}, nil, []string{"antigravity-turn-2"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		records2, _, err := readMessageActivityRecords(context.Background(), inspector, roomagent.RuntimeContextTarget{}, identity2)
		if err != nil || len(records2) != 2 || records2[0].Ordinal != 3 || records2[1].Ordinal != 4 {
			t.Fatalf("run 2 records = %+v err=%v, want ordinals [3, 4]", records2, err)
		}
		// Unmatched run 3 returns 0 records.
		identity3, err := findMessageActivityIdentity(context.Background(), inspector, roomagent.RuntimeContextTarget{}, nil, []string{"antigravity-turn-missing"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		records3, _, err := readMessageActivityRecords(context.Background(), inspector, roomagent.RuntimeContextTarget{}, identity3)
		if err != nil || len(records3) != 0 {
			t.Fatalf("unmatched run inherited neighbor records: %+v err=%v", records3, err)
		}
	})

	t.Run("includeInstructions omits instructions by default and surfaces sanitized blocks on opt-in", func(t *testing.T) {
		inspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
			"": {
				Status:       "available",
				ProviderKind: "claude",
				Instructions: &roomagent.RuntimeHistoryInstructions{
					Status: "available",
					Source: "claude_transcript",
					Blocks: []roomagent.RuntimeHistoryInstructionBlock{
						{
							RecordOrdinal: 0,
							RecordType:    "system_prompt",
							Field:         "system",
							Text:          "Redacted system instructions",
						},
					},
				},
				Records: []roomagent.RuntimeHistoryRecord{
					{Ordinal: 1, TurnID: "turn-1", Category: "tool_call", ToolCallID: "call-1"},
				},
			},
		}}
		identity, err := findMessageActivityIdentity(
			context.Background(),
			inspector,
			roomagent.RuntimeContextTarget{},
			map[string]struct{}{"call-1": {}},
			[]string{"turn-1"},
			nil,
		)
		if err != nil {
			t.Fatal(err)
		}
		records, truncated, err := readMessageActivityRecords(context.Background(), inspector, roomagent.RuntimeContextTarget{}, identity)
		if err != nil {
			t.Fatal(err)
		}
		withoutInstructions := messageActivityLogFromIdentity(identity, records, truncated, false, "run-1")
		if withoutInstructions.Instructions != nil {
			t.Fatalf("expected nil instructions by default, got %+v", withoutInstructions.Instructions)
		}
		if withoutInstructions.RunId == nil || *withoutInstructions.RunId != "run-1" {
			t.Fatalf("expected run_id=run-1, got %v", withoutInstructions.RunId)
		}
		withInstructions := messageActivityLogFromIdentity(identity, records, truncated, true, "run-1")
		if withInstructions.Instructions == nil ||
			withInstructions.Instructions.Status != "available" ||
			withInstructions.Instructions.Source != "claude_transcript" ||
			len(withInstructions.Instructions.Blocks) != 1 ||
			withInstructions.Instructions.Blocks[0].Text != "Redacted system instructions" {
			t.Fatalf("unexpected instructions payload: %+v", withInstructions.Instructions)
		}
	})

	t.Run("includeInstructions omits instructions when no records match and isolates cross-turn developer_message blocks (P0-3)", func(t *testing.T) {
		inspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
			"": {
				Status:       "available",
				ProviderKind: "codex",
				Instructions: &roomagent.RuntimeHistoryInstructions{
					Status: "available",
					Source: "codex_rollout",
					Blocks: []roomagent.RuntimeHistoryInstructionBlock{
						{
							RecordOrdinal: 0,
							RecordType:    "session_meta",
							Field:         "base_instructions",
							Text:          "Base session rules",
						},
						{
							RecordOrdinal: 1,
							RecordType:    "response_item",
							Field:         "developer_message",
							Text:          "Turn 1 private developer prompt",
						},
						{
							RecordOrdinal: 5,
							RecordType:    "response_item",
							Field:         "developer_message",
							Text:          "Turn 2 matching developer prompt",
						},
						{
							RecordOrdinal: 9,
							RecordType:    "response_item",
							Field:         "developer_message",
							Text:          "Turn 3 future developer prompt",
						},
					},
				},
				Records: []roomagent.RuntimeHistoryRecord{
					{Ordinal: 1, TurnID: "turn-1", Category: "message", Role: "user"},
					{Ordinal: 2, TurnID: "turn-1", Category: "tool_call", ToolCallID: "call-1"},
					{Ordinal: 5, TurnID: "turn-2", Category: "message", Role: "user"},
					{Ordinal: 6, TurnID: "turn-2", Category: "tool_call", ToolCallID: "call-2"},
					{Ordinal: 7, TurnID: "turn-2", Category: "message", Role: "assistant"},
					{Ordinal: 9, TurnID: "turn-3", Category: "message", Role: "user"},
				},
			},
		}}

		// Unmatched request returns zero records and must omit instructions completely.
		unmatchedID, err := findMessageActivityIdentity(context.Background(), inspector, roomagent.RuntimeContextTarget{}, nil, []string{"turn-missing"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		unmatchedRecords, _, err := readMessageActivityRecords(context.Background(), inspector, roomagent.RuntimeContextTarget{}, unmatchedID)
		if err != nil {
			t.Fatal(err)
		}
		unmatchedLog := messageActivityLogFromIdentity(unmatchedID, unmatchedRecords, false, true, "run-missing")
		if unmatchedLog.Instructions != nil {
			t.Fatalf("unmatched run must omit instructions, got %+v", unmatchedLog.Instructions)
		}

		// Turn 2 receives session_meta + turn-2 developer_message only; turn-1 and turn-3 developer_message are stripped.
		turn2ID, err := findMessageActivityIdentity(context.Background(), inspector, roomagent.RuntimeContextTarget{}, map[string]struct{}{"call-2": {}}, []string{"turn-2"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		turn2Records, _, err := readMessageActivityRecords(context.Background(), inspector, roomagent.RuntimeContextTarget{}, turn2ID)
		if err != nil {
			t.Fatal(err)
		}
		turn2Log := messageActivityLogFromIdentity(turn2ID, turn2Records, false, true, "run-2")
		if turn2Log.Instructions == nil || turn2Log.Instructions.Status != "available" {
			t.Fatalf("expected available instructions for turn 2, got %+v", turn2Log.Instructions)
		}
		if len(turn2Log.Instructions.Blocks) != 2 {
			t.Fatalf("expected 2 blocks (session_meta + turn 2), got %+v", turn2Log.Instructions.Blocks)
		}
		joined := turn2Log.Instructions.Blocks[0].Text + "\n" + turn2Log.Instructions.Blocks[1].Text
		if strings.Contains(joined, "Turn 1 private") || strings.Contains(joined, "Turn 3 future") {
			t.Fatalf("cross-turn developer_message leaked: %s", joined)
		}
		if !strings.Contains(joined, "Base session rules") || !strings.Contains(joined, "Turn 2 matching") {
			t.Fatalf("missing expected turn-2 instructions: %s", joined)
		}
	})

	t.Run("includeInstructions excludes unmatched gap ordinal 6 when matched records are 5 and 7 (P0-1)", func(t *testing.T) {
		identity := messageActivityIdentity{
			status:       "available",
			providerKind: "codex",
			turnIDs:      map[string]struct{}{"turn-A": {}},
			instructions: &roomagent.RuntimeHistoryInstructions{
				Status: "available",
				Source: "codex_rollout",
				Blocks: []roomagent.RuntimeHistoryInstructionBlock{
					{RecordOrdinal: 0, RecordType: "session_meta", Field: "base_instructions", Text: "Session base"},
					{RecordOrdinal: 5, RecordType: "response_item", Field: "developer_message", Text: "Authorized turn A prompt"},
					{RecordOrdinal: 6, RecordType: "response_item", Field: "developer_message", Text: "Interleaved turn B SECRET prompt"},
					{RecordOrdinal: 7, RecordType: "response_item", Field: "developer_message", Text: "Authorized turn A follow-up"},
				},
			},
		}
		matched := []roomagent.RuntimeHistoryRecord{
			{Ordinal: 5, TurnID: "turn-A", Category: "message"},
			{Ordinal: 7, TurnID: "turn-A", Category: "tool_call"},
		}
		out := messageActivityLogFromIdentity(identity, matched, false, true, "run-gap")
		if out.Instructions == nil || len(out.Instructions.Blocks) != 3 {
			t.Fatalf("expected 3 blocks (0, 5, 7) excluding gap 6, got %+v", out.Instructions)
		}
		for _, block := range out.Instructions.Blocks {
			if block.RecordOrdinal == 6 || strings.Contains(block.Text, "Interleaved turn B SECRET") {
				t.Fatalf("gap ordinal 6 leaked into response: %+v", block)
			}
		}
	})

	t.Run("includeInstructions enforces recorded turn boundary on reused call ID and omits on unmapped multi-turn ambiguity (P0-1, P1-5)", func(t *testing.T) {
		opID := "op-local-1"
		localDigest := sha256.Sum256([]byte(opID + "\x00" + "call-reused"))
		hashedActivityID := "activity-" + hex.EncodeToString(localDigest[:16])

		inspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
			"": {
				Status:       "available",
				ProviderKind: "codex",
				Instructions: &roomagent.RuntimeHistoryInstructions{
					Status: "available",
					Source: "codex_rollout",
					Blocks: []roomagent.RuntimeHistoryInstructionBlock{
						{RecordOrdinal: 0, RecordType: "session_meta", Field: "base_instructions", Text: "Session base"},
						{RecordOrdinal: 1, RecordType: "response_item", Field: "developer_message", Text: "Turn A authorized prompt"},
						{RecordOrdinal: 5, RecordType: "response_item", Field: "developer_message", Text: "Turn B UNAUTHORIZED prompt"},
					},
				},
				Records: []roomagent.RuntimeHistoryRecord{
					{Ordinal: 1, TurnID: "turn-A", Category: "message", Role: "developer"},
					{Ordinal: 2, TurnID: "turn-A", Category: "tool_call", ToolCallID: "call-reused"},
					{Ordinal: 3, TurnID: "turn-A", Category: "tool_result", ToolCallID: "call-reused"},
					{Ordinal: 5, TurnID: "turn-B", Category: "message", Role: "developer"},
					{Ordinal: 6, TurnID: "turn-B", Category: "tool_call", ToolCallID: "call-reused"},
					{Ordinal: 7, TurnID: "turn-B", Category: "tool_result", ToolCallID: "call-reused"},
				},
			},
		}}

		// Case 1: Authoritative turn-A is recorded; turn-B reuses call-reused.
		// Must NOT expand turnIDs to turn-B or return turn-B developer_message,
		// and MUST attach correlated operation-hashed activity_id to turn-A's tool records (P1-5).
		activities := map[string]struct{}{hashedActivityID: {}}
		identityA, err := findMessageActivityIdentity(
			context.Background(),
			inspector,
			roomagent.RuntimeContextTarget{},
			activities,
			[]string{"turn-A"},
			[]string{opID},
		)
		if err != nil {
			t.Fatal(err)
		}
		if _, leakedTurn := identityA.turnIDs["turn-B"]; leakedTurn {
			t.Fatalf("reused call ID expanded authoritative turnIDs into turn-B: %v", identityA.turnIDs)
		}
		recordsA, _, err := readMessageActivityRecords(context.Background(), inspector, roomagent.RuntimeContextTarget{}, identityA)
		if err != nil {
			t.Fatal(err)
		}
		logA := messageActivityLogFromIdentity(identityA, recordsA, false, true, "run-A")
		if logA.Instructions == nil || len(logA.Instructions.Blocks) != 2 {
			t.Fatalf("expected 2 instruction blocks (base + turn-A), got %+v", logA.Instructions)
		}
		for _, blk := range logA.Instructions.Blocks {
			if strings.Contains(blk.Text, "Turn B UNAUTHORIZED") {
				t.Fatalf("leaked turn-B developer_message: %+v", blk)
			}
		}
		sawCorrelatedActivity := false
		for _, rec := range logA.Records {
			if rec.TurnId != nil && *rec.TurnId == "turn-B" {
				t.Fatalf("leaked turn-B record into turn-A log: %+v", rec)
			}
			if rec.Category == "tool_call" && rec.ActivityId != nil && *rec.ActivityId == hashedActivityID {
				sawCorrelatedActivity = true
			}
		}
		if !sawCorrelatedActivity {
			t.Fatalf("expected correlated activity_id %q on tool_call record, got %+v", hashedActivityID, logA.Records)
		}

		// Case 2: No authoritative runTurnIDs recorded and reused call ID spans turn-A + turn-B.
		// Instructions MUST be omitted fail-closed (nil).
		identityAmbiguous, err := findMessageActivityIdentity(
			context.Background(),
			inspector,
			roomagent.RuntimeContextTarget{},
			activities,
			nil,
			[]string{opID},
		)
		if err != nil {
			t.Fatal(err)
		}
		recordsAmbiguous, _, err := readMessageActivityRecords(context.Background(), inspector, roomagent.RuntimeContextTarget{}, identityAmbiguous)
		if err != nil {
			t.Fatal(err)
		}
		logAmbiguous := messageActivityLogFromIdentity(identityAmbiguous, recordsAmbiguous, false, true, "run-ambig")
		if logAmbiguous.Instructions != nil {
			t.Fatalf("expected fail-closed nil instructions when unmapped call spans multiple turns, got %+v", logAmbiguous.Instructions)
		}
	})

	t.Run("includeInstructions applies defense-in-depth redaction for headers, quoted env, prefixed set-cookie JSON, dynamic keys, truncated secrets, and byte budget (P0-2, P0-3)", func(t *testing.T) {
		hugeTail := strings.Repeat("x", maxMessageActivityInstructionsBytes+4096)
		secretPrompt := strings.Join([]string{
			"svc=th_svc_superSecretValue999.sig123",
			`API_KEY="DEMO_QUOTED_KEY"`,
			`SECRET='DEMO_SINGLE_QUOTE_SECRET'`,
			"Authorization: Basic dXNlcjpwYXNz",
			"Authorization=[REDACTED] legacyAuthTail444",
			"jwt=eyJhbGc.eyJzdWI.c2lnMTIz",
			"Cookie: a=1; session=secretCookieVal; c=3",
			"Cookie=[REDACTED]; b=legacyCookieTail555",
			"Set-Cookie: sid=anotherSecret; HttpOnly",
			`prefix {"set-cookie":["a=multiCookieA; HttpOnly","b=multiCookieB"],"safe":"keep-me"}`,
			`{"authorization":"Bearer jsonAuth666","cookie":"k=v; s=jsonCookie777","api_key":"jsonKey888","th_svc_dynKeySecret99":"dynKeyVal99"}`,
			"-----BEGIN PRIVATE KEY-----\nSECRET_PEM_BODY\n-----END PRIVATE KEY-----",
			hugeTail,
		}, "\n")
		identity := messageActivityIdentity{
			status:        "available",
			providerKind:  "codex",
			recordedTurns: map[string]struct{}{"turn-1": {}},
			turnIDs:       map[string]struct{}{"turn-1": {}},
			instructions: &roomagent.RuntimeHistoryInstructions{
				Status: "available",
				Source: "codex_rollout",
				Blocks: []roomagent.RuntimeHistoryInstructionBlock{
					{RecordOrdinal: 1, RecordType: "response_item", Field: "developer_message", Text: secretPrompt},
				},
			},
		}
		records := []roomagent.RuntimeHistoryRecord{{Ordinal: 1, TurnID: "turn-1", Category: "message"}}
		out := messageActivityLogFromIdentity(identity, records, false, true, "run-redact")
		if out.Instructions == nil || len(out.Instructions.Blocks) != 1 {
			t.Fatalf("expected 1 redacted instruction block, got %+v", out.Instructions)
		}
		if out.Instructions.Truncated == nil || !*out.Instructions.Truncated {
			t.Fatalf("expected Truncated=true for oversized instructions, got %+v", out.Instructions.Truncated)
		}
		text := out.Instructions.Blocks[0].Text
		if len(text) > maxMessageActivityInstructionsBytes {
			t.Fatalf("instructions exceeded byte budget: %d > %d", len(text), maxMessageActivityInstructionsBytes)
		}
		for _, secret := range []string{
			"th_svc_superSecretValue999",
			"DEMO_QUOTED_KEY",
			"DEMO_SINGLE_QUOTE_SECRET",
			"dXNlcjpwYXNz",
			"legacyAuthTail444",
			"eyJhbGc.eyJzdWI.c2lnMTIz",
			"secretCookieVal",
			"legacyCookieTail555",
			"anotherSecret",
			"multiCookieA",
			"multiCookieB",
			"jsonAuth666",
			"jsonCookie777",
			"jsonKey888",
			"th_svc_dynKeySecret99",
			"dynKeyVal99",
			"SECRET_PEM_BODY",
		} {
			if strings.Contains(text, secret) {
				t.Fatalf("leaked secret %q in instruction text: %s", secret, text[:min(len(text), 600)])
			}
		}
		if !strings.Contains(text, `"safe":"keep-me"`) {
			t.Fatalf("expected non-secret JSON field to remain intact, got %s", text[:min(len(text), 600)])
		}

		// Verify truncated / unclosed sensitive payloads fail closed with zero leakage.
		for _, tc := range []struct {
			input     string
			forbidden []string
		}{
			{`truncated {"cookie": "sid=unclosedCookieSecret11`, []string{"unclosedCookieSecret11"}},
			{`truncated {"tokens": ["unclosedTokA", "unclosedTokB`, []string{"unclosedTokA", "unclosedTokB"}},
			{`API_KEY="unclosedQuotedEnvVal77`, []string{"unclosedQuotedEnvVal77"}},
			{`prefix {"set-cookie":["a=unclosedArr1", "b=unclosedArr2`, []string{"unclosedArr1", "unclosedArr2"}},
		} {
			got := redactMessageActivityInstructionText(tc.input)
			for _, secret := range tc.forbidden {
				if strings.Contains(got, secret) {
					t.Fatalf("truncated payload leaked %q: %s", secret, got)
				}
			}
		}
	})

	t.Run("sanitizes legacy Daemon redacted_fields.path as RFC 6901 JSON Pointer (P0-1)", func(t *testing.T) {
		identity := messageActivityIdentity{
			status:       "available",
			providerKind: "codex",
			turnIDs:      map[string]struct{}{"turn-1": {}},
		}
		records := []roomagent.RuntimeHistoryRecord{
			{
				Ordinal:    1,
				TurnID:     "turn-1",
				Category:   "tool_call",
				NativeType: "function_call",
				RedactedFields: []roomagent.RuntimeHistoryRedactedField{
					{Path: "/arguments/th_svc_legacyTeamHubKey", Reason: "secret"},
					{Path: "/headers/x~1th_svc_escapedTH~01", Reason: "secret"},
					{Path: "/headers/th_svc_a~1b", Reason: "secret"},
					{Path: "/files/~1Users~1alice~1private~1key.pem", Reason: "physical_path"},
					{Path: "/payload/a~1b/api_key", Reason: "secret"},
				},
			},
		}
		out := messageActivityLogFromIdentity(identity, records, false, false, "run-legacy-path")
		if len(out.Records) != 1 || len(out.Records[0].RedactedFields) != 5 {
			t.Fatalf("unexpected redacted fields: %+v", out.Records)
		}
		got := make([]string, 0, 5)
		for _, rf := range out.Records[0].RedactedFields {
			got = append(got, rf.Path)
			for _, forbidden := range []string{"th_svc_legacyTeamHubKey", "th_svc_escapedTH", "th_svc_a", "alice"} {
				if strings.Contains(rf.Path, forbidden) {
					t.Fatalf("redacted_fields.path leaked %q: %q", forbidden, rf.Path)
				}
			}
		}
		want := []string{
			"/arguments/[REDACTED]",
			"/headers/[REDACTED]",
			"/headers/[REDACTED]",
			"/files/[REDACTED_PATH]",
			"/payload/a~1b/api_key",
		}
		if fmt.Sprint(got) != fmt.Sprint(want) {
			t.Fatalf("sanitized paths = %v, want %v", got, want)
		}
	})

	t.Run("attaches ordered per-block call_activity_ids for Antigravity PLANNER_RESPONSE dual calls (P1-2)", func(t *testing.T) {
		act1 := hashActivity("op-agy-1", "antigravity-call-", "agy_call_1")
		act2 := hashActivity("op-agy-1", "antigravity-call-", "agy_call_2")
		inspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
			"": {
				Status:       "available",
				ProviderKind: "antigravity",
				Records: []roomagent.RuntimeHistoryRecord{
					{
						Ordinal:    1,
						TurnID:     "step-1",
						Category:   "tool_call",
						ToolCallID: "agy_call_1",
						NativeRecord: map[string]any{
							"type": "PLANNER_RESPONSE",
							"tool_calls": []any{
								map[string]any{"id": "agy_call_1", "name": "view_file"},
								map[string]any{"id": "agy_call_2", "name": "run_command"},
							},
						},
					},
				},
			},
		}}
		ordinals := map[string]int64{act1: 10, act2: 12}
		identity, err := findMessageActivityIdentityWithOrdinals(
			context.Background(),
			inspector,
			roomagent.RuntimeContextTarget{},
			ordinals,
			[]string{"step-1"},
			[]string{"op-agy-1"},
		)
		if err != nil {
			t.Fatal(err)
		}
		records, _, err := readMessageActivityRecords(context.Background(), inspector, roomagent.RuntimeContextTarget{}, identity)
		if err != nil {
			t.Fatal(err)
		}
		out := messageActivityLogFromIdentity(identity, records, false, false, "run-agy")
		if len(out.Records) != 1 || out.Records[0].CallActivityIds == nil {
			t.Fatalf("expected CallActivityIds on PLANNER_RESPONSE record, got %+v", out.Records)
		}
		got := *out.Records[0].CallActivityIds
		if len(got) != 2 || got[0].CallId != "agy_call_1" || got[0].ActivityId != act1 || got[1].CallId != "agy_call_2" || got[1].ActivityId != act2 {
			t.Fatalf("CallActivityIds = %+v, want [(agy_call_1,%s), (agy_call_2,%s)]", got, act1, act2)
		}
	})

	t.Run("orders reused call_id across operations by earliest event_ordinal ascending instead of lexicographical operation_id (P1-3)", func(t *testing.T) {
		// op-z published FIRST (event_ordinal=10), op-a published SECOND (event_ordinal=20),
		// deliberately opposite to lexicographical operation_id order ["op-a", "op-z"].
		hashOp := func(opID, rawCallID string) string {
			localDigest := sha256.Sum256([]byte(opID + "\x00" + rawCallID))
			return "activity-" + hex.EncodeToString(localDigest[:16])
		}
		actOpZ := hashOp("op-z", "call-shared")
		actOpA := hashOp("op-a", "call-shared")

		inspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
			"": {
				Status:       "available",
				ProviderKind: "codex",
				Records: []roomagent.RuntimeHistoryRecord{
					{Ordinal: 1, TurnID: "turn-1", Category: "tool_call", ToolCallID: "call-shared"},
					{Ordinal: 2, TurnID: "turn-1", Category: "tool_result", ToolCallID: "call-shared"},
					{Ordinal: 3, TurnID: "turn-1", Category: "tool_call", ToolCallID: "call-shared"},
				},
			},
		}}
		ordinals := map[string]int64{
			actOpZ: 10,
			actOpA: 20,
		}
		// Pass operationIDs in lexicographical order ["op-a", "op-z"] matching SQL output.
		identity, err := findMessageActivityIdentityWithOrdinals(
			context.Background(),
			inspector,
			roomagent.RuntimeContextTarget{},
			ordinals,
			[]string{"turn-1"},
			[]string{"op-a", "op-z"},
		)
		if err != nil {
			t.Fatal(err)
		}
		records, _, err := readMessageActivityRecords(context.Background(), inspector, roomagent.RuntimeContextTarget{}, identity)
		if err != nil {
			t.Fatal(err)
		}
		out := messageActivityLogFromIdentity(identity, records, false, false, "run-cross-op")
		if len(out.Records) != 3 {
			t.Fatalf("expected 3 records, got %d", len(out.Records))
		}
		if out.Records[0].ActivityId == nil || *out.Records[0].ActivityId != actOpZ {
			t.Fatalf("first tool_call bound %v, want earliest event_ordinal op-z (%s)", out.Records[0].ActivityId, actOpZ)
		}
		if out.Records[1].ActivityId == nil || *out.Records[1].ActivityId != actOpZ {
			t.Fatalf("first tool_result bound %v, want earliest event_ordinal op-z (%s)", out.Records[1].ActivityId, actOpZ)
		}
		if out.Records[2].ActivityId == nil || *out.Records[2].ActivityId != actOpA {
			t.Fatalf("second tool_call bound %v, want later event_ordinal op-a (%s)", out.Records[2].ActivityId, actOpA)
		}
	})

	t.Run("scans 64 KiB deeply nested arrays linearly without O(n^2) copying or leakage (P1-4)", func(t *testing.T) {
		deepEmpty := strings.Repeat("[", 32768) + strings.Repeat("]", 32768)
		deepWithJSON := "log: " + strings.Repeat("[", 16384) + `{"cookie":"deepTeamHubCookie","safe":"ok"}` + strings.Repeat("]", 16384)
		brokenOuter := `log: {"outer": broken_unquoted, "nested": {"cookie":"nestedTeamHubCookie","th_svc_innerT":"innerValT","safe":"kept"}}`

		// Verify the flat-index scanner stays strictly linear (O(n)) even under -race.
		scanStart := time.Now()
		if got := findInstructionJSONCandidates(deepEmpty); len(got) != 0 {
			t.Fatalf("expected 0 candidates in nested brackets, got %d", len(got))
		}
		if got := findInstructionJSONCandidates(deepWithJSON); len(got) != 1 {
			t.Fatalf("expected 1 JSON candidate in nested brackets, got %d", len(got))
		}
		if scanElapsed := time.Since(scanStart); scanElapsed > 2*time.Second {
			t.Fatalf("flat-index JSON scanner took %v on 64 KiB nested arrays, expected linear <2s", scanElapsed)
		}

		started := time.Now()
		_ = redactMessageActivityInstructionText(deepEmpty)
		got := redactMessageActivityInstructionText(deepWithJSON)
		gotBroken := redactMessageActivityInstructionText(brokenOuter)
		elapsed := time.Since(started)

		// Generous ceiling accommodates -race overhead on shared 2-vCPU CI runners
		// while still catching O(n^2) regressions.
		if elapsed > 5*time.Second {
			t.Fatalf("deep nested array redaction took %v, expected linear <5s", elapsed)
		}
		if strings.Contains(got, "deepTeamHubCookie") {
			t.Fatalf("leaked secret inside deeply nested array: %s", got[:min(len(got), 200)])
		}
		if !strings.Contains(got, `"safe":"ok"`) {
			t.Fatalf("expected non-secret field preserved inside deeply nested array")
		}
		for _, forbidden := range []string{"nestedTeamHubCookie", "th_svc_innerT", "innerValT"} {
			if strings.Contains(gotBroken, forbidden) {
				t.Fatalf("leaked %q inside nested JSON under broken outer wrapper: %s", forbidden, gotBroken)
			}
		}
		if !strings.Contains(gotBroken, `"safe":"kept"`) {
			t.Fatalf("expected non-secret nested JSON field preserved: %s", gotBroken)
		}
	})

	t.Run("does not let provider_event advance reused call_id queue and pairs results to active call (P1-1)", func(t *testing.T) {
		hashOp := func(opID, rawCallID string) string {
			localDigest := sha256.Sum256([]byte(opID + "\x00" + rawCallID))
			return "activity-" + hex.EncodeToString(localDigest[:16])
		}
		actA := hashOp("op-1", "shared-call")
		actB := hashOp("op-2", "shared-call")
		actC := hashOp("op-3", "shared-call")

		inspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
			"": {
				Status:       "available",
				ProviderKind: "codex",
				Records: []roomagent.RuntimeHistoryRecord{
					{Ordinal: 1, TurnID: "turn-1", Category: "tool_call", ToolCallID: "shared-call"},
					{Ordinal: 2, TurnID: "turn-1", Category: "provider_event", ToolCallID: "shared-call"},
					{Ordinal: 3, TurnID: "turn-1", Category: "tool_call", ToolCallID: "shared-call"},
					{Ordinal: 4, TurnID: "turn-1", Category: "tool_result", ToolCallID: "shared-call"},
					{Ordinal: 5, TurnID: "turn-1", Category: "provider_event", ToolCallID: "shared-call"},
					{Ordinal: 6, TurnID: "turn-1", Category: "tool_call", ToolCallID: "shared-call"},
					{Ordinal: 7, TurnID: "turn-1", Category: "tool_result", ToolCallID: "shared-call"},
				},
			},
		}}
		ordinals := map[string]int64{actA: 10, actB: 20, actC: 30}
		identity, err := findMessageActivityIdentityWithOrdinals(
			context.Background(),
			inspector,
			roomagent.RuntimeContextTarget{},
			ordinals,
			[]string{"turn-1"},
			[]string{"op-1", "op-2", "op-3"},
		)
		if err != nil {
			t.Fatal(err)
		}
		records, _, err := readMessageActivityRecords(context.Background(), inspector, roomagent.RuntimeContextTarget{}, identity)
		if err != nil {
			t.Fatal(err)
		}
		out := messageActivityLogFromIdentity(identity, records, false, false, "run-provider-event")
		if len(out.Records) != 7 {
			t.Fatalf("expected 7 records, got %d", len(out.Records))
		}
		// 3 calls strictly bind A / B / C; provider_events carry nil ActivityId;
		// call 2's tool_result (after call 1 had no native result) binds B, not A.
		if out.Records[0].ActivityId == nil || *out.Records[0].ActivityId != actA {
			t.Fatalf("call 1 bound %v, want %s", out.Records[0].ActivityId, actA)
		}
		if out.Records[1].ActivityId != nil {
			t.Fatalf("provider_event 1 must not receive/consume ActivityId, got %v", *out.Records[1].ActivityId)
		}
		if out.Records[2].ActivityId == nil || *out.Records[2].ActivityId != actB {
			t.Fatalf("call 2 bound %v, want %s", out.Records[2].ActivityId, actB)
		}
		if out.Records[3].ActivityId == nil || *out.Records[3].ActivityId != actB {
			t.Fatalf("call 2 tool_result bound %v, want active call %s", out.Records[3].ActivityId, actB)
		}
		if out.Records[4].ActivityId != nil {
			t.Fatalf("provider_event 2 must not receive/consume ActivityId, got %v", *out.Records[4].ActivityId)
		}
		if out.Records[5].ActivityId == nil || *out.Records[5].ActivityId != actC {
			t.Fatalf("call 3 bound %v, want %s", out.Records[5].ActivityId, actC)
		}
		if out.Records[6].ActivityId == nil || *out.Records[6].ActivityId != actC {
			t.Fatalf("call 3 tool_result bound %v, want %s", out.Records[6].ActivityId, actC)
		}
	})

	t.Run("isolates interleaved active call_id result matching by (turn_id, parent_tool_use_id, call_id) (P1-1)", func(t *testing.T) {
		hashOp := func(opID, rawCallID string) string {
			localDigest := sha256.Sum256([]byte(opID + "\x00" + rawCallID))
			return "activity-" + hex.EncodeToString(localDigest[:16])
		}
		actA := hashOp("op-root", "shared-interleaved")
		actB := hashOp("op-sub", "shared-interleaved")

		// Case 1: Interleaved root (parent_tool_use_id=nil) and delegated (parent_tool_use_id="sub-1") in same turn.
		parentInspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
			"": {
				Status:       "available",
				ProviderKind: "codex",
				Records: []roomagent.RuntimeHistoryRecord{
					{
						Ordinal: 1, TurnID: "turn-1", Category: "tool_call", ToolCallID: "shared-interleaved",
						NativeRecord: map[string]any{"parent_tool_use_id": nil, "payload": map[string]any{"cmd": "root"}},
					},
					{
						Ordinal: 2, TurnID: "turn-1", Category: "tool_call", ToolCallID: "shared-interleaved",
						NativeRecord: map[string]any{"parent_tool_use_id": "sub-1", "payload": map[string]any{"cmd": "sub"}},
					},
					{
						Ordinal: 3, TurnID: "turn-1", Category: "tool_result", ToolCallID: "shared-interleaved",
						NativeRecord: map[string]any{"parent_tool_use_id": nil, "payload": map[string]any{"exit_code": 1, "output": "root failed"}},
					},
					{
						Ordinal: 4, TurnID: "turn-1", Category: "tool_result", ToolCallID: "shared-interleaved",
						NativeRecord: map[string]any{"parent_tool_use_id": "sub-1", "payload": map[string]any{"exit_code": 0, "output": "sub ok"}},
					},
				},
			},
		}}
		ordinals := map[string]int64{actA: 10, actB: 20}
		identity, err := findMessageActivityIdentityWithOrdinals(
			context.Background(),
			parentInspector,
			roomagent.RuntimeContextTarget{},
			ordinals,
			[]string{"turn-1"},
			[]string{"op-root", "op-sub"},
		)
		if err != nil {
			t.Fatal(err)
		}
		records, _, err := readMessageActivityRecords(context.Background(), parentInspector, roomagent.RuntimeContextTarget{}, identity)
		if err != nil {
			t.Fatal(err)
		}
		out := messageActivityLogFromIdentity(identity, records, false, false, "run-interleaved-parent")
		wantOrder := []string{actA, actB, actA, actB}
		if len(out.Records) != len(wantOrder) {
			t.Fatalf("expected %d records, got %d", len(wantOrder), len(out.Records))
		}
		for i, want := range wantOrder {
			if out.Records[i].ActivityId == nil || *out.Records[i].ActivityId != want {
				t.Fatalf("parent-scoped record[%d] bound %v, want %s", i, out.Records[i].ActivityId, want)
			}
		}

		// Case 2: Interleaved across turn-1 and turn-2 with the same call_id.
		turnInspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
			"": {
				Status:       "available",
				ProviderKind: "codex",
				Records: []roomagent.RuntimeHistoryRecord{
					{Ordinal: 1, TurnID: "turn-1", Category: "tool_call", ToolCallID: "shared-interleaved"},
					{Ordinal: 2, TurnID: "turn-2", Category: "tool_call", ToolCallID: "shared-interleaved"},
					{Ordinal: 3, TurnID: "turn-1", Category: "tool_result", ToolCallID: "shared-interleaved"},
					{Ordinal: 4, TurnID: "turn-2", Category: "tool_result", ToolCallID: "shared-interleaved"},
				},
			},
		}}
		turnIdentity, err := findMessageActivityIdentityWithOrdinals(
			context.Background(),
			turnInspector,
			roomagent.RuntimeContextTarget{},
			ordinals,
			[]string{"turn-1", "turn-2"},
			[]string{"op-root", "op-sub"},
		)
		if err != nil {
			t.Fatal(err)
		}
		turnRecords, _, err := readMessageActivityRecords(context.Background(), turnInspector, roomagent.RuntimeContextTarget{}, turnIdentity)
		if err != nil {
			t.Fatal(err)
		}
		turnOut := messageActivityLogFromIdentity(turnIdentity, turnRecords, false, false, "run-interleaved-turn")
		if len(turnOut.Records) != len(wantOrder) {
			t.Fatalf("expected %d turn records, got %d", len(wantOrder), len(turnOut.Records))
		}
		for i, want := range wantOrder {
			if turnOut.Records[i].ActivityId == nil || *turnOut.Records[i].ActivityId != want {
				t.Fatalf("turn-scoped record[%d] bound %v, want %s", i, turnOut.Records[i].ActivityId, want)
			}
		}
	})

	t.Run("chunks oversized 257-call PLANNER_RESPONSE and message.content records together with call_activity_ids <= 256 (P1-2, P1-3)", func(t *testing.T) {
		const totalCalls = 257

		// Case 1: Antigravity PLANNER_RESPONSE with 257 tool_calls + assistant content.
		toolCalls := make([]any, 0, totalCalls)
		ordinals := make(map[string]int64, totalCalls)
		wantActIDs := make([]string, 0, totalCalls)
		for i := 0; i < totalCalls; i++ {
			cid := fmt.Sprintf("agy_bulk_%03d", i)
			actID := hashActivity("op-bulk", "antigravity-call-", cid)
			ordinals[actID] = int64(i + 1)
			wantActIDs = append(wantActIDs, actID)
			toolCalls = append(toolCalls, map[string]any{"id": cid, "name": "view_file"})
		}
		plannerInspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
			"": {
				Status:       "available",
				ProviderKind: "antigravity",
				Records: []roomagent.RuntimeHistoryRecord{
					{
						Ordinal:    1,
						TurnID:     "step-bulk",
						Category:   "tool_call",
						ToolCallID: "agy_bulk_000",
						NativeRecord: map[string]any{
							"type":       "PLANNER_RESPONSE",
							"content":    "Inspecting 257 targets",
							"step_index": 1,
							"tool_calls": toolCalls,
						},
						RedactedFields: []roomagent.RuntimeHistoryRedactedField{
							{Path: "/thinking", Reason: "reasoning_content"},
						},
					},
				},
			},
		}}
		plannerIdentity, err := findMessageActivityIdentityWithOrdinals(
			context.Background(),
			plannerInspector,
			roomagent.RuntimeContextTarget{},
			ordinals,
			[]string{"step-bulk"},
			[]string{"op-bulk"},
		)
		if err != nil {
			t.Fatal(err)
		}
		plannerRecords, _, err := readMessageActivityRecords(context.Background(), plannerInspector, roomagent.RuntimeContextTarget{}, plannerIdentity)
		if err != nil {
			t.Fatal(err)
		}
		plannerOut := messageActivityLogFromIdentity(plannerIdentity, plannerRecords, false, false, "run-bulk-planner")
		if len(plannerOut.Records) != 2 {
			t.Fatalf("PLANNER_RESPONSE 257 calls split into %d records, want 2", len(plannerOut.Records))
		}
		chunk0Corrs := *plannerOut.Records[0].CallActivityIds
		chunk1Corrs := *plannerOut.Records[1].CallActivityIds
		if len(chunk0Corrs) != 256 || len(chunk1Corrs) != 1 {
			t.Fatalf("PLANNER_RESPONSE chunk CallActivityIds = (%d, %d), want (256, 1)", len(chunk0Corrs), len(chunk1Corrs))
		}
		if len(plannerOut.Records[0].NativeRecord["tool_calls"].([]any)) != 256 ||
			len(plannerOut.Records[1].NativeRecord["tool_calls"].([]any)) != 1 {
			t.Fatalf("PLANNER_RESPONSE native tool_calls did not split (256, 1)")
		}
		if plannerOut.Records[0].NativeRecord["content"] != "Inspecting 257 targets" {
			t.Fatalf("chunk 0 lost assistant content")
		}
		if _, duplicated := plannerOut.Records[1].NativeRecord["content"]; duplicated {
			t.Fatalf("chunk 1 must not duplicate assistant content")
		}
		if len(plannerOut.Records[0].RedactedFields) != 1 || len(plannerOut.Records[1].RedactedFields) != 0 {
			t.Fatalf("RedactedFields must stay on chunk 0 only")
		}
		if chunk1Corrs[0].CallId != "agy_bulk_256" || chunk1Corrs[0].ActivityId != wantActIDs[256] {
			t.Fatalf("chunk 1 correlation = %+v, want (agy_bulk_256, %s)", chunk1Corrs[0], wantActIDs[256])
		}

		// Case 2: Claude/Pi message.content with leading thinking+text and 257 tool_use blocks.
		contentBlocks := make([]any, 0, totalCalls+2)
		contentBlocks = append(contentBlocks,
			map[string]any{"type": "thinking", "thinking": "plan"},
			map[string]any{"type": "text", "text": "Checking 257 items"},
		)
		claudeOrdinals := make(map[string]int64, totalCalls)
		claudeActIDs := make([]string, 0, totalCalls)
		for i := 0; i < totalCalls; i++ {
			cid := fmt.Sprintf("toolu_bulk_%03d", i)
			localDigest := sha256.Sum256([]byte("op-claude\x00" + cid))
			actID := "activity-" + hex.EncodeToString(localDigest[:16])
			claudeOrdinals[actID] = int64(i + 1)
			claudeActIDs = append(claudeActIDs, actID)
			contentBlocks = append(contentBlocks, map[string]any{
				"type":  "tool_use",
				"id":    cid,
				"name":  "read_file",
				"input": map[string]any{"idx": i},
			})
		}
		claudeInspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
			"": {
				Status:       "available",
				ProviderKind: "claude",
				Records: []roomagent.RuntimeHistoryRecord{
					{
						Ordinal:    1,
						TurnID:     "turn-claude-bulk",
						Category:   "message",
						ToolCallID: "toolu_bulk_000",
						NativeRecord: map[string]any{
							"type": "assistant",
							"message": map[string]any{
								"role":    "assistant",
								"content": contentBlocks,
							},
						},
					},
				},
			},
		}}
		claudeIdentity, err := findMessageActivityIdentityWithOrdinals(
			context.Background(),
			claudeInspector,
			roomagent.RuntimeContextTarget{},
			claudeOrdinals,
			[]string{"turn-claude-bulk"},
			[]string{"op-claude"},
		)
		if err != nil {
			t.Fatal(err)
		}
		claudeRecords, _, err := readMessageActivityRecords(context.Background(), claudeInspector, roomagent.RuntimeContextTarget{}, claudeIdentity)
		if err != nil {
			t.Fatal(err)
		}
		claudeOut := messageActivityLogFromIdentity(claudeIdentity, claudeRecords, false, false, "run-bulk-claude")
		if len(claudeOut.Records) != 2 {
			t.Fatalf("message.content 257 calls split into %d records, want 2", len(claudeOut.Records))
		}
		c0Corrs := *claudeOut.Records[0].CallActivityIds
		c1Corrs := *claudeOut.Records[1].CallActivityIds
		if len(c0Corrs) != 256 || len(c1Corrs) != 1 {
			t.Fatalf("message.content chunk CallActivityIds = (%d, %d), want (256, 1)", len(c0Corrs), len(c1Corrs))
		}
		c0Blocks := claudeOut.Records[0].NativeRecord["message"].(map[string]any)["content"].([]any)
		c1Blocks := claudeOut.Records[1].NativeRecord["message"].(map[string]any)["content"].([]any)
		if len(c0Blocks) != 258 || len(c1Blocks) != 1 {
			t.Fatalf("message.content blocks split = (%d, %d), want (258, 1)", len(c0Blocks), len(c1Blocks))
		}
		if c1Corrs[0].CallId != "toolu_bulk_256" || c1Corrs[0].ActivityId != claudeActIDs[256] {
			t.Fatalf("chunk 1 claude correlation = %+v, want (toolu_bulk_256, %s)", c1Corrs[0], claudeActIDs[256])
		}
	})

	t.Run("stashes out-of-order tool_results by full scope and backfills on matching tool_call or allocates distinct orphan IDs (Round-7 P1)", func(t *testing.T) {
		hashOp := func(opID, rawCallID string) string {
			localDigest := sha256.Sum256([]byte(opID + "\x00" + rawCallID))
			return "activity-" + hex.EncodeToString(localDigest[:16])
		}
		actA := hashOp("op-ooo-a", "shared-ooo")
		actB := hashOp("op-ooo-b", "shared-ooo")
		ordinals := map[string]int64{actA: 10, actB: 20}
		wantOrder := []string{actA, actB, actA, actB}

		// Case A: Out-of-order across parent_tool_use_id: Result A(ok) -> Result B(error) -> Call A -> Call B.
		parentInspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
			"": {
				Status:       "available",
				ProviderKind: "codex",
				Records: []roomagent.RuntimeHistoryRecord{
					{
						Ordinal: 1, TurnID: "turn-1", Category: "tool_result", ToolCallID: "shared-ooo",
						NativeRecord: map[string]any{"parent_tool_use_id": nil, "payload": map[string]any{"exit_code": 0, "output": "root ok"}},
					},
					{
						Ordinal: 2, TurnID: "turn-1", Category: "tool_result", ToolCallID: "shared-ooo",
						NativeRecord: map[string]any{"parent_tool_use_id": "sub-1", "payload": map[string]any{"exit_code": 1, "output": "sub failed"}},
					},
					{
						Ordinal: 3, TurnID: "turn-1", Category: "tool_call", ToolCallID: "shared-ooo",
						NativeRecord: map[string]any{"parent_tool_use_id": nil, "payload": map[string]any{"cmd": "root"}},
					},
					{
						Ordinal: 4, TurnID: "turn-1", Category: "tool_call", ToolCallID: "shared-ooo",
						NativeRecord: map[string]any{"parent_tool_use_id": "sub-1", "payload": map[string]any{"cmd": "sub"}},
					},
				},
			},
		}}
		parentIdentity, err := findMessageActivityIdentityWithOrdinals(
			context.Background(),
			parentInspector,
			roomagent.RuntimeContextTarget{},
			ordinals,
			[]string{"turn-1"},
			[]string{"op-ooo-a", "op-ooo-b"},
		)
		if err != nil {
			t.Fatal(err)
		}
		parentRecords, _, err := readMessageActivityRecords(context.Background(), parentInspector, roomagent.RuntimeContextTarget{}, parentIdentity)
		if err != nil {
			t.Fatal(err)
		}
		parentOut := messageActivityLogFromIdentity(parentIdentity, parentRecords, false, false, "run-ooo-parent")
		if len(parentOut.Records) != len(wantOrder) {
			t.Fatalf("Case A expected %d records, got %d", len(wantOrder), len(parentOut.Records))
		}
		for i, want := range wantOrder {
			if parentOut.Records[i].ActivityId == nil || *parentOut.Records[i].ActivityId != want {
				t.Fatalf("Case A record[%d] bound %v, want %s", i, parentOut.Records[i].ActivityId, want)
			}
		}

		// Case B: Out-of-order across turn_id: Result A(ok, turn-1) -> Result B(error, turn-2) -> Call A(turn-1) -> Call B(turn-2).
		turnInspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
			"": {
				Status:       "available",
				ProviderKind: "codex",
				Records: []roomagent.RuntimeHistoryRecord{
					{Ordinal: 1, TurnID: "turn-1", Category: "tool_result", ToolCallID: "shared-ooo"},
					{Ordinal: 2, TurnID: "turn-2", Category: "tool_result", ToolCallID: "shared-ooo"},
					{Ordinal: 3, TurnID: "turn-1", Category: "tool_call", ToolCallID: "shared-ooo"},
					{Ordinal: 4, TurnID: "turn-2", Category: "tool_call", ToolCallID: "shared-ooo"},
				},
			},
		}}
		turnIdentity, err := findMessageActivityIdentityWithOrdinals(
			context.Background(),
			turnInspector,
			roomagent.RuntimeContextTarget{},
			ordinals,
			[]string{"turn-1", "turn-2"},
			[]string{"op-ooo-a", "op-ooo-b"},
		)
		if err != nil {
			t.Fatal(err)
		}
		turnRecords, _, err := readMessageActivityRecords(context.Background(), turnInspector, roomagent.RuntimeContextTarget{}, turnIdentity)
		if err != nil {
			t.Fatal(err)
		}
		turnOut := messageActivityLogFromIdentity(turnIdentity, turnRecords, false, false, "run-ooo-turn")
		if len(turnOut.Records) != len(wantOrder) {
			t.Fatalf("Case B expected %d records, got %d", len(wantOrder), len(turnOut.Records))
		}
		for i, want := range wantOrder {
			if turnOut.Records[i].ActivityId == nil || *turnOut.Records[i].ActivityId != want {
				t.Fatalf("Case B record[%d] bound %v, want %s", i, turnOut.Records[i].ActivityId, want)
			}
		}

		// Case C: Pure orphan results across two distinct scopes (no subsequent tool_call) receive distinct ordered IDs.
		orphanInspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
			"": {
				Status:       "available",
				ProviderKind: "codex",
				Records: []roomagent.RuntimeHistoryRecord{
					{
						Ordinal: 1, TurnID: "turn-1", Category: "tool_result", ToolCallID: "shared-ooo",
						NativeRecord: map[string]any{"parent_tool_use_id": nil},
					},
					{
						Ordinal: 2, TurnID: "turn-1", Category: "tool_result", ToolCallID: "shared-ooo",
						NativeRecord: map[string]any{"parent_tool_use_id": "sub-1"},
					},
				},
			},
		}}
		orphanIdentity, err := findMessageActivityIdentityWithOrdinals(
			context.Background(),
			orphanInspector,
			roomagent.RuntimeContextTarget{},
			ordinals,
			[]string{"turn-1"},
			[]string{"op-ooo-a", "op-ooo-b"},
		)
		if err != nil {
			t.Fatal(err)
		}
		orphanRecords, _, err := readMessageActivityRecords(context.Background(), orphanInspector, roomagent.RuntimeContextTarget{}, orphanIdentity)
		if err != nil {
			t.Fatal(err)
		}
		orphanOut := messageActivityLogFromIdentity(orphanIdentity, orphanRecords, false, false, "run-ooo-orphan")
		if len(orphanOut.Records) != 2 {
			t.Fatalf("Case C expected 2 orphan records, got %d", len(orphanOut.Records))
		}
		if orphanOut.Records[0].ActivityId == nil || *orphanOut.Records[0].ActivityId != actA {
			t.Fatalf("Case C orphan[0] bound %v, want %s", orphanOut.Records[0].ActivityId, actA)
		}
		if orphanOut.Records[1].ActivityId == nil || *orphanOut.Records[1].ActivityId != actB {
			t.Fatalf("Case C orphan[1] bound %v, want %s", orphanOut.Records[1].ActivityId, actB)
		}

		// Case D: Compound message.content out-of-order tool_result blocks backfill cleanly into CallActivityIds.
		compoundInspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
			"": {
				Status:       "available",
				ProviderKind: "claude",
				Records: []roomagent.RuntimeHistoryRecord{
					{
						Ordinal: 1, TurnID: "turn-1", Category: "message",
						NativeRecord: map[string]any{
							"type": "user",
							"message": map[string]any{
								"role": "user",
								"content": []any{
									map[string]any{"type": "tool_result", "tool_use_id": "shared-ooo", "parent_tool_use_id": nil, "content": "root ok"},
									map[string]any{"type": "tool_result", "tool_use_id": "shared-ooo", "parent_tool_use_id": "sub-1", "is_error": true, "content": "sub failed"},
								},
							},
						},
					},
					{
						Ordinal: 2, TurnID: "turn-1", Category: "message",
						NativeRecord: map[string]any{
							"type": "assistant",
							"message": map[string]any{
								"role": "assistant",
								"content": []any{
									map[string]any{"type": "tool_use", "id": "shared-ooo", "parent_tool_use_id": nil, "name": "exec"},
									map[string]any{"type": "tool_use", "id": "shared-ooo", "parent_tool_use_id": "sub-1", "name": "exec"},
								},
							},
						},
					},
				},
			},
		}}
		compoundIdentity, err := findMessageActivityIdentityWithOrdinals(
			context.Background(),
			compoundInspector,
			roomagent.RuntimeContextTarget{},
			ordinals,
			[]string{"turn-1"},
			[]string{"op-ooo-a", "op-ooo-b"},
		)
		if err != nil {
			t.Fatal(err)
		}
		compoundRecords, _, err := readMessageActivityRecords(context.Background(), compoundInspector, roomagent.RuntimeContextTarget{}, compoundIdentity)
		if err != nil {
			t.Fatal(err)
		}
		compoundOut := messageActivityLogFromIdentity(compoundIdentity, compoundRecords, false, false, "run-ooo-compound")
		if len(compoundOut.Records) != 2 || compoundOut.Records[0].CallActivityIds == nil || compoundOut.Records[1].CallActivityIds == nil {
			t.Fatalf("Case D expected 2 compound records with CallActivityIds, got %+v", compoundOut.Records)
		}
		resCorrs := *compoundOut.Records[0].CallActivityIds
		callCorrs := *compoundOut.Records[1].CallActivityIds
		if len(resCorrs) != 2 || resCorrs[0].ActivityId != actA || resCorrs[1].ActivityId != actB {
			t.Fatalf("Case D result CallActivityIds = %+v, want [%s, %s]", resCorrs, actA, actB)
		}
		if len(callCorrs) != 2 || callCorrs[0].ActivityId != actA || callCorrs[1].ActivityId != actB {
			t.Fatalf("Case D call CallActivityIds = %+v, want [%s, %s]", callCorrs, actA, actB)
		}
	})

	t.Run("pops same-scope out-of-order pending tool_results FIFO 1:1 across retries and orphans (Round-8 P1)", func(t *testing.T) {
		hashOp := func(opID, rawCallID string) string {
			localDigest := sha256.Sum256([]byte(opID + "\x00" + rawCallID))
			return "activity-" + hex.EncodeToString(localDigest[:16])
		}
		actA := hashOp("op-retry-1", "call-retry")
		actB := hashOp("op-retry-2", "call-retry")
		ordinals := map[string]int64{actA: 10, actB: 20}
		wantOrder := []string{actA, actB, actA, actB}

		// Case 1: Scalar same-scope out-of-order retry: Result A(error) -> Result B(ok) -> Call A -> Call B.
		scalarInspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
			"": {
				Status:       "available",
				ProviderKind: "codex",
				Records: []roomagent.RuntimeHistoryRecord{
					{
						Ordinal: 1, TurnID: "turn-1", Category: "tool_result", ToolCallID: "call-retry",
						NativeRecord: map[string]any{"parent_tool_use_id": nil, "payload": map[string]any{"exit_code": 1, "output": "attempt 1 failed"}},
					},
					{
						Ordinal: 2, TurnID: "turn-1", Category: "tool_result", ToolCallID: "call-retry",
						NativeRecord: map[string]any{"parent_tool_use_id": nil, "payload": map[string]any{"exit_code": 0, "output": "attempt 2 ok"}},
					},
					{
						Ordinal: 3, TurnID: "turn-1", Category: "tool_call", ToolCallID: "call-retry",
						NativeRecord: map[string]any{"parent_tool_use_id": nil, "payload": map[string]any{"name": "exec", "arguments": `{"cmd":"check"}`}},
					},
					{
						Ordinal: 4, TurnID: "turn-1", Category: "tool_call", ToolCallID: "call-retry",
						NativeRecord: map[string]any{"parent_tool_use_id": nil, "payload": map[string]any{"name": "exec", "arguments": `{"cmd":"check"}`}},
					},
				},
			},
		}}
		scalarIdentity, err := findMessageActivityIdentityWithOrdinals(
			context.Background(),
			scalarInspector,
			roomagent.RuntimeContextTarget{},
			ordinals,
			[]string{"turn-1"},
			[]string{"op-retry-1", "op-retry-2"},
		)
		if err != nil {
			t.Fatal(err)
		}
		scalarRecords, _, err := readMessageActivityRecords(context.Background(), scalarInspector, roomagent.RuntimeContextTarget{}, scalarIdentity)
		if err != nil {
			t.Fatal(err)
		}
		scalarOut := messageActivityLogFromIdentity(scalarIdentity, scalarRecords, false, false, "run-r8-scalar")
		if len(scalarOut.Records) != len(wantOrder) {
			t.Fatalf("scalar same-scope retry expected %d records, got %d", len(wantOrder), len(scalarOut.Records))
		}
		for i, want := range wantOrder {
			if scalarOut.Records[i].ActivityId == nil || *scalarOut.Records[i].ActivityId != want {
				t.Fatalf("scalar same-scope retry record[%d] bound %v, want %s", i, scalarOut.Records[i].ActivityId, want)
			}
		}

		// Case 2: Compound message.content same-scope out-of-order retry: Result A(error), Result B(ok) then Call A, Call B.
		compoundInspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
			"": {
				Status:       "available",
				ProviderKind: "claude",
				Records: []roomagent.RuntimeHistoryRecord{
					{
						Ordinal: 1, TurnID: "turn-1", Category: "message",
						NativeRecord: map[string]any{
							"type": "user",
							"message": map[string]any{
								"role": "user",
								"content": []any{
									map[string]any{"type": "tool_result", "tool_use_id": "call-retry", "is_error": true, "content": "attempt 1 failed"},
									map[string]any{"type": "tool_result", "tool_use_id": "call-retry", "content": "attempt 2 ok"},
								},
							},
						},
					},
					{
						Ordinal: 2, TurnID: "turn-1", Category: "message",
						NativeRecord: map[string]any{
							"type": "assistant",
							"message": map[string]any{
								"role": "assistant",
								"content": []any{
									map[string]any{"type": "tool_use", "id": "call-retry", "name": "exec"},
									map[string]any{"type": "tool_use", "id": "call-retry", "name": "exec"},
								},
							},
						},
					},
				},
			},
		}}
		compoundIdentity, err := findMessageActivityIdentityWithOrdinals(
			context.Background(),
			compoundInspector,
			roomagent.RuntimeContextTarget{},
			ordinals,
			[]string{"turn-1"},
			[]string{"op-retry-1", "op-retry-2"},
		)
		if err != nil {
			t.Fatal(err)
		}
		compoundRecords, _, err := readMessageActivityRecords(context.Background(), compoundInspector, roomagent.RuntimeContextTarget{}, compoundIdentity)
		if err != nil {
			t.Fatal(err)
		}
		compoundOut := messageActivityLogFromIdentity(compoundIdentity, compoundRecords, false, false, "run-r8-compound")
		if len(compoundOut.Records) != 2 || compoundOut.Records[0].CallActivityIds == nil || compoundOut.Records[1].CallActivityIds == nil {
			t.Fatalf("compound same-scope retry expected 2 records with CallActivityIds, got %+v", compoundOut.Records)
		}
		resCorrs := *compoundOut.Records[0].CallActivityIds
		callCorrs := *compoundOut.Records[1].CallActivityIds
		if len(resCorrs) != 2 || resCorrs[0].ActivityId != actA || resCorrs[1].ActivityId != actB {
			t.Fatalf("compound same-scope result CallActivityIds = %+v, want [%s, %s]", resCorrs, actA, actB)
		}
		if len(callCorrs) != 2 || callCorrs[0].ActivityId != actA || callCorrs[1].ActivityId != actB {
			t.Fatalf("compound same-scope call CallActivityIds = %+v, want [%s, %s]", callCorrs, actA, actB)
		}

		// Case 3: Two same-scope pure orphan results (no subsequent tool_call) consume A then B FIFO.
		orphanInspector := &messageActivityInspectorStub{pages: map[string]roomagent.RuntimeHistory{
			"": {
				Status:       "available",
				ProviderKind: "codex",
				Records: []roomagent.RuntimeHistoryRecord{
					{Ordinal: 1, TurnID: "turn-1", Category: "tool_result", ToolCallID: "call-retry"},
					{Ordinal: 2, TurnID: "turn-1", Category: "tool_result", ToolCallID: "call-retry"},
				},
			},
		}}
		orphanIdentity, err := findMessageActivityIdentityWithOrdinals(
			context.Background(),
			orphanInspector,
			roomagent.RuntimeContextTarget{},
			ordinals,
			[]string{"turn-1"},
			[]string{"op-retry-1", "op-retry-2"},
		)
		if err != nil {
			t.Fatal(err)
		}
		orphanRecords, _, err := readMessageActivityRecords(context.Background(), orphanInspector, roomagent.RuntimeContextTarget{}, orphanIdentity)
		if err != nil {
			t.Fatal(err)
		}
		orphanOut := messageActivityLogFromIdentity(orphanIdentity, orphanRecords, false, false, "run-r8-orphan")
		if len(orphanOut.Records) != 2 {
			t.Fatalf("same-scope orphan expected 2 records, got %d", len(orphanOut.Records))
		}
		if orphanOut.Records[0].ActivityId == nil || *orphanOut.Records[0].ActivityId != actA {
			t.Fatalf("same-scope orphan[0] bound %v, want %s", orphanOut.Records[0].ActivityId, actA)
		}
		if orphanOut.Records[1].ActivityId == nil || *orphanOut.Records[1].ActivityId != actB {
			t.Fatalf("same-scope orphan[1] bound %v, want %s", orphanOut.Records[1].ActivityId, actB)
		}
	})
}

type messageActivityInspectorStub struct {
	pages map[string]roomagent.RuntimeHistory
}

func (s *messageActivityInspectorStub) ReadRuntimeHistory(
	_ context.Context,
	_ roomagent.RuntimeContextTarget,
	options roomagent.RuntimeHistoryReadOptions,
) (roomagent.RuntimeHistory, error) {
	cursor := ""
	if options.Cursor != nil {
		cursor = *options.Cursor
	}
	return s.pages[cursor], nil
}
