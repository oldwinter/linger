//go:build !windows

package daemon

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

// A missing thread provider is local to one session. A model refusal would
// instead evict the model from the Computer's catalog for all Contexts.
func TestCodexResumePreservesModelCatalog(t *testing.T) {
	t.Parallel()
	f := newJoinProviderFixture(t, "codex")
	d := f.daemon
	d.runtimeFailureDetail.Store(true)
	rejected := provider.NewRejectedModels(nil)
	rejected.SetFingerprint("codex", func() string { return "same-account" })
	d.captureModelRejectionSnapshot = rejected.Snapshot
	refusals := 0
	d.onModelUnavailableWithSnapshot = func(runtime, model string, snap provider.RejectionSnapshot) {
		refusals++
		rejected.RejectIfCurrent(runtime, model, snap)
	}
	d.onModelUnavailable = func(runtime, model string) {
		refusals++
		rejected.Reject(runtime, model)
	}
	const model = "gpt-5.4"
	run := func(id, scope, program string) protocol.Event {
		t.Helper()
		spec := f.spec
		spec.ScopeID, spec.ExecutablePath = scope, program
		spec.Prompt, spec.Model = "ping", model
		d.operationResolver = joinProviderResolver{spec: spec}
		start := startFromPrepare(prepareCommand(id))
		start.ExecutionContextKey = scope
		if err := d.handleOperationStart(t.Context(), f.stream, start); err != nil {
			t.Fatal(err)
		}
		terminal := waitTerminalOperationEvent(t, f.stream, id)
		d.WaitForOperations()
		return terminal
	}
	unconfigured := filepath.Join(t.TempDir(), "codex")
	// A child publishes the script so this process never holds a writer fd
	// that a sibling fork can inherit into execve (golang/go#22315).
	if err := writeExecutableFromChild(unconfigured, missingThreadProviderScript); err != nil {
		t.Fatal(err)
	}
	failed := run("missing", "context-1", unconfigured)
	var terminal struct {
		Failure provider.RuntimeExecutionFailure
	}
	if err := json.Unmarshal(failed.Payload, &terminal); err != nil {
		t.Fatal(err)
	}
	filtered := rejected.Filter([]provider.RuntimeDiagnostic{{
		Type: "codex", Status: "ready", Models: []provider.RuntimeModel{{ID: model}},
	}})
	models := filtered[0].Models
	t.Logf("run.start failure=%s refusal callbacks=%d models retained=%d/1", terminal.Failure.Code, refusals, len(models))
	if refusals != 0 || len(models) != 1 || models[0].ID != model {
		t.Fatal("thread provider error removed a healthy model")
	}
	if failed.Type != protocol.EventOperationFailed || terminal.Failure.Code != "execution_failed" ||
		!strings.Contains(terminal.Failure.Detail, "Restore the provider") || strings.Contains(terminal.Failure.Detail, "private-home") {
		t.Fatalf("unexpected failure: %s %s", failed.Type, failed.Payload)
	}

	// The ordinary test app-server can now serve both the other Context
	// and the original thread. Neither Run needs a new session.
	if err := os.WriteFile(f.release, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = native.StopParkedResidentsForContext("context-2") })
	for _, scope := range []string{"context-2", "context-1"} {
		event := run("retry-"+scope, scope, f.spec.ExecutablePath)
		var payload struct{ Session struct{ ThreadID string } }
		if err := json.Unmarshal(event.Payload, &payload); err != nil || event.Type != protocol.EventOperationCompleted || payload.Session.ThreadID != f.spec.ResumeSessionID {
			t.Fatalf("%s: %s %s", scope, event.Type, event.Payload)
		}
	}
}

const missingThreadProviderScript = `#!/bin/sh
while IFS= read -r line; do
 id=$(printf '%s' "$line" | "$LINGER_TEST_SED" -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
 [ -n "$id" ] || continue
 case "$line" in
 *'"method":"config/read"'*) reply='"result":{"config":{"features":{"memories":false,"memory_tool":false}}}' ;;
 *'"method":"thread/resume"'*) reply='"error":{"code":-32600,"message":"Restore the provider at /Users/private-home/config.toml","data":{"type":"modelProviderNotConfigured"}}' ;;
 *) reply='"result":{}' ;;
 esac
 printf '{"jsonrpc":"2.0","id":%s,%s}\n' "$id" "$reply"
done
`
