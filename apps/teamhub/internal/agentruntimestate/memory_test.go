package agentruntimestate

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func mustMarshalMemoryDoc(t *testing.T, payload any) json.RawMessage {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal test memory document: %v", err)
	}
	return raw
}

func TestValidateMemoryDocumentBoundaries(t *testing.T) {
	// 3-byte UTF-8 rune ("a" vs CJK character is not needed; use 3-byte Euro sign U+20AC).
	threeByteChar := "\u20ac"
	if len(threeByteChar) != 3 {
		t.Fatalf("unexpected UTF-8 byte width for U+20AC: %d", len(threeByteChar))
	}

	validCases := []struct {
		name string
		doc  json.RawMessage
	}{
		{
			name: "empty object without memory or summary",
			doc:  json.RawMessage(`{}`),
		},
		{
			name: "object with sessions and cursors only",
			doc:  json.RawMessage(`{"revision":0,"sessions":{},"cursors":{}}`),
		},
		{
			name: "memory at exact 200000 byte limit",
			doc: mustMarshalMemoryDoc(t, map[string]any{
				"memory":  strings.Repeat("a", maxAgentMemoryBytes),
				"summary": "",
			}),
		},
		{
			name: "memory at exact 200000 byte limit with multibyte UTF-8",
			doc: mustMarshalMemoryDoc(t, map[string]any{
				"memory": strings.Repeat(threeByteChar, maxAgentMemoryBytes/3) + strings.Repeat("x", maxAgentMemoryBytes%3),
			}),
		},
		{
			name: "summary at exact 8000 byte limit",
			doc: mustMarshalMemoryDoc(t, map[string]any{
				"memory":  "",
				"summary": strings.Repeat("s", maxAgentMemorySummaryBytes),
			}),
		},
		{
			name: "summary at exact 8000 byte limit with multibyte UTF-8",
			doc: mustMarshalMemoryDoc(t, map[string]any{
				"summary": strings.Repeat(threeByteChar, maxAgentMemorySummaryBytes/3) + strings.Repeat("x", maxAgentMemorySummaryBytes%3),
			}),
		},
		{
			name: "both memory and summary at exact byte limits",
			doc: mustMarshalMemoryDoc(t, map[string]any{
				"memory":  strings.Repeat("m", maxAgentMemoryBytes),
				"summary": strings.Repeat("s", maxAgentMemorySummaryBytes),
			}),
		},
	}

	for _, tc := range validCases {
		t.Run("valid/"+tc.name, func(t *testing.T) {
			if err := validateMemoryDocument(tc.doc); err != nil {
				t.Fatalf("validateMemoryDocument(%s) = %v, want nil", tc.name, err)
			}
		})
	}

	invalidCases := []struct {
		name string
		doc  json.RawMessage
	}{
		{
			name: "memory exceeds 200000 bytes by 1",
			doc: mustMarshalMemoryDoc(t, map[string]any{
				"memory": strings.Repeat("a", maxAgentMemoryBytes+1),
			}),
		},
		{
			name: "memory exceeds 200000 bytes with multibyte UTF-8",
			doc: mustMarshalMemoryDoc(t, map[string]any{
				"memory": strings.Repeat(threeByteChar, maxAgentMemoryBytes/3) + strings.Repeat("x", maxAgentMemoryBytes%3+1),
			}),
		},
		{
			name: "summary exceeds 8000 bytes by 1",
			doc: mustMarshalMemoryDoc(t, map[string]any{
				"summary": strings.Repeat("s", maxAgentMemorySummaryBytes+1),
			}),
		},
		{
			name: "summary exceeds 8000 bytes with multibyte UTF-8",
			doc: mustMarshalMemoryDoc(t, map[string]any{
				"summary": strings.Repeat(threeByteChar, maxAgentMemorySummaryBytes/3) + strings.Repeat("x", maxAgentMemorySummaryBytes%3+1),
			}),
		},
		{
			name: "non-object JSON array",
			doc:  json.RawMessage(`[]`),
		},
		{
			name: "non-object JSON string",
			doc:  json.RawMessage(`"hello"`),
		},
		{
			name: "non-object JSON number",
			doc:  json.RawMessage(`42`),
		},
		{
			name: "non-object JSON boolean",
			doc:  json.RawMessage(`true`),
		},
		{
			name: "non-object JSON null",
			doc:  json.RawMessage(`null`),
		},
		{
			name: "empty payload",
			doc:  json.RawMessage(``),
		},
		{
			name: "malformed JSON",
			doc:  json.RawMessage(`{"memory":`),
		},
		{
			name: "non-string memory null",
			doc:  json.RawMessage(`{"memory":null}`),
		},
		{
			name: "non-string memory number",
			doc:  json.RawMessage(`{"memory":123}`),
		},
		{
			name: "non-string memory object",
			doc:  json.RawMessage(`{"memory":{}}`),
		},
		{
			name: "non-string summary null",
			doc:  json.RawMessage(`{"summary":null}`),
		},
		{
			name: "non-string summary array",
			doc:  json.RawMessage(`{"summary":[]}`),
		},
		{
			name: "invalid UTF-8 bytes in document",
			doc:  json.RawMessage([]byte("{\"memory\":\"\xff\"}")),
		},
	}

	service := New(nil)
	for _, tc := range invalidCases {
		t.Run("invalid/"+tc.name, func(t *testing.T) {
			if err := validateMemoryDocument(tc.doc); !errors.Is(err, ErrInvalid) {
				t.Fatalf("validateMemoryDocument(%s) = %v, want ErrInvalid", tc.name, err)
			}
			// CommitMemory must reject before touching the database pool.
			if _, err := service.CommitMemory(t.Context(), "agent_1", 0, tc.doc); !errors.Is(err, ErrInvalid) {
				t.Fatalf("CommitMemory(%s) = %v, want ErrInvalid", tc.name, err)
			}
		})
	}
}

func TestUpdateTenantAgentMemoryRejectsOversizedFieldsBeforeDB(t *testing.T) {
	service := New(nil)
	oversizedSummary := strings.Repeat("s", maxAgentMemorySummaryBytes+1)
	if _, err := service.UpdateTenantAgentMemory(t.Context(), "acct_1", "tenant_1", "agent_1", httpapi.AgentMemoryUpdateRequest{
		ExpectedRevision: 0,
		Memory:           strings.Repeat("m", maxAgentMemoryBytes+1),
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("oversized memory err = %v, want ErrInvalid", err)
	}
	if _, err := service.UpdateTenantAgentMemory(t.Context(), "acct_1", "tenant_1", "agent_1", httpapi.AgentMemoryUpdateRequest{
		ExpectedRevision: 0,
		Memory:           "ok",
		Summary:          &oversizedSummary,
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("oversized summary err = %v, want ErrInvalid", err)
	}
}
