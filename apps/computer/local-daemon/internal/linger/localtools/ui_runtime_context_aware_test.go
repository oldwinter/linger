package localtools

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestComputerMCPExposureForSpec(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name             string
		spec             provider.OperationSpec
		wantExp          string
		wantContextAware bool
		wantDesc         bool
	}{
		{
			name: "fresh non-UI constrained 32K local managed Pi emits context-aware auto deferral",
			spec: provider.OperationSpec{
				Provider:      "pi",
				Model:         "localmodels-lib-qwen3-8b/qwen3-8b",
				ContextWindow: 32768,
				Prompt:        "Refactor the parser in internal/parser.go",
			},
			wantExp:          "auto",
			wantContextAware: true,
			wantDesc:         true,
		},
		{
			name: "fresh non-UI 64K boundary oMLX local Pi emits context-aware auto deferral",
			spec: provider.OperationSpec{
				Provider:      "pi",
				Model:         "omlx/qwen3.5-9b",
				LocalEngine:   "omlx",
				ContextWindow: 65536,
				Prompt:        "Explain how mutexes work in Go",
			},
			wantExp:          "auto",
			wantContextAware: true,
			wantDesc:         true,
		},
		{
			name: "default local Pi model with LocalEngine emits context-aware auto deferral",
			spec: provider.OperationSpec{
				Provider:      "pi",
				Model:         "pi-default",
				LocalEngine:   "llama.cpp",
				ContextWindow: 32768,
				Prompt:        "Summarize CHANGELOG.md",
			},
			wantExp:          "auto",
			wantContextAware: true,
			wantDesc:         true,
		},
		{
			name: "structured UI prompt URL keeps computer direct",
			spec: provider.OperationSpec{
				Provider:      "pi",
				Model:         "localmodels-lib-qwen3-8b/qwen3-8b",
				ContextWindow: 32768,
				Prompt:        "Inspect https://example.com/dashboard",
			},
			wantExp:          "",
			wantContextAware: false,
			wantDesc:         false,
		},
		{
			name: "structured UI prompt tool marker keeps computer direct",
			spec: provider.OperationSpec{
				Provider:      "pi",
				Model:         "localmodels-lib-qwen3-8b/qwen3-8b",
				ContextWindow: 32768,
				Prompt:        "Use ui_exec to check the active window",
			},
			wantExp:          "",
			wantContextAware: false,
			wantDesc:         false,
		},
		{
			name: "resumed session keeps computer unset for dynamic transcript sync",
			spec: provider.OperationSpec{
				Provider:        "pi",
				Model:           "localmodels-lib-qwen3-8b/qwen3-8b",
				ContextWindow:   32768,
				ResumeSessionID: "sess-123",
				Prompt:          "Continue",
			},
			wantExp:          "",
			wantContextAware: false,
			wantDesc:         false,
		},
		{
			name: "resume after yield keeps computer unset",
			spec: provider.OperationSpec{
				Provider:         "pi",
				Model:            "localmodels-lib-qwen3-8b/qwen3-8b",
				ContextWindow:    32768,
				ResumeAfterYield: true,
				Prompt:           "Continue",
			},
			wantExp:          "",
			wantContextAware: false,
			wantDesc:         false,
		},
		{
			name: "large >64K local window keeps computer direct",
			spec: provider.OperationSpec{
				Provider:      "pi",
				Model:         "localmodels-lib-qwen3-32b/qwen3-32b",
				ContextWindow: 131072,
				Prompt:        "Write a unit test",
			},
			wantExp:          "",
			wantContextAware: false,
			wantDesc:         false,
		},
		{
			name: "unknown context window fails safe to direct",
			spec: provider.OperationSpec{
				Provider:      "pi",
				Model:         "localmodels-lib-qwen3-8b/qwen3-8b",
				ContextWindow: 0,
				Prompt:        "Write a unit test",
			},
			wantExp:          "",
			wantContextAware: false,
			wantDesc:         false,
		},
		{
			name: "cloud Anthropic model is untouched",
			spec: provider.OperationSpec{
				Provider:      "pi",
				Model:         "anthropic/claude-sonnet-4-5",
				ContextWindow: 32768,
				Prompt:        "Write a unit test",
			},
			wantExp:          "",
			wantContextAware: false,
			wantDesc:         false,
		},
		{
			name: "cloud OpenAI model is untouched",
			spec: provider.OperationSpec{
				Provider:      "pi",
				Model:         "openai/gpt-5",
				ContextWindow: 32768,
				Prompt:        "Write a unit test",
			},
			wantExp:          "",
			wantContextAware: false,
			wantDesc:         false,
		},
		{
			name: "cloud OpenRouter mlx-community model is untouched even with LocalEngine populated",
			spec: provider.OperationSpec{
				Provider:      "pi",
				Model:         "openrouter/mlx-community/test",
				LocalEngine:   "llama.cpp",
				ContextWindow: 32768,
				Prompt:        "Write a unit test",
			},
			wantExp:          "",
			wantContextAware: false,
			wantDesc:         false,
		},
		{
			name: "cloud Amazon Bedrock model is untouched even with LocalEngine populated",
			spec: provider.OperationSpec{
				Provider:      "pi",
				Model:         "amazon-bedrock/demo",
				LocalEngine:   "llama.cpp",
				ContextWindow: 32768,
				Prompt:        "Write a unit test",
			},
			wantExp:          "",
			wantContextAware: false,
			wantDesc:         false,
		},
		{
			name: "cloud Google Vertex model is untouched even with LocalEngine populated",
			spec: provider.OperationSpec{
				Provider:      "pi",
				Model:         "google-vertex/gemini-2.5-pro",
				LocalEngine:   "llama.cpp",
				ContextWindow: 32768,
				Prompt:        "Write a unit test",
			},
			wantExp:          "",
			wantContextAware: false,
			wantDesc:         false,
		},
		{
			name: "BYOK PolyStrata model is untouched even when LocalEngine is populated",
			spec: provider.OperationSpec{
				Provider:      "pi",
				Model:         "localmodels-byok/qwen3-8b",
				LocalEngine:   "polystrata",
				ContextWindow: 32768,
				Prompt:        "Write a unit test",
			},
			wantExp:          "",
			wantContextAware: false,
			wantDesc:         false,
		},
		{
			name: "nested localmodels-library/localmodels-byok model is untouched",
			spec: provider.OperationSpec{
				Provider:      "pi",
				Model:         "localmodels-library/localmodels-byok/qwen3-8b",
				LocalEngine:   "polystrata",
				ContextWindow: 32768,
				Prompt:        "Write a unit test",
			},
			wantExp:          "",
			wantContextAware: false,
			wantDesc:         false,
		},
		{
			name: "external gateway is untouched",
			spec: provider.OperationSpec{
				Provider:        "pi",
				Model:           "extgw-magpie/qwen3-8b",
				LocalEngine:     "omlx",
				ContextWindow:   32768,
				ExternalGateway: &provider.ExternalGatewayBinding{ProviderID: "magpie"},
				Prompt:          "Write a unit test",
			},
			wantExp:          "",
			wantContextAware: false,
			wantDesc:         false,
		},
		{
			name: "extgw-* prefix without ExternalGateway binding is still untouched",
			spec: provider.OperationSpec{
				Provider:      "pi",
				Model:         "extgw-custom/omlx/qwen3-8b",
				LocalEngine:   "omlx",
				ContextWindow: 32768,
				Prompt:        "Write a unit test",
			},
			wantExp:          "",
			wantContextAware: false,
			wantDesc:         false,
		},
		{
			name: "non-Pi runtime is untouched",
			spec: provider.OperationSpec{
				Provider:      "codex",
				Model:         "localmodels-lib-qwen3-8b/qwen3-8b",
				ContextWindow: 32768,
				Prompt:        "Write a unit test",
			},
			wantExp:          "",
			wantContextAware: false,
			wantDesc:         false,
		},
		{
			name: "explicit LINGER_PI_DEFER_EXTERNAL_MCP=0 disables deferral",
			spec: provider.OperationSpec{
				Provider:      "pi",
				Model:         "localmodels-lib-qwen3-8b/qwen3-8b",
				ContextWindow: 32768,
				Prompt:        "Write a unit test",
				Environment:   map[string]string{"LINGER_PI_DEFER_EXTERNAL_MCP": "0"},
			},
			wantExp:          "",
			wantContextAware: false,
			wantDesc:         false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			gotExp, gotContextAware, gotDesc := computerMCPExposureForSpec(tc.spec)
			if gotExp != tc.wantExp {
				t.Fatalf("exposure = %q, want %q", gotExp, tc.wantExp)
			}
			if gotContextAware != tc.wantContextAware {
				t.Fatalf("contextAware = %v, want %v", gotContextAware, tc.wantContextAware)
			}
			if (gotDesc != "") != tc.wantDesc {
				t.Fatalf("description = %q, want non-empty=%v", gotDesc, tc.wantDesc)
			}
		})
	}
}

func TestLocalBindingSerializesContextAwareAutoExposureWithoutBreakingPermissionGates(t *testing.T) {
	t.Parallel()

	set, err := mcpproxy.Open(t.Context(), nil, mcpproxy.OperationIdentity{
		OperationID:      "op-ctx-aware",
		ExecutionLeaseID: "lease-ctx-aware",
	})
	if err != nil {
		t.Fatalf("mcpproxy.Open: %v", err)
	}
	t.Cleanup(func() { _ = set.Close() })

	exposure, contextAware, description := computerMCPExposureForSpec(provider.OperationSpec{
		Provider:      "pi",
		Model:         "localmodels-lib-qwen3-8b/qwen3-8b",
		ContextWindow: 32768,
		Prompt:        "Explain Go interfaces",
	})
	if err := set.AddLocal(mcpproxy.LocalBinding{
		Name:         "computer",
		URL:          "http://127.0.0.1:41999/mcp/computer",
		ToolNames:    []string{"ui_exec", "ui_reset"},
		WaitReady:    func(context.Context) error { return nil },
		Close:        func() error { return nil },
		Exposure:     exposure,
		ContextAware: contextAware,
		Description:  description,
	}); err != nil {
		t.Fatalf("AddLocal auto context-aware: %v", err)
	}

	var parsed struct {
		MCPServers map[string]map[string]any `json:"mcpServers"`
	}
	if err := json.Unmarshal(set.Config(), &parsed); err != nil {
		t.Fatalf("unmarshal set.Config: %v", err)
	}
	comp := parsed.MCPServers["computer"]
	if comp["exposure"] != "auto" {
		t.Fatalf("computer exposure = %v, want auto", comp["exposure"])
	}
	if comp["contextAware"] != true {
		t.Fatalf("computer contextAware = %v, want true", comp["contextAware"])
	}
	if comp["description"] != deferredComputerServerDescription {
		t.Fatalf("computer description = %v, want %q", comp["description"], deferredComputerServerDescription)
	}

	// Local tool registration & permission-gate visibility remain intact even when deferred.
	names := set.LocalToolNames()
	if len(names) != 2 || names[0] != "mcp__computer__ui_exec" || names[1] != "mcp__computer__ui_reset" {
		t.Fatalf("LocalToolNames() = %v, want [mcp__computer__ui_exec mcp__computer__ui_reset]", names)
	}

	// Explicit forced deferred binding omits contextAware so it stays distinct from auto deferral.
	explicitSet, err := mcpproxy.Open(t.Context(), nil, mcpproxy.OperationIdentity{
		OperationID:      "op-explicit-deferred",
		ExecutionLeaseID: "lease-explicit-deferred",
	})
	if err != nil {
		t.Fatalf("mcpproxy.Open explicit deferred: %v", err)
	}
	t.Cleanup(func() { _ = explicitSet.Close() })
	if err := explicitSet.AddLocal(mcpproxy.LocalBinding{
		Name:      "computer",
		URL:       "http://127.0.0.1:41997/mcp/computer",
		ToolNames: []string{"ui_exec", "ui_reset"},
		WaitReady: func(context.Context) error { return nil },
		Close:     func() error { return nil },
		Exposure:  "deferred",
	}); err != nil {
		t.Fatalf("AddLocal explicit deferred: %v", err)
	}
	var parsedExplicit struct {
		MCPServers map[string]map[string]any `json:"mcpServers"`
	}
	if err := json.Unmarshal(explicitSet.Config(), &parsedExplicit); err != nil {
		t.Fatalf("unmarshal explicitSet.Config: %v", err)
	}
	if parsedExplicit.MCPServers["computer"]["exposure"] != "deferred" {
		t.Fatalf("explicit deferred exposure = %v, want deferred", parsedExplicit.MCPServers["computer"]["exposure"])
	}
	if _, exists := parsedExplicit.MCPServers["computer"]["contextAware"]; exists {
		t.Fatalf("explicit deferred unexpectedly serialized contextAware: %v", parsedExplicit.MCPServers["computer"])
	}

	// Empty exposure/description omits optional keys for full backwards compatibility.
	directSet, err := mcpproxy.Open(t.Context(), nil, mcpproxy.OperationIdentity{
		OperationID:      "op-direct",
		ExecutionLeaseID: "lease-direct",
	})
	if err != nil {
		t.Fatalf("mcpproxy.Open direct: %v", err)
	}
	t.Cleanup(func() { _ = directSet.Close() })

	if err := directSet.AddLocal(mcpproxy.LocalBinding{
		Name:      "computer",
		URL:       "http://127.0.0.1:41998/mcp/computer",
		ToolNames: []string{"ui_exec", "ui_reset"},
		WaitReady: func(context.Context) error { return nil },
		Close:     func() error { return nil },
	}); err != nil {
		t.Fatalf("AddLocal direct: %v", err)
	}
	var parsedDirect struct {
		MCPServers map[string]map[string]any `json:"mcpServers"`
	}
	if err := json.Unmarshal(directSet.Config(), &parsedDirect); err != nil {
		t.Fatalf("unmarshal directSet.Config: %v", err)
	}
	if _, exists := parsedDirect.MCPServers["computer"]["exposure"]; exists {
		t.Fatalf("direct computer entry unexpectedly serialized exposure: %v", parsedDirect.MCPServers["computer"])
	}
	if _, exists := parsedDirect.MCPServers["computer"]["contextAware"]; exists {
		t.Fatalf("direct computer entry unexpectedly serialized contextAware: %v", parsedDirect.MCPServers["computer"])
	}
	if _, exists := parsedDirect.MCPServers["computer"]["description"]; exists {
		t.Fatalf("direct computer entry unexpectedly serialized description: %v", parsedDirect.MCPServers["computer"])
	}
}

func TestUnifiedUIToolsSchemaSavingsMagnitude(t *testing.T) {
	t.Parallel()

	for _, goos := range []string{"darwin", "linux", "windows"} {
		compactRaw, err := json.Marshal(unifiedUIToolsForOSWithCompact(goos, true))
		if err != nil {
			t.Fatalf("marshal compact (%s): %v", goos, err)
		}
		fullRaw, err := json.Marshal(unifiedUIToolsForOSWithCompact(goos, false))
		if err != nil {
			t.Fatalf("marshal full (%s): %v", goos, err)
		}
		compactTokens := len(compactRaw) / 4
		fullTokens := len(fullRaw) / 4
		t.Logf("%s computer schema: compact=%d bytes (~%d tokens), full=%d bytes (~%d tokens)", goos, len(compactRaw), compactTokens, len(fullRaw), fullTokens)
		if compactTokens < 350 {
			t.Fatalf("%s compact computer schema = %d bytes (~%d tokens), want >= 350 tokens", goos, len(compactRaw), compactTokens)
		}
		if fullTokens < 600 {
			t.Fatalf("%s full computer schema = %d bytes (~%d tokens), want >= 600 tokens", goos, len(fullRaw), fullTokens)
		}
	}
}
