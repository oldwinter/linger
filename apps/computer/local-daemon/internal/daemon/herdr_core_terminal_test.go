package daemon

import (
	"encoding/json"
	"os"
	"testing"

	hc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
)

func TestHerdrCoreRelayPreservesProcessIdentityAndAgentReports(t *testing.T) {
	t.Parallel()
	pid := uint32(98)
	term := hc.Terminal{Address: "t1", CreatedMS: 123, PID: &pid, Reported: true}
	wire, err := json.Marshal(serializeHerdrCoreTerminal(term))
	if err != nil {
		t.Fatal(err)
	}
	var got hc.Terminal
	if err := json.Unmarshal(wire, &got); err != nil {
		t.Fatal(err)
	}
	if got.PID == nil || *got.PID != pid || !got.Reported || got.CreatedMS != term.CreatedMS {
		t.Fatalf("incomplete relay identity: %s", wire)
	}
}

func TestSerializeHerdrCoreStatusIncludesBlockedKind(t *testing.T) {
	t.Parallel()
	kind := "permission"
	progress := uint8(65)
	got := serializeHerdrCoreStatus(&hc.Status{
		State:    "blocked",
		App:      "claude",
		Kind:     &kind,
		Msg:      "Allow bash command?",
		Progress: &progress,
		Title:    "Permission Check",
	})
	m, ok := got.(map[string]any)
	if !ok {
		t.Fatalf("expected map[string]any, got %T", got)
	}
	if m["kind"] != "permission" {
		t.Fatalf("expected kind=permission, got %#v", m["kind"])
	}
	if m["state"] != "blocked" || m["app"] != "claude" || m["msg"] != "Allow bash command?" {
		t.Fatalf("unexpected serialized status: %#v", m)
	}
}

func TestHerdrCoreRunHomeOnExecutor(t *testing.T) {
	t.Parallel()
	srv := newFakeHerdrCoreServer(t)
	d := &Daemon{herdrCore: srv.client()}
	d.herdrCoreV1.Store(true)
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ args, addr, cwd string }{
		{`{"on":"local","line":"codex --no-daemon"}`, "t99", home},
		{`{"on":"remote"}`, "remote/t99", ""},
		{`{"on":"local","cwd":"/chosen"}`, "t99", "/chosen"},
	} {
		result, err := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "run", json.RawMessage(tc.args))
		if err != nil {
			t.Fatal(err)
		}
		srv.mu.Lock()
		term, ok := srv.terminals[tc.addr]
		srv.mu.Unlock()
		if !ok || term.Cwd != tc.cwd {
			t.Fatalf("run = %#v, cwd = %q", result, term.Cwd)
		}
	}
}
