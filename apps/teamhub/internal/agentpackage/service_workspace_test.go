package agentpackage

import (
	"context"
	"testing"
	"time"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type spyMCPServerStore struct {
	existingShared []httpapi.AgentMcpServer
	createdShared  []httpapi.AgentMcpServerCreateRequest
}

func (s *spyMCPServerStore) SetAgentInheritShared(context.Context, string, string, string, bool) (httpapi.AgentMcpSettingsResponse, error) {
	return httpapi.AgentMcpSettingsResponse{}, nil
}

func (s *spyMCPServerStore) ListAgentServers(context.Context, string, string, string) (httpapi.AgentMcpServerListResponse, error) {
	return httpapi.AgentMcpServerListResponse{}, nil
}

func (s *spyMCPServerStore) CreateAgentServer(context.Context, string, string, string, httpapi.AgentMcpServerCreateRequest) (httpapi.AgentMcpServer, error) {
	return httpapi.AgentMcpServer{}, nil
}

func (s *spyMCPServerStore) ListTenantSharedServers(context.Context, string, string) (httpapi.TenantSharedMcpServerListResponse, error) {
	return httpapi.TenantSharedMcpServerListResponse{Servers: s.existingShared}, nil
}

func (s *spyMCPServerStore) CreateTenantSharedServer(_ context.Context, _, _ string, req httpapi.AgentMcpServerCreateRequest) (httpapi.AgentMcpServer, error) {
	s.createdShared = append(s.createdShared, req)
	return httpapi.AgentMcpServer{Name: req.Name}, nil
}

func TestNewServiceNilMCPServerDoesNotWrapTypedNil(t *testing.T) {
	t.Parallel()
	svc := NewService(nil, nil, nil, nil, nil, nil, nil)
	if svc.mcpServers != nil {
		t.Fatalf("expected nil mcpServers interface when nil *mcpserver.Service is passed")
	}
}

func TestImportWorkspaceModulesGatesSharedMCPsOnImportAccountSettings(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 14, 9, 0, 0, 0, time.UTC)
	sharedMCPs := []RawMCPServer{
		{
			Name:      "shared-public-docs",
			Transport: "streamable_http",
			URL:       "https://mcp.example.com/docs",
			Enabled:   true,
		},
		{
			Name:      "shared-local-intranet",
			Transport: "streamable_http",
			URL:       "http://127.0.0.1:8787/mcp",
			Enabled:   true,
		},
	}

	buildParsedBundle := func(t *testing.T, agents []ExportSource) *ParsedBundle {
		t.Helper()
		res, err := BuildBundleArchive(BundleExportSource{
			ExportedAt: now,
			Agents:     agents,
			AccountSettings: &WorkspaceAccountSettings{
				ClientPreferences: map[string]any{
					"theme": "dark",
				},
			},
			SharedMCPs: sharedMCPs,
		})
		if err != nil {
			t.Fatalf("BuildBundleArchive: %v", err)
		}
		if res.Blocked {
			t.Fatalf("unexpected secret scan block: %+v", res.Findings)
		}
		upload, err := ParseAndValidateUpload(res.Archive, "", DefaultBundleLimits())
		if err != nil {
			t.Fatalf("ParseAndValidateUpload: %v", err)
		}
		if upload.Bundle == nil {
			t.Fatal("expected parsed bundle")
		}
		summary := buildWorkspacePreviewSummary(upload.Bundle)
		if summary == nil || summary.SharedMCPsCount != 2 {
			t.Fatalf("expected WorkspacePreviewSummary.SharedMCPsCount=2, got %+v", summary)
		}
		return upload.Bundle
	}

	zeroAgentBundle := buildParsedBundle(t, nil)
	multiAgentBundle := buildParsedBundle(t, []ExportSource{
		{
			ExportedAt:   now,
			Name:         "Release Guardian",
			Description:  "Checks release readiness.",
			SoulMarkdown: "# Release Guardian\nVerify releases carefully.\n",
		},
		{
			ExportedAt:   now,
			Name:         "Docs Curator",
			Description:  "Maintains documentation.",
			SoulMarkdown: "# Docs Curator\nKeep docs accurate.\n",
		},
	})

	cases := []struct {
		name                  string
		bundle                *ParsedBundle
		importAccountSettings bool
		importMCPServers      bool
		wantImported          int
		wantCreated           int
		wantChecklist         int
		wantClientPrefs       bool
	}{
		{
			name:                  "0-agent bundle opts out when ImportAccountSettings is false even if ImportMCPServers is true",
			bundle:                zeroAgentBundle,
			importAccountSettings: false,
			importMCPServers:      true,
			wantImported:          0,
			wantCreated:           0,
			wantChecklist:         0,
			wantClientPrefs:       false,
		},
		{
			name:                  "0-agent bundle imports shared MCPs when ImportAccountSettings is true",
			bundle:                zeroAgentBundle,
			importAccountSettings: true,
			importMCPServers:      true,
			wantImported:          1,
			wantCreated:           1,
			wantChecklist:         1,
			wantClientPrefs:       true,
		},
		{
			name:                  "multi-agent bundle opts out of shared MCPs when ImportAccountSettings is false and ImportMCPServers is true",
			bundle:                multiAgentBundle,
			importAccountSettings: false,
			importMCPServers:      true,
			wantImported:          0,
			wantCreated:           0,
			wantChecklist:         0,
			wantClientPrefs:       false,
		},
		{
			name:                  "multi-agent bundle imports shared MCPs when ImportAccountSettings is true even if per-agent ImportMCPServers is false",
			bundle:                multiAgentBundle,
			importAccountSettings: true,
			importMCPServers:      false,
			wantImported:          1,
			wantCreated:           1,
			wantChecklist:         1,
			wantClientPrefs:       true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			spy := &spyMCPServerStore{}
			svc := &Service{mcpServers: spy}
			opts := DefaultImportOptions()
			opts.ImportAccountSettings = tc.importAccountSettings
			opts.ImportMCPServers = tc.importMCPServers

			res, checklist := svc.importWorkspaceModules(
				t.Context(),
				nil,
				"acc_test",
				"ten_test",
				"actor_test",
				tc.bundle,
				opts,
				nil,
			)
			if res == nil {
				t.Fatal("expected non-nil WorkspaceImportResult")
			}
			if res.SharedMCPsImported != tc.wantImported {
				t.Fatalf("SharedMCPsImported = %d, want %d", res.SharedMCPsImported, tc.wantImported)
			}
			if len(spy.createdShared) != tc.wantCreated {
				t.Fatalf("CreateTenantSharedServer calls = %d, want %d", len(spy.createdShared), tc.wantCreated)
			}
			if len(checklist) != tc.wantChecklist {
				t.Fatalf("checklist items = %d (%+v), want %d", len(checklist), checklist, tc.wantChecklist)
			}
			if gotPrefs := len(res.ClientPreferences) > 0; gotPrefs != tc.wantClientPrefs {
				t.Fatalf("has ClientPreferences = %v, want %v", gotPrefs, tc.wantClientPrefs)
			}
			if tc.wantCreated > 0 && spy.createdShared[0].Name != "shared-public-docs" {
				t.Fatalf("created shared MCP name = %q, want shared-public-docs", spy.createdShared[0].Name)
			}
		})
	}
}
