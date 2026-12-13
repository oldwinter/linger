package privacy

import (
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"
)

func TestStreamRehydratorSplitBoundaries(t *testing.T) {
	t.Parallel()

	vault := NewVault(VaultConfig{})
	pCompany := vault.GetOrCreatePlaceholder("s1", CategoryCompany, "Northstar Labs")
	pPerson := vault.GetOrCreatePlaceholder("s1", CategoryPerson, "Elena Vance")
	pIP := vault.GetOrCreatePlaceholder("s1", CategoryInternalIP, "10.42.0.9")
	pSecret := vault.GetOrCreatePlaceholder("s1", CategorySecret, `quote"and\slash`+"\nline2")
	if pCompany != "{{COMPANY_1}}" || pPerson != "{{PERSON_1}}" || pIP != "{{INTERNAL_IP_1}}" || pSecret != "{{SECRET_1}}" {
		t.Fatalf("unexpected placeholders: %s %s %s %s", pCompany, pPerson, pIP, pSecret)
	}

	cases := []struct {
		name      string
		chunks    []string
		wantText  string
		wantCount int
	}{
		{
			name:      "split mid-placeholder {{COMP + ANY_1}}",
			chunks:    []string{"Contact {{COMP", "ANY_1}} today."},
			wantText:  "Contact Northstar Labs today.",
			wantCount: 1,
		},
		{
			name:      "split between opening braces { and {PERSON_1}}",
			chunks:    []string{"Hi {", "{PERSON_1}}!"},
			wantText:  "Hi Elena Vance!",
			wantCount: 1,
		},
		{
			name:      "split between closing braces {{INTERNAL_IP_1} and }",
			chunks:    []string{"Host {{INTERNAL_IP_1}", "} ready"},
			wantText:  "Host 10.42.0.9 ready",
			wantCount: 1,
		},
		{
			name:      "1-byte at a time streaming with adjacent placeholders",
			chunks:    splitByByte("{{PERSON_1}}@{{COMPANY_1}}({{INTERNAL_IP_1}})"),
			wantText:  "Elena Vance@Northstar Labs(10.42.0.9)",
			wantCount: 3,
		},
		{
			name:      "triple brace prefix {{{PERSON_1}}",
			chunks:    []string{"{{{PER", "SON_1}}"},
			wantText:  "{Elena Vance",
			wantCount: 1,
		},
		{
			name:      "false start followed by real placeholder",
			chunks:    []string{"{{NOT_REAL ", "and {{COMP", "ANY_1}}"},
			wantText:  "{{NOT_REAL and Northstar Labs",
			wantCount: 1,
		},
		{
			name:      "unknown placeholder left intact",
			chunks:    []string{"Keep {{COMPANY_", "99}} intact"},
			wantText:  "Keep {{COMPANY_99}} intact",
			wantCount: 0,
		},
		{
			name:      "incomplete token flushed cleanly on EOF",
			chunks:    []string{"Trailing {{COMP"},
			wantText:  "Trailing {{COMP",
			wantCount: 0,
		},
		{
			name:      "special characters preserved in plain stream",
			chunks:    []string{"val={{SEC", "RET_1}}!"},
			wantText:  "val=quote\"and\\slash\nline2!",
			wantCount: 1,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := NewStreamRehydrator(vault, "s1")
			var b strings.Builder
			for _, ch := range tc.chunks {
				b.WriteString(r.Process(ch))
			}
			b.WriteString(r.Flush())
			if got := b.String(); got != tc.wantText {
				t.Fatalf("got %q, want %q", got, tc.wantText)
			}
			if got := r.RehydratedCount(); got != tc.wantCount {
				t.Fatalf("rehydrated count: got %d, want %d", got, tc.wantCount)
			}
		})
	}
}

func TestRehydratingReaderIO(t *testing.T) {
	t.Parallel()

	vault := NewVault(VaultConfig{})
	_ = vault.GetOrCreatePlaceholder("s1", CategoryCompany, "Acme Systems")

	src := io.NopCloser(strings.NewReader("Deploy for {{COMPANY_1}} done."))
	var closedCount int
	reader := NewRehydratingReader(src, vault, "s1", func(c int) { closedCount = c })

	// Read 3 bytes at a time to force arbitrary buffer splits.
	var out strings.Builder
	buf := make([]byte, 3)
	for {
		n, err := reader.Read(buf)
		if n > 0 {
			out.Write(buf[:n])
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("unexpected read error: %v", err)
		}
	}
	if err := reader.Close(); err != nil {
		t.Fatalf("unexpected close error: %v", err)
	}
	if out.String() != "Deploy for Acme Systems done." {
		t.Fatalf("got %q", out.String())
	}
	if closedCount != 1 {
		t.Fatalf("got closedCount=%d, want 1", closedCount)
	}
}

func TestSSERehydratorOpenAIChatSplitAcrossFrames(t *testing.T) {
	t.Parallel()

	vault := NewVault(VaultConfig{})
	_ = vault.GetOrCreatePlaceholder("s1", CategoryCompany, `Acme "North" Corp`)
	_ = vault.GetOrCreatePlaceholder("s1", CategoryInternalIP, "10.0.5.12")

	// Placeholders split across consecutive OpenAI SSE JSON delta frames,
	// plus trailing unfinished partial "{{FAKE" flushed on finish_reason.
	ssePayload := strings.Join([]string{
		`data: {"id":"1","choices":[{"index":0,"delta":{"content":"Connect {{COMP"}}]}`,
		``,
		`data: {"id":"1","choices":[{"index":0,"delta":{"content":"ANY_1}} to {{INTERNAL_"}}]}`,
		``,
		`data: {"id":"1","choices":[{"index":0,"delta":{"content":"IP_1}} tail {{FAKE"}}]}`,
		``,
		`data: {"id":"1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`,
		``,
		`data: [DONE]`,
		``,
	}, "\n")

	// Feed 7 bytes per chunk to also split TCP packets mid-SSE JSON line!
	reader := NewRehydratingSSEReader(
		io.NopCloser(strings.NewReader(ssePayload)),
		vault,
		"s1",
		ProtocolOpenAIChat,
		nil,
	)
	var rawOut strings.Builder
	buf := make([]byte, 7)
	for {
		n, err := reader.Read(buf)
		if n > 0 {
			rawOut.Write(buf[:n])
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("read error: %v", err)
		}
	}
	_ = reader.Close()

	// Parse every emitted SSE data frame and concatenate delta.content to verify valid JSON + exact text.
	var assembled strings.Builder
	sawDone := false
	for _, line := range strings.Split(rawOut.String(), "\n") {
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		payload := strings.TrimPrefix(line, "data: ")
		if payload == "[DONE]" {
			sawDone = true
			continue
		}
		var frame struct {
			Choices []struct {
				Delta struct {
					Content string `json:"content"`
				} `json:"delta"`
			} `json:"choices"`
		}
		if err := json.Unmarshal([]byte(payload), &frame); err != nil {
			t.Fatalf("emitted invalid JSON SSE frame %q: %v", payload, err)
		}
		for _, ch := range frame.Choices {
			assembled.WriteString(ch.Delta.Content)
		}
	}
	if !sawDone {
		t.Fatalf("expected [DONE] sentinel preserved")
	}
	want := `Connect Acme "North" Corp to 10.0.5.12 tail {{FAKE`
	if assembled.String() != want {
		t.Fatalf("assembled SSE content = %q, want %q", assembled.String(), want)
	}
}

func TestSSERehydratorAnthropicSplitAcrossFrames(t *testing.T) {
	t.Parallel()

	vault := NewVault(VaultConfig{})
	_ = vault.GetOrCreatePlaceholder("s1", CategoryCompany, "Helios Bio")
	_ = vault.GetOrCreatePlaceholder("s1", CategoryPerson, "Samira Patel")

	ssePayload := strings.Join([]string{
		`event: content_block_delta`,
		`data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Prepared for {{PER"}}`,
		``,
		`event: content_block_delta`,
		`data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"SON_1}} at {{COMP"}}`,
		``,
		`event: content_block_delta`,
		`data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ANY_1}}."}}`,
		``,
		`event: content_block_stop`,
		`data: {"type":"content_block_stop","index":0}`,
		``,
		`event: message_stop`,
		`data: {"type":"message_stop"}`,
		``,
	}, "\n")

	rehydrator := NewSSERehydrator(vault, "s1", ProtocolAnthropicMessages)
	out := rehydrator.ProcessChunk(ssePayload) + rehydrator.Flush()

	var assembled strings.Builder
	for _, line := range strings.Split(out, "\n") {
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		var frame struct {
			Type  string `json:"type"`
			Delta struct {
				Text string `json:"text"`
			} `json:"delta"`
		}
		if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &frame); err != nil {
			t.Fatalf("invalid anthropic frame JSON: %v", err)
		}
		if frame.Type == "content_block_delta" {
			assembled.WriteString(frame.Delta.Text)
		}
	}
	want := "Prepared for Samira Patel at Helios Bio."
	if assembled.String() != want {
		t.Fatalf("got %q, want %q", assembled.String(), want)
	}
	if rehydrator.RehydratedCount() != 2 {
		t.Fatalf("expected 2 rehydrated tokens, got %d", rehydrator.RehydratedCount())
	}
}

func TestSSERehydratorOpenAIResponsesSplitAcrossFrames(t *testing.T) {
	t.Parallel()

	vault := NewVault(VaultConfig{})
	_ = vault.GetOrCreatePlaceholder("s1", CategoryEmail, "lead@northstar.io")

	ssePayload := strings.Join([]string{
		`event: response.output_text.delta`,
		`data: {"type":"response.output_text.delta","item_id":"msg_1","delta":"Notify {{EM"}`,
		``,
		`event: response.output_text.delta`,
		`data: {"type":"response.output_text.delta","item_id":"msg_1","delta":"AIL_1}} asap"}`,
		``,
		`event: response.output_text.done`,
		`data: {"type":"response.output_text.done","item_id":"msg_1","text":"Notify {{EMAIL_1}} asap"}`,
		``,
	}, "\n")

	rehydrator := NewSSERehydrator(vault, "s1", ProtocolOpenAIResponses)
	out := rehydrator.ProcessChunk(ssePayload) + rehydrator.Flush()

	var deltas strings.Builder
	var doneText string
	for _, line := range strings.Split(out, "\n") {
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		var frame struct {
			Type  string `json:"type"`
			Delta string `json:"delta"`
			Text  string `json:"text"`
		}
		if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &frame); err != nil {
			t.Fatalf("invalid responses frame JSON: %v", err)
		}
		if frame.Type == "response.output_text.delta" {
			deltas.WriteString(frame.Delta)
		}
		if frame.Type == "response.output_text.done" {
			doneText = frame.Text
		}
	}
	want := "Notify lead@northstar.io asap"
	if deltas.String() != want {
		t.Fatalf("deltas = %q, want %q", deltas.String(), want)
	}
	if doneText != want {
		t.Fatalf("doneText = %q, want %q", doneText, want)
	}
}

func TestSSERehydratorAnthropicInputJSONDeltaAndNoRecursiveExpansion(t *testing.T) {
	t.Parallel()

	vault := NewVault(VaultConfig{})
	// Ensure restoring SECRET_1 (whose value mentions {{COMPANY_1}}) never recursively expands.
	_ = vault.GetOrCreatePlaceholder("s1", CategoryCompany, "Helios Bio")
	_ = vault.GetOrCreatePlaceholder("s1", CategorySecret, "literal-{{COMPANY_1}}-val")

	ssePayload := strings.Join([]string{
		`event: content_block_delta`,
		`data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"org\":\"{{COMP"}}`,
		``,
		`event: content_block_delta`,
		`data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"ANY_1}}\",\"tok\":\"{{SEC"}}`,
		``,
		`event: content_block_delta`,
		`data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"RET_1}}\"}"}}`,
		``,
		`event: content_block_stop`,
		`data: {"type":"content_block_stop","index":1}`,
		``,
	}, "\n")

	rehydrator := NewSSERehydrator(vault, "s1", ProtocolAnthropicMessages)
	out := rehydrator.ProcessChunk(ssePayload) + rehydrator.Flush()

	var partial strings.Builder
	for _, line := range strings.Split(out, "\n") {
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		var frame struct {
			Type  string `json:"type"`
			Delta struct {
				PartialJSON string `json:"partial_json"`
			} `json:"delta"`
		}
		if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &frame); err != nil {
			t.Fatalf("invalid JSON: %v", err)
		}
		if frame.Type == "content_block_delta" {
			partial.WriteString(frame.Delta.PartialJSON)
		}
	}
	want := `{"org":"Helios Bio","tok":"literal-{{COMPANY_1}}-val"}`
	if partial.String() != want {
		t.Fatalf("got %q, want %q", partial.String(), want)
	}
}

func TestSSERehydratorOpenAIChatToolCallFlushesToToolCallsNotContent(t *testing.T) {
	t.Parallel()

	vault := NewVault(VaultConfig{})
	_ = vault.GetOrCreatePlaceholder("s1", CategoryEmail, "ops@northstar.io")

	// Trailing "{" inside tool_calls arguments is buffered as a possible placeholder prefix
	// until finish_reason arrives without delta.tool_calls (and in a second case, until [DONE]).
	sseWithFinish := strings.Join([]string{
		`data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"send","arguments":"{\"to\":\"{{EMAIL_1}}\",\"meta\":{"}}]}}]}`,
		``,
		`data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}`,
		``,
		`data: [DONE]`,
		``,
	}, "\n")

	rehydrator := NewSSERehydrator(vault, "s1", ProtocolOpenAIChat)
	out := rehydrator.ProcessChunk(sseWithFinish) + rehydrator.Flush()

	var argsBuf strings.Builder
	var contentBuf strings.Builder
	for _, line := range strings.Split(out, "\n") {
		if !strings.HasPrefix(line, "data: ") || strings.TrimSpace(line) == "data: [DONE]" {
			continue
		}
		var frame struct {
			Choices []struct {
				Delta struct {
					Content   string `json:"content"`
					ToolCalls []struct {
						Index    int `json:"index"`
						Function struct {
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"delta"`
			} `json:"choices"`
		}
		if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &frame); err != nil {
			t.Fatalf("invalid frame JSON: %v", err)
		}
		for _, ch := range frame.Choices {
			contentBuf.WriteString(ch.Delta.Content)
			for _, tc := range ch.Delta.ToolCalls {
				argsBuf.WriteString(tc.Function.Arguments)
			}
		}
	}
	if contentBuf.Len() != 0 {
		t.Fatalf("expected empty delta.content, got leaked tool args %q", contentBuf.String())
	}
	wantArgs := `{"to":"ops@northstar.io","meta":{`
	if argsBuf.String() != wantArgs {
		t.Fatalf("tool_calls arguments = %q, want %q", argsBuf.String(), wantArgs)
	}

	// Also verify flushRemainingFrames at [DONE] when no finish_reason was sent.
	sseDoneOnly := strings.Join([]string{
		`data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":2,"function":{"arguments":"{\"a\":\"{"}}]}}]}`,
		``,
		`data: [DONE]`,
		``,
	}, "\n")
	r2 := NewSSERehydrator(vault, "s1", ProtocolOpenAIChat)
	out2 := r2.ProcessChunk(sseDoneOnly) + r2.Flush()
	var tc2Args strings.Builder
	var tc2Content strings.Builder
	for _, line := range strings.Split(out2, "\n") {
		if !strings.HasPrefix(line, "data: ") || strings.TrimSpace(line) == "data: [DONE]" {
			continue
		}
		var frame struct {
			Choices []struct {
				Delta struct {
					Content   string `json:"content"`
					ToolCalls []struct {
						Index    int `json:"index"`
						Function struct {
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"delta"`
			} `json:"choices"`
		}
		if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &frame); err != nil {
			t.Fatalf("invalid frame JSON: %v", err)
		}
		for _, ch := range frame.Choices {
			tc2Content.WriteString(ch.Delta.Content)
			for _, tc := range ch.Delta.ToolCalls {
				if tc.Index != 2 {
					t.Fatalf("expected tool_call index 2, got %d", tc.Index)
				}
				tc2Args.WriteString(tc.Function.Arguments)
			}
		}
	}
	if tc2Content.Len() != 0 {
		t.Fatalf("expected empty content on [DONE] flush, got %q", tc2Content.String())
	}
	if tc2Args.String() != `{"a":"{` {
		t.Fatalf("tool_call args on [DONE] = %q, want %q", tc2Args.String(), `{"a":"{`)
	}
}

func TestSSERehydratorPreservesEventDataPairingWhenFlushingPreFrames(t *testing.T) {
	t.Parallel()

	vault := NewVault(VaultConfig{})
	// Trailing "{" stays buffered until content_block_stop triggers a synthetic preFrame.
	anthropicSSE := strings.Join([]string{
		`event: content_block_delta`,
		`data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"prefix {"}}`,
		``,
		`event: content_block_stop`,
		`data: {"type":"content_block_stop","index":0}`,
		``,
	}, "\n")

	rehydrator := NewSSERehydrator(vault, "s1", ProtocolAnthropicMessages)
	out := rehydrator.ProcessChunk(anthropicSSE) + rehydrator.Flush()

	// Every SSE event block with a data: line must pair event: <type> with data.type == <type>.
	blocks := strings.Split(strings.TrimSpace(out), "\n\n")
	seenStop := false
	for _, blk := range blocks {
		blk = strings.TrimSpace(blk)
		if blk == "" {
			continue
		}
		var evName, dataLine string
		for _, line := range strings.Split(blk, "\n") {
			if strings.HasPrefix(line, "event:") {
				evName = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
			} else if strings.HasPrefix(line, "data:") {
				dataLine = strings.TrimSpace(strings.TrimPrefix(line, "data:"))
			}
		}
		if dataLine == "" {
			t.Fatalf("unexpected event block without data line: %q", blk)
		}
		var payload struct {
			Type string `json:"type"`
		}
		if err := json.Unmarshal([]byte(dataLine), &payload); err != nil {
			t.Fatalf("unmarshal data line %q: %v", dataLine, err)
		}
		if evName != payload.Type {
			t.Fatalf("SSE event/data mismatch in block %q: event=%q data.type=%q", blk, evName, payload.Type)
		}
		if payload.Type == "content_block_stop" {
			seenStop = true
		}
	}
	if !seenStop {
		t.Fatalf("expected content_block_stop event in output: %q", out)
	}
}

func splitByByte(s string) []string {
	out := make([]string, len(s))
	for i := 0; i < len(s); i++ {
		out[i] = s[i : i+1]
	}
	return out
}
