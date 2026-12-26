package daemon

import (
	"bytes"
	"encoding/json"
	"testing"
)

func TestGatewayNegotiatesRuntimeCommands(t *testing.T) {
	raw := json.RawMessage(`[{"type":"antigravity","status":"ready","protocol":"acp","checked_at":"2026-12-01T00:00:00Z","models":[],"available_commands":[{"name":"goal"}]}]`)
	for _, welcome := range []bool{false, true} {
		legacy, changed := filterGatewayDiagnosticsJSON(raw, welcome, welcome, welcome, welcome, welcome, welcome)
		if !changed || bytes.Contains(legacy, []byte("available_commands")) || !bytes.Contains(legacy, []byte("antigravity")) {
			t.Fatalf("welcome=%v: legacy payload = %s", welcome, legacy)
		}
	}
	current, changed := filterGatewayDiagnosticsJSON(raw, true, true, true, true, true, true, true)
	if changed || !bytes.Equal(current, raw) || !bytes.Contains(current, []byte("goal")) {
		t.Fatalf("negotiated payload = %s", current)
	}
}
