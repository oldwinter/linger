//go:build !windows

package native

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/runcommunication"
)

// Exercise the app-server reader, turn binding, permission request and HTTP
// client together. Neither a synthetic command failure nor assistant text may
// initiate a message. Only the separate, explicit dynamic tool can do so.
func TestCodexRunReplyThroughAppServer(t *testing.T) {
	for _, tc := range []struct {
		name        string
		failedShell bool
		standard    bool
		verdict     permission.Decision
		outcome     string
		writes      int32
	}{
		{"desktop default", false, true, permission.Allow, "completed", 1},
		{"normal", false, false, permission.Allow, "completed", 1},
		{"command failure", true, false, permission.Allow, "completed", 1},
		{"refused", true, false, permission.Deny, "declined", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var writes atomic.Int32
			hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				writes.Add(1)
				var req runcommunication.Request
				if r.Method != http.MethodPost || r.URL.Path != "/api/agent/v1/run-communication" ||
					r.Header.Get("X-TeamHub-Run-Grant") != "fixture-grant" ||
					json.NewDecoder(r.Body).Decode(&req) != nil || req.Action != "reply" || req.Text != "Public reply" {
					t.Error("unexpected communication request")
				}
				_, _ = w.Write([]byte(`{"state":"confirmed"}`))
			}))
			defer hub.Close()
			turn := codexFakeTurn{Status: "completed", Gate: true}
			if tc.failedShell {
				turn.Items = append(turn.Items,
					codexStartedItem(map[string]any{"type": "commandExecution", "id": "probe", "command": "pwd"}),
					codexCompletedItem(map[string]any{"type": "commandExecution", "id": "probe", "command": "pwd", "status": "failed", "exitCode": 71}))
			}
			turn.Items = append(turn.Items, codexAgentMessage("draft", "Private note", "commentary"),
				map[string]any{"id": 810, "method": "item/tool/call", "params": map[string]any{
					"threadId": "$THREAD", "turnId": "$TURN", "callId": "explicit", "tool": "teamhub_run_reply",
					"arguments": map[string]any{"text": "Public reply"},
				}})
			gate := filepath.Join(t.TempDir(), "complete")
			fake := newCodexFake(t, []codexFakeTurn{turn}, map[string]string{"FAKE_GATE": gate})
			spec := fake.spec()
			defer func() { _ = os.WriteFile(gate, nil, 0600) }()
			spec.SystemPrompt = "Room policy"
			review := &runCommunicationReviewer{verdict: tc.verdict}
			spec.PermissionReviewer = &permission.Reviewer{Requester: review, Environment: permission.Environment{RuntimeVersion: "0.179.0"}}
			spec.CodexPermissionHook = &permission.CodexHook{ReviewPermissions: true}
			expectedReviews := 1
			if tc.standard {
				spec.CodexPermissionHook = &permission.CodexHook{StopHook: true}
				spec.CodexVersion = "0.179.0"
				spec.PermissionReviewer = nil
				expectedReviews = 0
			}
			spec.Communication = runcommunication.New(
				clicredential.RunTokenRequest{TenantID: "tenant", AgentID: "agent", RunID: "run", ContextKind: "room", ContextID: "room", PolicyMode: "default"},
				clicredential.IssuedRunToken{CommunicationStandard: tc.standard, CommunicationGrant: "fixture-grant", AccessToken: "th_run_synthetic.fixture", RunID: "run", ContextKind: "room", ContextID: "room", PolicyMode: "default", ExpiresAt: time.Now().Add(time.Minute),
					Profile: clicredential.Profile{TenantID: "tenant", AgentID: "agent", URL: hub.URL}},
			)
			run, err := fake.scopedRuntime(nil, "context", "agent").Start(t.Context(), "go", spec)
			if err != nil {
				t.Fatal(err)
			}
			deadline := time.After(10 * time.Second)
			calls, outputs := 0, 0
			for {
				select {
				case event, ok := <-run.Events:
					if !ok {
						if calls != 1 || outputs != 1 || writes.Load() != tc.writes || review.count != expectedReviews {
							t.Fatalf("outputs=%d, writes=%d, reviews=%d", outputs, writes.Load(), review.count)
						}
						starts := fake.requests("thread/start")
						if len(starts) != 1 {
							t.Fatal("expected one thread start")
						}
						params, _ := starts[0]["params"].(map[string]any)
						tools, _ := params["dynamicTools"].([]any)
						if len(tools) != 4 || (!tc.standard && params["approvalPolicy"] != "untrusted") || (tc.standard && params["approvalPolicy"] != nil) {
							t.Fatal("incorrect capability or unexpected change to the existing approval policy")
						}
						guide, _ := params["developerInstructions"].(string)
						if !strings.HasPrefix(guide, spec.SystemPrompt) {
							t.Fatal("existing room policy missing")
						}
						for _, tool := range tools {
							entry, _ := tool.(map[string]any)
							name, _ := entry["name"].(string)
							if name == "" || !strings.Contains(guide, name) {
								t.Fatal("native communication absent from the negotiated room instructions")
							}
						}
						select {
						case out := <-run.Outcome:
							if out.Status != statusCompleted {
								t.Fatalf("unexpected turn outcome %s", out.Status)
							}
						case <-deadline:
							t.Fatal("no outcome")
						}
						return
					}
					if event.Kind == EventToolCall && event.InvocationID == "explicit" {
						calls++
						if len(event.Input) != 1 || event.Input["run_communication_action"] != "reply" {
							t.Error("expected only the public action discriminator")
						}
					}
					if event.Kind == EventToolOutput && event.InvocationID == "explicit" {
						outputs++
						if event.Status != tc.outcome || event.ActivityKind != ActivityMessage || event.IsError != (tc.outcome == "declined") {
							t.Error("incorrect public activity")
						}
						if err := os.WriteFile(gate, nil, 0600); err != nil {
							t.Fatal(err)
						}
					}
				case <-deadline:
					t.Fatal("native tool did not finish")
				}
			}
		})
	}
}

func TestCodexUnnegotiatedRunKeepsOriginalRoomInstructions(t *testing.T) {
	fake := newCodexFake(t, []codexFakeTurn{{Status: "completed"}}, nil)
	spec := fake.spec()
	spec.SystemPrompt = "Room policy"
	spec.PermissionReviewer = &permission.Reviewer{Requester: &runCommunicationReviewer{}, Environment: permission.Environment{RuntimeVersion: "0.179.0"}}
	spec.CodexPermissionHook = &permission.CodexHook{ReviewPermissions: true}
	run, err := fake.scopedRuntime(nil, "context", "agent").Start(t.Context(), "go", spec)
	if err != nil {
		t.Fatal(err)
	}
	for range run.Events {
	}
	if out := <-run.Outcome; out.Status != statusCompleted {
		t.Fatalf("unexpected turn outcome %s", out.Status)
	}
	starts := fake.requests("thread/start")
	if len(starts) != 1 {
		t.Fatal("expected one thread start")
	}
	params, _ := starts[0]["params"].(map[string]any)
	if params["dynamicTools"] != nil || params["developerInstructions"] != spec.SystemPrompt {
		t.Fatal("unnegotiated thread advertised native delivery")
	}
}
