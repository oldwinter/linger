package lingercontext

import (
	"context"
	"encoding/json"
	"reflect"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/registration"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestExecutionResolverRuntimeDirectivesBackwardCompatibility(t *testing.T) {
	resolver := ExecutionResolver{
		Providers: map[string]ProviderInstallation{
			"antigravity": {Type: "antigravity", ExecutablePath: "/local/bin/agy"},
		},
		WorkspaceGrants: map[string]WorkspaceGrant{
			"grant-local": {GrantID: "grant-local", TenantID: "tenant-acme", Path: "/local/workspace"},
		},
		Views: testContextViews{root: "/local/workspace"},
		Registrations: map[string]RegistrationBinding{
			"registration-agy": {
				RegistrationID: "registration-agy",
				TenantID:       "tenant-acme",
				OwnerActorID:   "actor-alice",
				ProviderType:   "antigravity",
				Status:         registration.StatusOnline,
			},
		},
	}
	command := protocol.Command{
		TenantID:           "tenant-acme",
		RegistrationID:     "registration-agy",
		AssignmentRevision: 1,
		WorkspaceGrantID:   "grant-local",
		RuntimeType:        "antigravity",
		ContextViewRef:     json.RawMessage(`{"receipt_ref":"receipt-1"}`),
	}

	t.Run("omitted_runtime_directives_remains_nil", func(t *testing.T) {
		payload := json.RawMessage(`{
			"kind":"run.start",
			"runtime":{"type":"antigravity","model":"gemini-pro"},
			"session":{},
			"input":{"type":"text","text":"Hello"}
		}`)
		spec, err := resolver.Resolve(context.Background(), command, payload)
		if err != nil {
			t.Fatalf("Resolve(omitted): %v", err)
		}
		if spec.RuntimeDirectives != nil {
			t.Fatalf("spec.RuntimeDirectives = %+v, want nil", spec.RuntimeDirectives)
		}
	})

	t.Run("populated_runtime_directives_unmarshals_cleanly", func(t *testing.T) {
		payload := json.RawMessage(`{
			"kind":"run.start",
			"runtime":{"type":"antigravity","model":"gemini-pro"},
			"session":{},
			"input":{"type":"text","text":"<system-reminder>Inbox</system-reminder>\n\nBuild feature"},
			"runtime_directives":{
				"runtime":"antigravity",
				"commands":["/plan","/grill-me"],
				"prompt_body":"Design the new feature"
			}
		}`)
		spec, err := resolver.Resolve(context.Background(), command, payload)
		if err != nil {
			t.Fatalf("Resolve(populated): %v", err)
		}
		want := &provider.RuntimeDirectives{
			Runtime:    "antigravity",
			Commands:   []string{"/plan", "/grill-me"},
			PromptBody: "Design the new feature",
		}
		if !reflect.DeepEqual(spec.RuntimeDirectives, want) {
			t.Fatalf("spec.RuntimeDirectives = %#v, want %#v", spec.RuntimeDirectives, want)
		}
	})
}
