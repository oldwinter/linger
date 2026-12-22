package agentruntimestate

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type activityLookup struct {
	store.DBTX
	latest string
	err    error
}

func (lookup activityLookup) QueryRow(context.Context, string, ...any) pgx.Row { return lookup }

func (lookup activityLookup) Scan(dest ...any) error {
	*dest[0].(*string) = lookup.latest
	return lookup.err
}

func TestPresentationActivityLifecycleConflicts(t *testing.T) {
	for _, tc := range []struct {
		latest string
		next   string
		err    error
		want   error
	}{
		{"", "activity.started", pgx.ErrNoRows, nil},
		{"activity.started", "activity.started", nil, ErrPresentationActivityLifecycle},
		{"", "activity.updated", pgx.ErrNoRows, ErrPresentationActivityLifecycle},
		{"activity.finished", "activity.finished", nil, ErrPresentationActivityLifecycle},
		{"activity.updated", "activity.finished", nil, nil},
		{"", "activity.updated", context.Canceled, context.Canceled},
		{"activity.finished", "activity.updated", context.Canceled, context.Canceled},
	} {
		queries := store.New(activityLookup{latest: tc.latest, err: tc.err})
		got := validatePresentationActivityLifecycle(t.Context(), queries, "run", normalizedPresentationEvent{EventType: tc.next, ActivityID: "activity"})
		if !errors.Is(got, tc.want) || errors.Is(got, ErrConflict) != errors.Is(tc.want, ErrPresentationActivityLifecycle) {
			t.Errorf("%q after %q: got %v, want %v", tc.next, tc.latest, got, tc.want)
		}
	}
	if !errors.Is(ErrPresentationLogStopped, ErrConflict) || errors.Is(ErrPresentationLogStopped, ErrPresentationActivityLifecycle) {
		t.Fatal("stopped status logs must be distinct from activity lifecycle conflicts")
	}
}

func TestOpenRuntimeStatusInitialSourcesMatchRollingDeployCompat(t *testing.T) {
	rows := []store.ListAgentLocalRunInputsRow{
		{
			InputID:     "in-initial",
			RunRelation: "initial",
			Payload:     []byte(`{"sourceInboxIds":["room:A"]}`),
		},
		{
			InputID:      "in-applied-steer",
			RunRelation:  "steer",
			SteerOutcome: pgtype.Text{String: "applied", Valid: true},
			Payload:      []byte(`{"sourceInboxIds":["thread:B"]}`),
		},
		{
			InputID:      "in-pending-steer",
			RunRelation:  "steer",
			SteerOutcome: pgtype.Text{String: "pending", Valid: true},
			Payload:      []byte(`{"sourceInboxIds":["thread:C"]}`),
		},
	}

	initialProv, err := runtimeStatusProvenance(rows)
	if err != nil {
		t.Fatalf("runtimeStatusProvenance: %v", err)
	}
	if !reflect.DeepEqual(initialProv.SourceInboxIDs, []string{"room:A"}) {
		t.Fatalf("initial provenance = %v, want [room:A]", initialProv.SourceInboxIDs)
	}

	// New Agent Services send initial-only provenance on both attempt 1 and retries.
	if !openRuntimeStatusInitialSourcesMatch([]string{"room:A"}, rows, initialProv, 1) {
		t.Fatal("attempt 1 must accept initial provenance")
	}
	if !openRuntimeStatusInitialSourcesMatch([]string{"room:A"}, rows, initialProv, 2) {
		t.Fatal("attempt 2 must accept initial provenance")
	}

	// Older Agent Services during TeamHub-first rolling deploy send initial + applied steers on retries.
	if openRuntimeStatusInitialSourcesMatch([]string{"room:A", "thread:B"}, rows, initialProv, 1) {
		t.Fatal("attempt 1 must reject applied-steer provenance expansion")
	}
	if !openRuntimeStatusInitialSourcesMatch([]string{"room:A", "thread:B"}, rows, initialProv, 2) {
		t.Fatal("attempt 2 must accept initial + applied steer provenance for rolling-deploy compatibility")
	}

	// Pending/unapplied steers and unrelated inboxes must always be rejected.
	if openRuntimeStatusInitialSourcesMatch([]string{"room:A", "thread:B", "thread:C"}, rows, initialProv, 2) {
		t.Fatal("attempt 2 must reject unapplied/pending steer inbox IDs")
	}
	if openRuntimeStatusInitialSourcesMatch([]string{"room:A", "room:OTHER"}, rows, initialProv, 2) {
		t.Fatal("attempt 2 must reject unrelated inbox IDs")
	}
}

func TestNormalizeUsageUpdatedReplyTelemetryValidation(t *testing.T) {
	valid := json.RawMessage(`{
		"type":"usage.updated",
		"model":"localmodels-lib-qwen/Qwen3-14B",
		"granularity":"delta",
		"started_at_unix_ms":1000,
		"first_item_at_unix_ms":1400,
		"responded_at_unix_ms":4200,
		"last_usage":{"input":180,"cache_read":820,"cache_write":0,"output":284},
		"cumulative_usage":{"input":180,"cache_read":820,"cache_write":0,"output":284},
		"request_count":1,
		"tool_count":0,
		"tool_error_count":0,
		"tool_total_ms":0,
		"kv_hit_ratio":0.82,
		"cumulative_kv_hit_ratio":0.82,
		"engine":"llama.cpp",
		"is_local":true,
		"prompt_ms":380,
		"decode_ms":3287,
		"tokens_per_second":86.4,
		"final":true,
		"steps":[{
			"sequence":1,
			"granularity":"delta",
			"started_at_unix_ms":1000,
			"first_item_at_unix_ms":1400,
			"responded_at_unix_ms":4200,
			"usage":{"input":180,"cache_read":820,"cache_write":0,"output":284},
			"engine":"llama.cpp",
			"prompt_ms":380,
			"decode_ms":3287,
			"tokens_per_second":86.4
		}]
	}`)
	if _, err := normalizeOfferedPresentationEvent(valid); err != nil {
		t.Fatalf("expected valid usage.updated with telemetry fields, got %v", err)
	}

	// Overflowing optional telemetry fields (e.g. tokens_per_second=1e308 or
	// absurdly large decode_ms) must strip only the offending metric and accept
	// the rest of the usage.updated event intact.
	overflow := json.RawMessage(`{
		"type":"usage.updated",
		"model":"localmodels-lib-qwen/Qwen3-14B",
		"last_usage":{"input":180,"cache_read":820,"cache_write":0,"output":242},
		"cumulative_usage":{"input":180,"cache_read":820,"cache_write":0,"output":242},
		"request_count":1,
		"tool_count":0,
		"tool_error_count":0,
		"tool_total_ms":0,
		"prompt_ms":380,
		"decode_ms":99999999999999,
		"tokens_per_second":1e308,
		"steps":[{
			"sequence":1,
			"granularity":"delta",
			"started_at_unix_ms":1000,
			"responded_at_unix_ms":4200,
			"usage":{"input":180,"cache_read":820,"cache_write":0,"output":242},
			"prompt_ms":380,
			"decode_ms":99999999999999,
			"tokens_per_second":1e308
		}]
	}`)
	normalizedOverflow, err := normalizeOfferedPresentationEvent(overflow)
	if err != nil {
		t.Fatalf("expected overflow optional telemetry metric to be stripped rather than rejecting event, got %v", err)
	}
	var decodedOverflow usageUpdatedEvent
	if err := json.Unmarshal(normalizedOverflow.Payload, &decodedOverflow); err != nil {
		t.Fatalf("unmarshal sanitized payload: %v", err)
	}
	if decodedOverflow.TokensPerSecond != nil || decodedOverflow.DecodeMs != nil {
		t.Fatalf("expected overflowing top-level speed/decode stripped, got tps=%v decode=%v", decodedOverflow.TokensPerSecond, decodedOverflow.DecodeMs)
	}
	if decodedOverflow.PromptMs == nil || *decodedOverflow.PromptMs != 380 || decodedOverflow.CumulativeUsage.Output != 242 {
		t.Fatalf("expected valid fields preserved, got promptMs=%v usage=%+v", decodedOverflow.PromptMs, decodedOverflow.CumulativeUsage)
	}
	if len(decodedOverflow.Steps) != 1 || decodedOverflow.Steps[0].TokensPerSecond != nil || decodedOverflow.Steps[0].DecodeMs != nil {
		t.Fatalf("expected overflowing step speed/decode stripped, got %+v", decodedOverflow.Steps)
	}

	for _, tc := range []struct {
		name string
		raw  string
	}{
		{
			name: "negative decode_ms",
			raw:  `{"type":"usage.updated","last_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"cumulative_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"request_count":1,"tool_count":0,"tool_error_count":0,"tool_total_ms":0,"decode_ms":-1}`,
		},
		{
			name: "negative prompt_ms",
			raw:  `{"type":"usage.updated","last_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"cumulative_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"request_count":1,"tool_count":0,"tool_error_count":0,"tool_total_ms":0,"prompt_ms":-5}`,
		},
		{
			name: "negative tokens_per_second",
			raw:  `{"type":"usage.updated","last_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"cumulative_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"request_count":1,"tool_count":0,"tool_error_count":0,"tool_total_ms":0,"tokens_per_second":-0.1}`,
		},
		{
			name: "blank engine",
			raw:  `{"type":"usage.updated","last_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"cumulative_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"request_count":1,"tool_count":0,"tool_error_count":0,"tool_total_ms":0,"engine":"   "}`,
		},
		{
			name: "engine over 64 runes",
			raw:  `{"type":"usage.updated","last_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"cumulative_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"request_count":1,"tool_count":0,"tool_error_count":0,"tool_total_ms":0,"engine":"` + strings.Repeat("e", 65) + `"}`,
		},
		{
			name: "step negative decode_ms",
			raw:  `{"type":"usage.updated","last_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"cumulative_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"request_count":1,"tool_count":0,"tool_error_count":0,"tool_total_ms":0,"steps":[{"sequence":1,"granularity":"delta","started_at_unix_ms":1,"responded_at_unix_ms":2,"usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"decode_ms":-2}]}`,
		},
		{
			name: "explicit null engine",
			raw:  `{"type":"usage.updated","last_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"cumulative_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"request_count":1,"tool_count":0,"tool_error_count":0,"tool_total_ms":0,"engine":null}`,
		},
		{
			name: "explicit null is_local",
			raw:  `{"type":"usage.updated","last_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"cumulative_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"request_count":1,"tool_count":0,"tool_error_count":0,"tool_total_ms":0,"is_local":null}`,
		},
		{
			name: "explicit null tokens_per_second",
			raw:  `{"type":"usage.updated","last_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"cumulative_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"request_count":1,"tool_count":0,"tool_error_count":0,"tool_total_ms":0,"tokens_per_second":null}`,
		},
		{
			name: "explicit null step decode_ms",
			raw:  `{"type":"usage.updated","last_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"cumulative_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"request_count":1,"tool_count":0,"tool_error_count":0,"tool_total_ms":0,"steps":[{"sequence":1,"granularity":"delta","started_at_unix_ms":1,"responded_at_unix_ms":2,"usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"decode_ms":null}]}`,
		},
		{
			name: "explicit null cumulative_usage_source",
			raw:  `{"type":"usage.updated","last_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"cumulative_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"cumulative_usage_source":null,"request_count":1,"tool_count":0,"tool_error_count":0,"tool_total_ms":0}`,
		},
		{
			name: "invalid cumulative_usage_source",
			raw:  `{"type":"usage.updated","last_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"cumulative_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"cumulative_usage_source":"bogus","request_count":1,"tool_count":0,"tool_error_count":0,"tool_total_ms":0}`,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := normalizeOfferedPresentationEvent(json.RawMessage(tc.raw)); !errors.Is(err, ErrInvalid) {
				t.Fatalf("got err=%v, want ErrInvalid", err)
			}
		})
	}

	for _, src := range []string{"usage", "context_used"} {
		raw := `{"type":"usage.updated","last_usage":{"input":150,"cache_read":0,"cache_write":0,"output":0},"last_usage_source":"context_used","cumulative_usage":{"input":150,"cache_read":0,"cache_write":0,"output":0},"cumulative_usage_source":"` + src + `","request_count":1,"tool_count":0,"tool_error_count":0,"tool_total_ms":0}`
		if _, err := normalizeOfferedPresentationEvent(json.RawMessage(raw)); err != nil {
			t.Fatalf("cumulative_usage_source=%q unexpectedly rejected: %v", src, err)
		}
	}

	// truncated_reason + truncated_message_id accept valid bindings and reject unknown values, mismatches, or explicit nulls.
	validTruncated := `{"type":"usage.updated","last_usage":{"input":120,"cache_read":0,"cache_write":0,"output":2048},"cumulative_usage":{"input":120,"cache_read":0,"cache_write":0,"output":2048},"request_count":1,"tool_count":0,"tool_error_count":0,"tool_total_ms":0,"truncated_reason":"max_tokens","truncated_message_id":"msg_trunc_42","steps":[{"sequence":1,"granularity":"delta","started_at_unix_ms":1000,"responded_at_unix_ms":4200,"usage":{"input":120,"cache_read":0,"cache_write":0,"output":2048},"truncated_reason":"max_tokens"}]}`
	normalizedTruncated, err := normalizeOfferedPresentationEvent(json.RawMessage(validTruncated))
	if err != nil {
		t.Fatalf("valid truncated_reason rejected: %v", err)
	}
	var decodedTruncated usageUpdatedEvent
	if err := json.Unmarshal(normalizedTruncated.Payload, &decodedTruncated); err != nil {
		t.Fatalf("unmarshal truncated_reason payload: %v", err)
	}
	if decodedTruncated.TruncatedReason == nil || *decodedTruncated.TruncatedReason != "max_tokens" {
		t.Fatalf("top-level truncated_reason = %v, want max_tokens", decodedTruncated.TruncatedReason)
	}
	if decodedTruncated.TruncatedMessageID == nil || *decodedTruncated.TruncatedMessageID != "msg_trunc_42" {
		t.Fatalf("top-level truncated_message_id = %v, want msg_trunc_42", decodedTruncated.TruncatedMessageID)
	}
	if len(decodedTruncated.Steps) != 1 || decodedTruncated.Steps[0].TruncatedReason == nil || *decodedTruncated.Steps[0].TruncatedReason != "max_tokens" {
		t.Fatalf("step truncated_reason = %+v, want max_tokens", decodedTruncated.Steps)
	}

	for _, tc := range []struct {
		name string
		raw  string
	}{
		{
			name: "invalid top-level truncated_reason",
			raw:  `{"type":"usage.updated","last_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"cumulative_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"request_count":1,"tool_count":0,"tool_error_count":0,"tool_total_ms":0,"truncated_reason":"stop"}`,
		},
		{
			name: "explicit null top-level truncated_reason",
			raw:  `{"type":"usage.updated","last_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"cumulative_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"request_count":1,"tool_count":0,"tool_error_count":0,"tool_total_ms":0,"truncated_reason":null}`,
		},
		{
			name: "explicit null truncated_message_id",
			raw:  `{"type":"usage.updated","last_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"cumulative_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"request_count":1,"tool_count":0,"tool_error_count":0,"tool_total_ms":0,"truncated_reason":"max_tokens","truncated_message_id":null}`,
		},
		{
			name: "empty truncated_message_id",
			raw:  `{"type":"usage.updated","last_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"cumulative_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"request_count":1,"tool_count":0,"tool_error_count":0,"tool_total_ms":0,"truncated_reason":"max_tokens","truncated_message_id":"   "}`,
		},
		{
			name: "truncated_message_id without truncated_reason",
			raw:  `{"type":"usage.updated","last_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"cumulative_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"request_count":1,"tool_count":0,"tool_error_count":0,"tool_total_ms":0,"truncated_message_id":"msg_orphan"}`,
		},
		{
			name: "invalid step truncated_reason",
			raw:  `{"type":"usage.updated","last_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"cumulative_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"request_count":1,"tool_count":0,"tool_error_count":0,"tool_total_ms":0,"steps":[{"sequence":1,"granularity":"delta","started_at_unix_ms":1,"responded_at_unix_ms":2,"usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"truncated_reason":"length"}]}`,
		},
		{
			name: "explicit null step truncated_reason",
			raw:  `{"type":"usage.updated","last_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"cumulative_usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"request_count":1,"tool_count":0,"tool_error_count":0,"tool_total_ms":0,"steps":[{"sequence":1,"granularity":"delta","started_at_unix_ms":1,"responded_at_unix_ms":2,"usage":{"input":1,"cache_read":0,"cache_write":0,"output":1},"truncated_reason":null}]}`,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := normalizeOfferedPresentationEvent(json.RawMessage(tc.raw)); !errors.Is(err, ErrInvalid) {
				t.Fatalf("got err=%v, want ErrInvalid", err)
			}
		})
	}
}
