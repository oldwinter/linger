package daemon

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
)

type conversationCore struct {
	HerdrCoreClient
	lookups int
	presses int
	sent    []herdrcore.TerminalSendParams
	current herdrcore.Terminal
}

func (c *conversationCore) TerminalGet(context.Context, herdrcore.TerminalGetParams) (herdrcore.Terminal, error) {
	c.lookups++
	return c.current, nil
}

func (c *conversationCore) TerminalRead(context.Context, herdrcore.TerminalReadParams) (herdrcore.ReadResult, error) {
	return herdrcore.ReadResult{Text: "raw", Complete: true}, nil
}

func TestHerdrCoreConversationOwnerScopeAndStaleFallback(t *testing.T) {
	t.Parallel()
	core := &conversationCore{current: herdrcore.Terminal{Address: "t1", CreatedMS: 999}}
	d := &Daemon{herdrCore: core}
	d.herdrCoreV1.Store(true)
	for _, test := range []struct {
		agent, args string
		lookups     int
	}{
		{"agent", `{"address":"t1","conversation_for":123}`, 0},
		{ownerHerdrCoreAgentID, `{"address":"t1"}`, 0},
		{ownerHerdrCoreAgentID, `{"address":"remote/t1","conversation_for":123}`, 0},
		{ownerHerdrCoreAgentID, `{"address":"t1","conversation_for":123}`, 1},
	} {
		core.lookups = 0
		output, err := d.callHerdrCore(t.Context(), t.Context(), 1, test.agent, "read", json.RawMessage(test.args))
		if err != nil || output["conversation"] != nil || output["text"] != "raw" || core.lookups != test.lookups {
			t.Fatalf("agent %q read %s: lookups %d, output %+v, err %v", test.agent, test.args, core.lookups, output, err)
		}
	}
}

func (c *conversationCore) TerminalKeys(context.Context, herdrcore.TerminalKeysParams) (herdrcore.KeysResult, error) {
	c.presses++
	return herdrcore.KeysResult{}, nil
}

func TestHerdrCoreConversationGuardOnKeys(t *testing.T) {
	t.Parallel()
	stamp := uint64(120)
	core := &conversationCore{current: herdrcore.Terminal{Address: "t1", CreatedMS: 100, State: "live", Turn: 3, StatusMS: &stamp, Status: &herdrcore.Status{State: "blocked"}}}
	d := &Daemon{herdrCore: core}
	for _, args := range []string{
		`{"address":"t1","keys":["enter"],"blocked":{"created_ms":99,"turn":3,"status_ms":120}}`,
		`{"address":"t1","keys":["enter"],"blocked":{"created_ms":100,"turn":2,"status_ms":120}}`,
		`{"address":"t1","keys":["enter"],"blocked":{"created_ms":100,"turn":3,"status_ms":110}}`,
	} {
		got := d.herdrCoreKeys(t.Context(), json.RawMessage(args))
		if got["status"] != herdrcore.AnswerTerminalNotBlocked || core.presses != 0 {
			t.Fatalf("stale key sent: %+v", got)
		}
	}
	d.herdrCoreKeys(t.Context(), json.RawMessage(`{"address":"t1","keys":["down"],"blocked":{"created_ms":100,"turn":3,"status_ms":120}}`))
	if core.presses != 1 {
		t.Fatal("current prompt did not receive key")
	}
}

func (c *conversationCore) TerminalSend(_ context.Context, params herdrcore.TerminalSendParams) (herdrcore.SendResult, error) {
	c.sent = append(c.sent, params)
	return herdrcore.SendResult{}, nil
}

func TestHerdrCoreConversationGuardOnText(t *testing.T) {
	t.Parallel()
	stamp := uint64(120)
	core := &conversationCore{current: herdrcore.Terminal{Address: "t1", CreatedMS: 100, State: "live", Turn: 3, StatusMS: &stamp, Status: &herdrcore.Status{State: "blocked"}}}
	d := &Daemon{herdrCore: core}
	send := func(guard string) map[string]any {
		return d.herdrCoreSend(t.Context(), json.RawMessage(`{"address":"t1","text":"continue","if":"blocked","turn":3,"blocked":`+guard+`}`))
	}
	for _, guard := range []string{
		`{"created_ms":99,"turn":3,"status_ms":120}`,
		`{"created_ms":100,"turn":2,"status_ms":120}`,
		`{"created_ms":100,"turn":3,"status_ms":110}`,
	} {
		if got := send(guard); got["status"] != herdrcore.AnswerTerminalNotBlocked || len(core.sent) > 0 {
			t.Fatalf("stale text sent: %+v", got)
		}
	}
	if got := d.herdrCoreSend(t.Context(), json.RawMessage(`{"address":"t1","text":"continue","blocked":{"created_ms":100,"turn":3,"status_ms":120}}`)); got["status"] != "invalid_arguments" {
		t.Fatalf("ignored guard without if: %+v", got)
	}
	send(`{"created_ms":100,"turn":3,"status_ms":120}`)
	if len(core.sent) != 1 || !core.sent[0].Force || core.sent[0].If != nil || core.sent[0].Text != "continue" || core.lookups != 4 {
		t.Fatalf("guarded delivery: %+v, lookups: %d", core.sent, core.lookups)
	}
}

func TestHerdrCoreConversationRelayHint(t *testing.T) {
	t.Parallel()
	pid := uint32(42)
	term := herdrcore.Terminal{PID: &pid, Argv: []string{"sh", "-c", "pi --session-id 1c53c11d-af66-4edb-9293-01f40dc8f341"},
		Foreground: &herdrcore.Foreground{PID: 42, Name: "node", Argv: []string{"private"}}}
	got := serializeHerdrCoreTerminal(term)
	if got["coding_assistant"] != true || got["argv"] != nil || got["foreground"] != nil {
		t.Fatalf("expected only a recognition hint: %+v", got)
	}
	term.Foreground = &herdrcore.Foreground{PID: 45, Name: "sh"}
	if serializeHerdrCoreTerminal(term)["coding_assistant"] != false {
		t.Fatal("reported a different foreground process as an assistant")
	}
	term.Foreground.Name = "claude.exe"
	if serializeHerdrCoreTerminal(term)["coding_assistant"] != true {
		t.Fatal("missed Windows foreground assistant")
	}
}
