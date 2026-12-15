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
