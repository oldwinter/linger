package agentruntimestate

import (
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
	"pgregory.net/rapid"
)

// Regression commits: 29aa9e58e
func TestPropertySessionCheckpointRunTokenRedaction(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		// Assemble credential prefixes via concatenation so test source contains no raw secret prefixes.
		prefix := rapid.SampledFrom([]string{"mcp_ctx_", "cli_ctx_", "th_" + "run_"}).Draw(t, "prefix")
		var token string
		if prefix == "th_"+"run_" {
			left := rapid.StringMatching(`[A-Za-z0-9_-]{16,32}`).Draw(t, "payload")
			right := rapid.StringMatching(`[A-Za-z0-9_-]{16,32}`).Draw(t, "sig")
			token = prefix + left + "." + right
		} else {
			body := rapid.StringMatching(`[A-Za-z0-9._-]{32,64}`).Draw(t, "body")
			token = prefix + body
		}

		lead := rapid.SampledFrom([]string{"", "Bearer ", "token=", "ctx "}).Draw(t, "lead")
		trail := rapid.SampledFrom([]string{"", " ", "\n"}).Draw(t, "trail")
		leaf := lead + token + trail

		// Embed token at arbitrary nesting depth inside maps and slices.
		depth := rapid.IntRange(0, 4).Draw(t, "depth")
		var nested any = leaf
		for d := range depth {
			if rapid.Bool().Draw(t, fmt.Sprintf("slice_%d", d)) {
				nested = []any{"benign", nested}
			} else {
				nested = map[string]any{"field": nested, "ok": true}
			}
		}

		root := map[string]any{
			"threadId": "thread-1",
			"opaque":   nested,
		}
		if !containsRuntimeCredential(root) {
			t.Fatalf("containsRuntimeCredential missed nested %q token at depth %d", prefix, depth)
		}

		raw, err := json.Marshal(root)
		if err != nil {
			t.Fatalf("marshal session: %v", err)
		}
		cp := RuntimeSessionCheckpoint{
			SchemaVersion: 1,
			ProviderKind:  "codex",
			ThreadID:      "thread-1",
			Session:       raw,
		}
		if _, err := validateRuntimeSession(cp); !errors.Is(err, ErrInvalid) {
			t.Fatalf("validateRuntimeSession(schema=1) accepted token (%q): err=%v", prefix, err)
		}

		// Also verify SchemaVersion 2 executionResources envelope rejects nested tokens in skill config.
		v2Doc := map[string]any{
			"nativeSession": map[string]any{"threadId": "thread-1"},
			"executionResources": map[string]any{
				"version":         1,
				"effectiveSha256": strings.Repeat("a", 64),
				"skills": []any{
					map[string]any{
						"skillId":         "skill-one",
						"manifestId":      "manifest-one",
						"manifestVersion": "1.0.0",
						"name":            "skill-one",
						"packageName":     "skill-one",
						"packageSha256":   strings.Repeat("b", 64),
						"source":          "explicit",
						"config":          map[string]any{"embedded": nested},
					},
				},
			},
		}
		rawV2, err := json.Marshal(v2Doc)
		if err != nil {
			t.Fatalf("marshal v2 session: %v", err)
		}
		cpV2 := RuntimeSessionCheckpoint{
			SchemaVersion: 2,
			ProviderKind:  "codex",
			ThreadID:      "thread-1",
			Session:       rawV2,
		}
		if _, err := validateRuntimeSession(cpV2); !errors.Is(err, ErrInvalid) {
			t.Fatalf("validateRuntimeSession(schema=2) accepted token (%q): err=%v", prefix, err)
		}

		// Sensitive header map keys (authorization, http_headers) are always rejected too.
		headerKey := rapid.SampledFrom([]string{"authorization", "Authorization", "http_headers", "httpHeaders"}).Draw(t, "headerKey")
		if !containsRuntimeCredential(map[string]any{"threadId": "thread-1", headerKey: "clean"}) {
			t.Fatalf("containsRuntimeCredential missed sensitive key %q", headerKey)
		}

		// Credential-free session passes.
		cleanVal := rapid.StringMatching(`[a-z]{1,20}`).Draw(t, "cleanVal")
		cleanRaw, _ := json.Marshal(map[string]any{"threadId": "thread-1", "note": cleanVal})
		if _, err := validateRuntimeSession(RuntimeSessionCheckpoint{
			SchemaVersion: 1,
			ProviderKind:  "codex",
			ThreadID:      "thread-1",
			Session:       cleanRaw,
		}); err != nil {
			t.Fatalf("validateRuntimeSession rejected clean session: %v", err)
		}
	})
}

// Regression commits: a91ba6208
func TestPropertyMemoryDocumentShapeAndByteCaps(t *testing.T) {
	t.Parallel()

	oversizedDoc := json.RawMessage(`{"memory":"` + strings.Repeat("a", maxAgentMemoryDocumentSize) + `"}`)

	t.Run("invalid_utf8_json_shape_and_oversized_payload", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			// Oversized payload > maxAgentMemoryDocumentSize is rejected.
			if err := validateMemoryDocument(oversizedDoc); !errors.Is(err, ErrInvalid) {
				t.Fatalf("oversized document err = %v, want ErrInvalid", err)
			}

			// Invalid UTF-8 bytes are rejected.
			badUTF8 := append(rapid.SliceOfN(rapid.ByteRange(0x20, 0x7e), 0, 16).Draw(t, "prefix"), 0xff, 0xfe)
			if err := validateMemoryDocument(json.RawMessage(badUTF8)); !errors.Is(err, ErrInvalid) {
				t.Fatalf("invalid UTF-8 err = %v, want ErrInvalid", err)
			}

			// Non-object top-level JSON values are rejected.
			nonObj := rapid.SampledFrom([]string{
				"", "   ", "null", "true", "false", "0", "42", "-3.14", `"hello"`, "[]", "[1,2,3]", `{"broken":`,
			}).Draw(t, "nonObj")
			if err := validateMemoryDocument(json.RawMessage(nonObj)); !errors.Is(err, ErrInvalid) {
				t.Fatalf("non-object/malformed JSON %q err = %v, want ErrInvalid", nonObj, err)
			}

			// Non-string memory or summary fields are rejected.
			nonStrVal := rapid.SampledFrom([]string{"null", "true", "false", "123", "[]", "{}"}).Draw(t, "nonStrVal")
			field := rapid.SampledFrom([]string{"memory", "summary"}).Draw(t, "field")
			doc := json.RawMessage(`{"` + field + `":` + nonStrVal + `}`)
			if err := validateMemoryDocument(doc); !errors.Is(err, ErrInvalid) {
				t.Fatalf("non-string %s=%s err = %v, want ErrInvalid", field, nonStrVal, err)
			}
		})
	})

	t.Run("memory_and_summary_exact_byte_cap_boundaries", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			unit := rapid.SampledFrom([]string{"a", "\u00e9", "\u20ac", "\U0001f680"}).Draw(t, "unit")
			// Pick byte targets around 0, mid-range, exact boundary, and over boundary.
			memLen := rapid.OneOf(
				rapid.IntRange(0, 64),
				rapid.IntRange(maxAgentMemoryBytes-8, maxAgentMemoryBytes+8),
			).Draw(t, "memLen")
			sumLen := rapid.OneOf(
				rapid.IntRange(0, 64),
				rapid.IntRange(maxAgentMemorySummaryBytes-8, maxAgentMemorySummaryBytes+8),
			).Draw(t, "sumLen")

			buildExactBytes := func(target int) string {
				if target <= 0 {
					return ""
				}
				reps := target / len(unit)
				rem := target % len(unit)
				return strings.Repeat(unit, reps) + strings.Repeat("x", rem)
			}

			memStr := buildExactBytes(memLen)
			sumStr := buildExactBytes(sumLen)
			if len(memStr) != memLen || len(sumStr) != sumLen {
				t.Fatalf("unexpected built byte lengths")
			}

			payload := map[string]any{
				"revision": 1,
				"sessions": map[string]any{},
			}
			includeMem := rapid.Bool().Draw(t, "includeMem")
			includeSum := rapid.Bool().Draw(t, "includeSum")
			if includeMem {
				payload["memory"] = memStr
			}
			if includeSum {
				payload["summary"] = sumStr
			}

			raw, err := json.Marshal(payload)
			if err != nil {
				t.Fatalf("marshal payload: %v", err)
			}

			wantInvalid := (includeMem && memLen > maxAgentMemoryBytes) ||
				(includeSum && sumLen > maxAgentMemorySummaryBytes)

			gotErr := validateMemoryDocument(raw)
			if wantInvalid {
				if !errors.Is(gotErr, ErrInvalid) {
					t.Fatalf("validateMemoryDocument(mem=%d/%v, sum=%d/%v) = %v, want ErrInvalid",
						memLen, includeMem, sumLen, includeSum, gotErr)
				}
			} else if gotErr != nil {
				t.Fatalf("validateMemoryDocument(mem=%d/%v, sum=%d/%v) = %v, want nil",
					memLen, includeMem, sumLen, includeSum, gotErr)
			}

			// Direct check on validateMemoryStringField.
			encodedMem, _ := json.Marshal(memStr)
			fieldErr := validateMemoryStringField(encodedMem, maxAgentMemoryBytes)
			if (memLen > maxAgentMemoryBytes) != errors.Is(fieldErr, ErrInvalid) {
				t.Fatalf("validateMemoryStringField(len=%d) = %v", memLen, fieldErr)
			}
		})
	})
}

// Regression commits: 4f3bcfebe
func TestPropertySharedTaskScopeSameSponsorDelegation(t *testing.T) {
	t.Parallel()

	idGen := rapid.SampledFrom([]string{"id-a", "id-b", "id-c", "id-d"})

	rapid.Check(t, func(t *rapid.T) {
		tenantID := rapid.SampledFrom([]string{"tenant-1", "tenant-2"}).Draw(t, "tenantID")
		kind := rapid.SampledFrom([]string{"meta", "alter_ego", "document", "unknown"}).Draw(t, "kind")
		agentID := idGen.Draw(t, "agentID")
		roomID := rapid.OneOf(rapid.Just(""), idGen).Draw(t, "roomID")
		taskID := rapid.OneOf(rapid.Just(""), idGen).Draw(t, "taskID")
		docID := rapid.OneOf(rapid.Just(""), idGen).Draw(t, "docID")

		ref := ContextRef{
			Kind:       kind,
			AgentID:    agentID,
			RoomID:     roomID,
			TaskID:     taskID,
			DocumentID: docID,
		}

		// Build a coordinators map with an optional entry for this (tenant, task, agent)
		// plus unrelated tenant/participant distractors.
		coordinators := make(map[taskContextKey]taskContextMetadata)
		hasEntry := rapid.Bool().Draw(t, "hasCoordEntry")
		if hasEntry {
			coordKind := rapid.SampledFrom([]string{
				"room_meta_same_agent",
				"room_meta_other_agent",
				"cross_room_meta",
				"alter_ego",
				"document",
				"corrupt",
			}).Draw(t, "coordKind")

			var coordKey string
			var coordAgentInKey string
			switch coordKind {
			case "room_meta_same_agent":
				coordAgentInKey = agentID
				coordKey, _ = EncodeContextRef(ContextRef{Kind: "meta", AgentID: coordAgentInKey, RoomID: "room-origin"})
			case "room_meta_other_agent":
				coordAgentInKey = rapid.SampledFrom([]string{"agent-coord-1", "agent-coord-2"}).Draw(t, "otherCoordAgent")
				coordKey, _ = EncodeContextRef(ContextRef{Kind: "meta", AgentID: coordAgentInKey, RoomID: "room-origin"})
			case "cross_room_meta":
				coordAgentInKey = agentID
				coordKey = `["meta","` + agentID + `"]`
			case "alter_ego":
				coordAgentInKey = agentID
				coordKey, _ = EncodeContextRef(ContextRef{Kind: "alter_ego", AgentID: agentID, TaskID: "task-parent"})
			case "document":
				coordAgentInKey = agentID
				coordKey, _ = EncodeContextRef(ContextRef{Kind: "document", AgentID: agentID, DocumentID: "doc-1"})
			default:
				coordKey = "not-valid-json"
			}

			infoCoordAgent := rapid.SampledFrom([]string{"", coordAgentInKey, "agent-mismatch"}).Draw(t, "infoCoordAgent")
			sameSponsor := rapid.Bool().Draw(t, "sameSponsor")
			keyTenant := rapid.SampledFrom([]string{tenantID, "tenant-other"}).Draw(t, "keyTenant")
			keyParticipant := rapid.SampledFrom([]string{agentID, "agent-other-participant"}).Draw(t, "keyParticipant")

			coordinators[taskContextKey{
				tenantID:           keyTenant,
				taskID:             taskID,
				participantAgentID: keyParticipant,
			}] = taskContextMetadata{
				coordinatorContextKey: coordKey,
				coordinatorAgentID:    infoCoordAgent,
				sameSponsor:           sameSponsor,
			}
		}

		// Independent oracle specification.
		var want *SharedTaskScope
		switch ref.Kind {
		case "meta":
			if ref.RoomID != "" {
				want = &SharedTaskScope{
					Version:      1,
					TenantID:     tenantID,
					AgentID:      ref.AgentID,
					OriginRoomID: ref.RoomID,
					Role:         "meta",
				}
			}
		case "alter_ego":
			if info, found := coordinators[taskContextKey{tenantID: tenantID, taskID: ref.TaskID, participantAgentID: ref.AgentID}]; found && info.sameSponsor {
				if coord, err := DecodeContextKey(info.coordinatorContextKey); err == nil && coord.Kind == "meta" && coord.RoomID != "" {
					if coord.AgentID == ref.AgentID || (info.coordinatorAgentID != "" && coord.AgentID == info.coordinatorAgentID) {
						want = &SharedTaskScope{
							Version:      1,
							TenantID:     tenantID,
							AgentID:      coord.AgentID,
							OriginRoomID: coord.RoomID,
							Role:         "alter_ego",
							TaskID:       ref.TaskID,
						}
					}
				}
			}
		}

		got := sharedTaskScope(tenantID, ref, coordinators[taskContextKey{tenantID: tenantID, taskID: ref.TaskID, participantAgentID: ref.AgentID}])
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("sharedTaskScope(tenant=%q, ref=%+v) = %+v, want %+v", tenantID, ref, got, want)
		}

		// When ref is canonically encodable, verify contextFromRowWithTaskMetadata propagates the exact same scope.
		var canonicalRef ContextRef
		switch kind {
		case "meta":
			if roomID != "" {
				canonicalRef = ContextRef{Kind: "meta", AgentID: agentID, RoomID: roomID}
			}
		case "alter_ego":
			if taskID != "" {
				canonicalRef = ContextRef{Kind: "alter_ego", AgentID: agentID, TaskID: taskID}
			}
		case "document":
			if docID != "" {
				canonicalRef = ContextRef{Kind: "document", AgentID: agentID, DocumentID: docID}
			}
		}
		if canonicalRef.Kind != "" {
			encodedKey, err := EncodeContextRef(canonicalRef)
			if err != nil {
				t.Fatalf("EncodeContextRef(%+v): %v", canonicalRef, err)
			}
			row := contextRecord{
				ContextKey:        encodedKey,
				TenantID:          tenantID,
				AgentActorID:      "actor-" + agentID,
				AgentManagementID: agentID,
				ContextKind:       canonicalRef.Kind,
				TargetResidency:   "active",
				RoomID:            pgtype.Text{String: canonicalRef.RoomID, Valid: canonicalRef.RoomID != ""},
				TaskID:            pgtype.Text{String: canonicalRef.TaskID, Valid: canonicalRef.TaskID != ""},
				DocumentID:        pgtype.Text{String: canonicalRef.DocumentID, Valid: canonicalRef.DocumentID != ""},
			}
			if canonicalRef.Kind == "meta" && canonicalRef.RoomID != "" {
				row.RoomKind = pgtype.Text{String: "collaboration", Valid: true}
			}
			converted, err := contextFromRowWithTaskMetadata(row, coordinators, nil)
			if err != nil {
				t.Fatalf("contextFromRowWithTaskMetadata failed: %v", err)
			}
			wantConverted := sharedTaskScope(tenantID, canonicalRef, coordinators[taskContextKey{tenantID: tenantID, taskID: canonicalRef.TaskID, participantAgentID: canonicalRef.AgentID}])
			if !reflect.DeepEqual(converted.SharedTaskScope, wantConverted) {
				t.Fatalf("contextFromRowWithTaskMetadata scope = %+v, want %+v", converted.SharedTaskScope, wantConverted)
			}
		}
	})
}
