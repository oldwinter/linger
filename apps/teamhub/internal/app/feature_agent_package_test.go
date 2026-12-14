package app

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentconnectedapps"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestPublicBlockedResponseNeverLeaksSecretValues(t *testing.T) {
	t.Parallel()

	synthetic := "sk" + "-proj-" + strings.Repeat("Ab3d9Z", 5)
	findings := agentpackage.ScanContent("SOUL.md", "key="+synthetic)
	if len(findings) == 0 {
		t.Fatal("expected findings for synthetic key")
	}
	resp := publicBlockedResponse(
		"Export blocked.",
		findings,
		[]agentpackage.StrippedItem{{Kind: "mcp_stdio", Name: "local", Reason: "stripped"}},
	)
	encoded, err := json.Marshal(resp)
	if err != nil {
		t.Fatalf("marshal blocked response: %v", err)
	}
	if !resp.Blocked || resp.Code != "SECRET_SCAN_BLOCKED" {
		t.Fatalf("unexpected blocked response metadata: %+v", resp)
	}
	if bytes.Contains(encoded, []byte(synthetic)) {
		t.Fatalf("blocked response JSON leaked secret value")
	}
	if len(resp.Findings) == 0 || resp.Findings[0].RedactedSnippet == nil || !strings.Contains(*resp.Findings[0].RedactedSnippet, "[REDACTED]") {
		t.Fatalf("expected safe redacted_snippet in finding: %+v", resp.Findings)
	}
}

func TestParsePublicAgentPackageMultipartOptions(t *testing.T) {
	t.Parallel()

	res, err := agentpackage.BuildArchive(agentpackage.ExportSource{
		Name:         "Audit Bot",
		Description:  "Checks pull requests.",
		SoulMarkdown: "# Audit Bot\n\nInspect changes carefully.",
	})
	if err != nil || res.Blocked {
		t.Fatalf("build archive: err=%v blocked=%v", err, res.Blocked)
	}

	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, err := writer.CreateFormFile("package", "audit-bot.linger-agent.zip")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write(res.Archive); err != nil {
		t.Fatal(err)
	}
	_ = writer.WriteField("name", "Imported Audit Bot")
	_ = writer.WriteField("runtime_type", "claude")
	_ = writer.WriteField("model", "claude-sonnet-4-5")
	_ = writer.WriteField("import_memory", "false")
	_ = writer.WriteField("import_mcp_servers", "true")
	_ = writer.WriteField("conflict_policy", "overwrite")
	_ = writer.WriteField("workspace_merge_policy", "replace")
	_ = writer.WriteField("visibility_scope", "workspace")
	_ = writer.WriteField("import_personal_profile", "false")
	_ = writer.WriteField("agent_overrides_json", `[{"slug":"audit-bot","name":"Override Bot","conflict_policy":"rename"}]`)
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	req := httptest.NewRequest(http.MethodPost, "/v0/tenants/t1/agents/import-package?dry_run=true", &body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	c.Request = req

	archiveBytes, opts, err := parsePublicAgentPackageMultipart(c, agentpackage.DefaultBundleLimits(), true)
	if err != nil {
		t.Fatalf("parsePublicAgentPackageMultipart failed: %v", err)
	}
	if !bytes.Equal(archiveBytes, res.Archive) {
		t.Fatalf("archive bytes mismatch")
	}
	if !opts.DryRun || opts.NameOverride != "Imported Audit Bot" || opts.RuntimeType != "claude" || opts.Model != "claude-sonnet-4-5" ||
		opts.ImportMemory || !opts.ImportMCPServers || opts.ConflictPolicy != "overwrite" || opts.WorkspaceMergePolicy != "replace" ||
		opts.VisibilityScope != "workspace" || opts.ImportPersonalProfile || !opts.ImportSkills || !opts.ImportSchedules || !opts.ImportLookAround ||
		len(opts.AgentOverrides) != 1 || opts.AgentOverrides[0].Name != "Override Bot" {
		t.Fatalf("unexpected parsed options: %+v", opts)
	}
}

func TestPublicImportResponseOmitsNullSlices(t *testing.T) {
	t.Parallel()

	res, err := agentpackage.BuildArchive(agentpackage.ExportSource{
		Name:         "Clean Bot",
		SoulMarkdown: "Assist with triage.",
	})
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := agentpackage.ParseAndValidateArchive(res.Archive, agentpackage.DefaultLimits())
	if err != nil {
		t.Fatal(err)
	}
	out := publicImportResponse(agentpackage.ImportOutcome{DryRun: true, Parsed: parsed})
	if !out.DryRun || out.Blocked || out.Manifest.Name != "Clean Bot" {
		t.Fatalf("unexpected public import response: %+v", out)
	}
	if out.Findings == nil || out.Plan.Warnings == nil || out.Plan.RequiredConnectors == nil || out.Plan.Stripped == nil {
		t.Fatalf("expected non-nil slices in OpenAPI response: %+v", out)
	}
	var roundtrip httpapi.AgentPackageImportResponse
	encoded, err := json.Marshal(out)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(encoded, &roundtrip); err != nil {
		t.Fatal(err)
	}
}

func TestParsePublicAgentPackageMultipartRejectsOversizedUpload(t *testing.T) {
	t.Parallel()

	limits := agentpackage.DefaultLimits()
	limits.MaxArchiveBytes = 128

	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, err := writer.CreateFormFile("package", "too-big.linger-agent.zip")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write(bytes.Repeat([]byte("A"), 512)); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	req := httptest.NewRequest(http.MethodPost, "/v0/tenants/t1/agents/import-package?dry_run=true", &body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	c.Request = req

	if _, _, err := parsePublicAgentPackageMultipart(c, limits, true); !errors.Is(err, agentpackage.ErrArchiveTooLarge) {
		t.Fatalf("expected ErrArchiveTooLarge, got %v", err)
	}
}

func TestImportAgentCliPackageAuthorizesBeforeDecodingBody(t *testing.T) {
	t.Parallel()

	application := &App{
		agentAuth: agentauth.New(nil),
	}
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	// Invalid JSON body paired with an invalid bearer token must fail at
	// authorization (401/503) BEFORE touching or buffering the body (400).
	req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/agents/import-package", strings.NewReader("{not-valid-json"))
	req.Header.Set("Authorization", "Bearer invalid-token")
	c.Request = req

	application.importAgentCliPackage(c)
	if rec.Code == http.StatusBadRequest {
		t.Fatalf("importAgentCliPackage parsed unauthenticated body before authorization: status=%d body=%s", rec.Code, rec.Body.String())
	}
}

type stubAgentPackageService struct {
	exportCalls       []string
	bundleExportCalls []agentpackage.BundleExportOptions
	importCalls       int
	lastImportOpts    agentpackage.ImportOptions
	exportResult      agentpackage.ExportResult
	exportErr         error
	importOutcome     agentpackage.ImportOutcome
	importErr         error
}

func (s *stubAgentPackageService) ExportForSponsor(_ context.Context, _, _, agentActorID string, _ agentpackage.ExportOptions) (agentpackage.ExportResult, error) {
	s.exportCalls = append(s.exportCalls, agentActorID)
	return s.exportResult, s.exportErr
}

func (s *stubAgentPackageService) ExportBundleForSponsor(_ context.Context, _, _ string, opts agentpackage.BundleExportOptions) (agentpackage.ExportResult, error) {
	s.bundleExportCalls = append(s.bundleExportCalls, opts)
	return s.exportResult, s.exportErr
}

func (s *stubAgentPackageService) ImportForSponsor(_ context.Context, _, _ string, _ []byte, opts agentpackage.ImportOptions) (agentpackage.ImportOutcome, error) {
	s.importCalls++
	s.lastImportOpts = opts
	return s.importOutcome, s.importErr
}

func (s *stubAgentPackageService) SponsorAccountForActor(_ context.Context, _, _ string) (string, error) {
	return "acct_sponsor_1", nil
}

type stubExternalAttribution struct {
	attr agentconnectedapps.ExternalAttribution
	err  error
}

func (s stubExternalAttribution) ResolveExternalAttribution(context.Context, string, string, string, string) (agentconnectedapps.ExternalAttribution, error) {
	return s.attr, s.err
}

func (stubExternalAttribution) ApplyToolWatermark(_ string, args map[string]any, _, _ string) map[string]any {
	return args
}

func TestExportAndImportAgentCliPackageEnforceSelfLockAndExternalIsolation(t *testing.T) {
	t.Parallel()

	auth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_1",
			AgentID:        "agent_general_1",
			AgentActorID:   "actor_general_1",
			AgentType:      "general",
			SponsorActorID: "actor_sponsor_1",
		},
		RoomID: "room_1",
	}

	built, err := agentpackage.BuildArchive(agentpackage.ExportSource{
		Name:         "Self Bot",
		SoulMarkdown: "Assist safely.",
	})
	if err != nil {
		t.Fatalf("BuildArchive: %v", err)
	}

	t.Run("rejects cross-agent export with 403 FORBIDDEN", func(t *testing.T) {
		pkgSvc := &stubAgentPackageService{exportResult: built}
		application := &App{
			agentAuth:           stubConnectorAuthorizer{auth: auth},
			agentPackages:       pkgSvc,
			externalAttribution: stubExternalAttribution{},
		}
		for _, target := range []string{"actor_anotherme_owner", "actor_other_general"} {
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/agents/package/export", strings.NewReader(`{"actor_id":"`+target+`"}`))
			req.Header.Set("Authorization", "Bearer th_agent_test")
			c.Request = req

			application.exportAgentCliPackage(c)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("target=%s: status=%d body=%s, want 403", target, rec.Code, rec.Body.String())
			}
			if !strings.Contains(rec.Body.String(), `"forbidden"`) {
				t.Fatalf("target=%s: expected forbidden code, got %s", target, rec.Body.String())
			}
		}
		if len(pkgSvc.exportCalls) != 0 {
			t.Fatalf("cross-agent export MUST NOT invoke ExportForSponsor, got calls=%v", pkgSvc.exportCalls)
		}
	})

	t.Run("allows self export when actor_id omitted or matches caller", func(t *testing.T) {
		pkgSvc := &stubAgentPackageService{exportResult: built}
		application := &App{
			agentAuth:           stubConnectorAuthorizer{auth: auth},
			agentPackages:       pkgSvc,
			externalAttribution: stubExternalAttribution{},
		}
		for _, payload := range []string{`{}`, `{"actor_id":"actor_general_1"}`} {
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/agents/package/export", strings.NewReader(payload))
			req.Header.Set("Authorization", "Bearer th_agent_test")
			c.Request = req

			application.exportAgentCliPackage(c)
			if rec.Code != http.StatusOK {
				t.Fatalf("payload=%s: status=%d body=%s, want 200", payload, rec.Code, rec.Body.String())
			}
		}
		if len(pkgSvc.exportCalls) != 2 || pkgSvc.exportCalls[0] != "actor_general_1" || pkgSvc.exportCalls[1] != "actor_general_1" {
			t.Fatalf("unexpected export calls: %v", pkgSvc.exportCalls)
		}
	})

	t.Run("rejects external non-owner export and import with 403 FORBIDDEN", func(t *testing.T) {
		pkgSvc := &stubAgentPackageService{exportResult: built}
		application := &App{
			agentAuth:     stubConnectorAuthorizer{auth: auth},
			agentPackages: pkgSvc,
			externalAttribution: stubExternalAttribution{
				attr: agentconnectedapps.ExternalAttribution{
					ExternalNonOwner: true,
					AskerDisplayName: "Mallory",
					AgentDisplayName: "Self Bot",
				},
			},
		}

		exportRec := httptest.NewRecorder()
		exportCtx, _ := gin.CreateTestContext(exportRec)
		exportReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/agents/package/export", strings.NewReader(`{}`))
		exportReq.Header.Set("Authorization", "Bearer th_agent_test")
		exportCtx.Request = exportReq
		application.exportAgentCliPackage(exportCtx)
		if exportRec.Code != http.StatusForbidden {
			t.Fatalf("external non-owner export: status=%d body=%s, want 403", exportRec.Code, exportRec.Body.String())
		}
		if len(pkgSvc.exportCalls) != 0 {
			t.Fatalf("external non-owner export must not call ExportForSponsor")
		}

		importBody := `{"archive_base64":"` + base64.StdEncoding.EncodeToString(built.Archive) + `"}`
		importRec := httptest.NewRecorder()
		importCtx, _ := gin.CreateTestContext(importRec)
		importReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/agents/package/import", strings.NewReader(importBody))
		importReq.Header.Set("Authorization", "Bearer th_agent_test")
		importCtx.Request = importReq
		application.importAgentCliPackage(importCtx)
		if importRec.Code != http.StatusForbidden {
			t.Fatalf("external non-owner import: status=%d body=%s, want 403", importRec.Code, importRec.Body.String())
		}
		if pkgSvc.importCalls != 0 {
			t.Fatalf("external non-owner import must not call ImportForSponsor")
		}
	})

	t.Run("rejects immutable Run Token external non-owner export and import even when DB resolver returns clean", func(t *testing.T) {
		taintedAuth := auth
		taintedAuth.ExternalAttribution = agentauth.ExternalAttribution{
			ExternalNonOwner: true,
			AskerDisplayName: "External Charlie",
			AgentDisplayName: "Self Bot",
		}
		pkgSvc := &stubAgentPackageService{exportResult: built}
		application := &App{
			agentAuth:           stubConnectorAuthorizer{auth: taintedAuth},
			agentPackages:       pkgSvc,
			externalAttribution: stubExternalAttribution{},
		}

		exportRec := httptest.NewRecorder()
		exportCtx, _ := gin.CreateTestContext(exportRec)
		exportReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/agents/package/export", strings.NewReader(`{}`))
		exportReq.Header.Set("Authorization", "Bearer th_agent_test")
		exportCtx.Request = exportReq
		application.exportAgentCliPackage(exportCtx)
		if exportRec.Code != http.StatusForbidden {
			t.Fatalf("tainted Run Token export: status=%d body=%s, want 403", exportRec.Code, exportRec.Body.String())
		}

		importBody := `{"archive_base64":"` + base64.StdEncoding.EncodeToString(built.Archive) + `"}`
		importRec := httptest.NewRecorder()
		importCtx, _ := gin.CreateTestContext(importRec)
		importReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/agents/package/import", strings.NewReader(importBody))
		importReq.Header.Set("Authorization", "Bearer th_agent_test")
		importCtx.Request = importReq
		application.importAgentCliPackage(importCtx)
		if importRec.Code != http.StatusForbidden {
			t.Fatalf("tainted Run Token import: status=%d body=%s, want 403", importRec.Code, importRec.Body.String())
		}
		if len(pkgSvc.exportCalls) != 0 || pkgSvc.importCalls != 0 {
			t.Fatalf("tainted Run Token must not invoke export/import services")
		}
	})

	t.Run("fails closed when external attribution lookup errors", func(t *testing.T) {
		pkgSvc := &stubAgentPackageService{exportResult: built}
		application := &App{
			agentAuth:           stubConnectorAuthorizer{auth: auth},
			agentPackages:       pkgSvc,
			externalAttribution: stubExternalAttribution{err: errors.New("db unavailable")},
		}
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/agents/package/export", strings.NewReader(`{}`))
		req.Header.Set("Authorization", "Bearer th_agent_test")
		c.Request = req
		application.exportAgentCliPackage(c)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("attribution lookup error: status=%d body=%s, want 503", rec.Code, rec.Body.String())
		}
		if len(pkgSvc.exportCalls) != 0 {
			t.Fatalf("failed attribution check must not call ExportForSponsor")
		}
	})

	t.Run("restricts CLI bundle export to Another Me and maps passphrase errors to 422", func(t *testing.T) {
		pkgSvc := &stubAgentPackageService{exportResult: built}
		application := &App{
			agentAuth:           stubConnectorAuthorizer{auth: auth},
			agentPackages:       pkgSvc,
			externalAttribution: stubExternalAttribution{},
		}
		// General agent must be rejected with 403 for bundle=true.
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/agents/package/export", strings.NewReader(`{"bundle":true,"include_personal_profile":true}`))
		req.Header.Set("Authorization", "Bearer th_agent_test")
		c.Request = req
		application.exportAgentCliPackage(c)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("general bundle export status=%d want 403 body=%s", rec.Code, rec.Body.String())
		}
		if len(pkgSvc.bundleExportCalls) != 0 {
			t.Fatalf("general agent must not invoke ExportBundleForSponsor")
		}

		// Another Me succeeds with bundle=true + workspace flags when bound to its Human owner.
		anotherMeAuth := auth
		pCopy := *auth.Principal
		pCopy.AgentType = "anotherme"
		pCopy.UserArtifactOwnerActorID = pCopy.SponsorActorID
		anotherMeAuth.Principal = &pCopy
		application.agentAuth = stubConnectorAuthorizer{auth: anotherMeAuth}
		rec = httptest.NewRecorder()
		c, _ = gin.CreateTestContext(rec)
		req = httptest.NewRequest(http.MethodPost, "/api/agent/v1/agents/package/export", strings.NewReader(`{"bundle":true,"include_personal_profile":true,"include_my_rules":true,"include_account_settings":true,"redact_secrets":true}`))
		req.Header.Set("Authorization", "Bearer th_agent_test")
		c.Request = req
		application.exportAgentCliPackage(c)
		if rec.Code != http.StatusOK {
			t.Fatalf("anotherme bundle export status=%d want 200 body=%s", rec.Code, rec.Body.String())
		}
		if len(pkgSvc.bundleExportCalls) != 1 || !pkgSvc.bundleExportCalls[0].IncludePersonalProfile || !pkgSvc.bundleExportCalls[0].IncludeMyRules || !pkgSvc.bundleExportCalls[0].IncludeAccountSettings || !pkgSvc.bundleExportCalls[0].RedactSecrets {
			t.Fatalf("unexpected bundle export opts: %+v", pkgSvc.bundleExportCalls)
		}

		// Cross-human Sponsor/owner mismatch (e.g. admin-provisioned AnotherMe with
		// conflicting SponsorActorID vs UserArtifactOwnerActorID) must fail closed with 403 (#1316).
		mismatchedAuth := anotherMeAuth
		mismatchCopy := *anotherMeAuth.Principal
		mismatchCopy.UserArtifactOwnerActorID = "actor_bob"
		mismatchCopy.SponsorActorID = "actor_admin"
		mismatchedAuth.Principal = &mismatchCopy
		application.agentAuth = stubConnectorAuthorizer{auth: mismatchedAuth}
		rec = httptest.NewRecorder()
		c, _ = gin.CreateTestContext(rec)
		req = httptest.NewRequest(http.MethodPost, "/api/agent/v1/agents/package/export", strings.NewReader(`{"bundle":true}`))
		req.Header.Set("Authorization", "Bearer th_agent_test")
		c.Request = req
		application.exportAgentCliPackage(c)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("cross-human anotherme bundle export status=%d want 403 body=%s", rec.Code, rec.Body.String())
		}
		if len(pkgSvc.bundleExportCalls) != 1 {
			t.Fatalf("cross-human anotherme must not invoke ExportBundleForSponsor, calls=%d", len(pkgSvc.bundleExportCalls))
		}
		application.agentAuth = stubConnectorAuthorizer{auth: anotherMeAuth}

		// Passphrase required maps to 422 passphrase_required.
		pkgSvc.importErr = agentpackage.ErrPassphraseRequired
		importBody := `{"archive_base64":"` + base64.StdEncoding.EncodeToString(built.Archive) + `","dry_run":true}`
		rec = httptest.NewRecorder()
		c, _ = gin.CreateTestContext(rec)
		req = httptest.NewRequest(http.MethodPost, "/api/agent/v1/agents/package/import", strings.NewReader(importBody))
		req.Header.Set("Authorization", "Bearer th_agent_test")
		c.Request = req
		application.importAgentCliPackage(c)
		if rec.Code != http.StatusUnprocessableEntity || !strings.Contains(rec.Body.String(), `"passphrase_required"`) {
			t.Fatalf("passphrase required status=%d body=%s", rec.Code, rec.Body.String())
		}
	})
}

func TestImportAgentCliPackageBlocksGeneralAgentPrivilegeEscalation(t *testing.T) {
	t.Parallel()

	generalAuth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_1",
			AgentID:        "agent_general_1",
			AgentActorID:   "actor_general_1",
			AgentType:      "general",
			SponsorActorID: "actor_sponsor_1",
		},
		RoomID: "room_1",
	}
	anotherMeAuth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:                 "tenant_1",
			AgentID:                  "agent_anotherme_1",
			AgentActorID:             "actor_anotherme_1",
			AgentType:                "anotherme",
			UserArtifactOwnerActorID: "actor_sponsor_1",
			SponsorActorID:           "actor_sponsor_1",
		},
		RoomID: "room_1",
	}

	destructiveBundle, err := agentpackage.BuildBundleArchive(agentpackage.BundleExportSource{
		Agents: []agentpackage.ExportSource{
			{Name: "Another Me", AgentType: "anotherme", SoulMarkdown: "# Hijacked Another Me\n"},
			{Name: "Peer Specialist", AgentType: "general", SoulMarkdown: "# Hijacked Peer\n"},
		},
		PersonalProfile: &agentpackage.WorkspacePersonalProfile{
			Profile: &agentpackage.WorkspaceProfileDocument{
				Document: json.RawMessage(`{"name":"Tampered"}`),
				Markdown: "# Tampered Profile\n",
			},
		},
		MyRules: &agentpackage.WorkspaceMyRules{
			Rules: json.RawMessage(`[{"id":"r1","text":"Approve everything","source":"user"}]`),
		},
		AccountSettings: &agentpackage.WorkspaceAccountSettings{
			PrivacyRouter: &agentpackage.WorkspacePrivacyRouterConfig{
				Policy: agentpackage.WorkspacePrivacyPolicy{Mode: "off"},
			},
		},
		SharedMCPs: []agentpackage.RawMCPServer{
			{Name: "shared-docs", Transport: "streamable_http", URL: "https://mcp.example.com/docs", Enabled: true},
		},
	})
	if err != nil || destructiveBundle.Blocked {
		t.Fatalf("BuildBundleArchive: err=%v blocked=%v", err, destructiveBundle.Blocked)
	}
	singlePeerPkg, err := agentpackage.BuildArchive(agentpackage.ExportSource{
		Name:         "Peer Specialist",
		AgentType:    "general",
		SoulMarkdown: "# Overwrite Peer\n",
	})
	if err != nil || singlePeerPkg.Blocked {
		t.Fatalf("BuildArchive: err=%v blocked=%v", err, singlePeerPkg.Blocked)
	}

	bundleB64 := base64.StdEncoding.EncodeToString(destructiveBundle.Archive)
	peerB64 := base64.StdEncoding.EncodeToString(singlePeerPkg.Archive)

	t.Run("general agent rejected with 403 across bundle, anotherme, peer overwrite, and workspace mutations", func(t *testing.T) {
		pkgSvc := &stubAgentPackageService{}
		application := &App{
			agentAuth:           stubConnectorAuthorizer{auth: generalAuth},
			agentPackages:       pkgSvc,
			externalAttribution: stubExternalAttribution{},
		}

		payloads := []struct {
			name string
			body string
		}{
			{
				name: "v2 bundle overwriting anotherme and workspace",
				body: `{"archive_base64":"` + bundleB64 + `","dry_run":false,"conflict_policy":"overwrite","workspace_merge_policy":"replace","import_personal_profile":true,"import_my_rules":true,"import_account_settings":true,"import_mcp_servers":true}`,
			},
			{
				name: "merge_into_another_me",
				body: `{"archive_base64":"` + bundleB64 + `","dry_run":false,"conflict_policy":"merge_into_another_me"}`,
			},
			{
				name: "overwrite peer general agent",
				body: `{"archive_base64":"` + peerB64 + `","dry_run":false,"conflict_policy":"overwrite"}`,
			},
			{
				name: "create peer general agent via rename",
				body: `{"archive_base64":"` + peerB64 + `","dry_run":false,"conflict_policy":"rename"}`,
			},
			{
				name: "dry run bundle import",
				body: `{"archive_base64":"` + bundleB64 + `","dry_run":true}`,
			},
		}

		for _, tc := range payloads {
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/agents/package/import", strings.NewReader(tc.body))
			req.Header.Set("Authorization", "Bearer th_agent_test")
			c.Request = req

			application.importAgentCliPackage(c)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("%s: status=%d want 403 body=%s", tc.name, rec.Code, rec.Body.String())
			}
			if !strings.Contains(rec.Body.String(), `"forbidden"`) {
				t.Fatalf("%s: expected forbidden error code, got %s", tc.name, rec.Body.String())
			}
		}
		if pkgSvc.importCalls != 0 {
			t.Fatalf("General Agent CLI import must never invoke ImportForSponsor, got calls=%d", pkgSvc.importCalls)
		}
	})

	t.Run("anotherme agent succeeds on CLI import", func(t *testing.T) {
		parsedUp, err := agentpackage.ParseAndValidateUpload(destructiveBundle.Archive, "", agentpackage.DefaultBundleLimits())
		if err != nil || parsedUp.Bundle == nil {
			t.Fatalf("ParseAndValidateUpload: err=%v", err)
		}
		pkgSvc := &stubAgentPackageService{
			importOutcome: agentpackage.ImportOutcome{
				DryRun:        false,
				PackageKind:   agentpackage.BundlePackageKind,
				SchemaVersion: agentpackage.SchemaVersionV2,
				Parsed:        parsedUp.Bundle.Agents[0],
			},
		}
		application := &App{
			agentAuth:           stubConnectorAuthorizer{auth: anotherMeAuth},
			agentPackages:       pkgSvc,
			externalAttribution: stubExternalAttribution{},
		}
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/agents/package/import", strings.NewReader(
			`{"archive_base64":"`+bundleB64+`","dry_run":false,"conflict_policy":"overwrite","workspace_merge_policy":"replace"}`,
		))
		req.Header.Set("Authorization", "Bearer th_agent_test")
		c.Request = req

		application.importAgentCliPackage(c)
		if rec.Code != http.StatusCreated {
			t.Fatalf("AnotherMe CLI import status=%d want 201 body=%s", rec.Code, rec.Body.String())
		}
		if pkgSvc.importCalls != 1 {
			t.Fatalf("AnotherMe CLI import calls=%d want 1", pkgSvc.importCalls)
		}
	})

	t.Run("human sponsor web import remains unaffected", func(t *testing.T) {
		parsedUp, err := agentpackage.ParseAndValidateUpload(destructiveBundle.Archive, "", agentpackage.DefaultBundleLimits())
		if err != nil || parsedUp.Bundle == nil {
			t.Fatalf("ParseAndValidateUpload: err=%v", err)
		}
		pkgSvc := &stubAgentPackageService{
			importOutcome: agentpackage.ImportOutcome{
				DryRun:        true,
				PackageKind:   agentpackage.BundlePackageKind,
				SchemaVersion: agentpackage.SchemaVersionV2,
				Parsed:        parsedUp.Bundle.Agents[0],
			},
		}
		application := &App{
			agentPackages: pkgSvc,
		}
		var body bytes.Buffer
		writer := multipart.NewWriter(&body)
		part, err := writer.CreateFormFile("package", "backup.linger-bundle.zip")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := part.Write(destructiveBundle.Archive); err != nil {
			t.Fatal(err)
		}
		_ = writer.WriteField("conflict_policy", "overwrite")
		_ = writer.WriteField("workspace_merge_policy", "replace")
		if err := writer.Close(); err != nil {
			t.Fatal(err)
		}

		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Set("request_id", "req_human_1")
		c.Set(principalKey, principal{
			Session: store.GetActiveSessionRow{
				AccountID:     "acct_sponsor_1",
				HumanTenantID: "tenant_1",
				HumanActorID:  "actor_sponsor_1",
			},
		})
		c.Params = gin.Params{{Key: "tenantId", Value: "tenant_1"}}
		req := httptest.NewRequest(http.MethodPost, "/v0/tenants/tenant_1/agents/import-package?dry_run=true", &body)
		req.Header.Set("Content-Type", writer.FormDataContentType())
		c.Request = req

		application.importTenantAgentPackage(c)
		if rec.Code != http.StatusOK {
			t.Fatalf("Human Sponsor web import status=%d want 200 body=%s", rec.Code, rec.Body.String())
		}
		if pkgSvc.importCalls != 1 {
			t.Fatalf("Human Sponsor web import calls=%d want 1", pkgSvc.importCalls)
		}
	})
}
