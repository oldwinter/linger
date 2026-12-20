package native

import "testing"

func assertCodexExternalSandboxPolicy(t *testing.T, requests []map[string]any) {
	t.Helper()
	if len(requests) != 1 {
		t.Fatalf("turn/start requests = %d, want 1", len(requests))
	}
	params, ok := requests[0]["params"].(map[string]any)
	if !ok {
		t.Fatalf("turn/start params = %v", requests[0]["params"])
	}
	policy, ok := params["sandboxPolicy"].(map[string]any)
	if !ok || policy["type"] != "externalSandbox" || policy["networkAccess"] != "restricted" {
		t.Fatalf("turn/start sandbox policy = %v", params["sandboxPolicy"])
	}
}
