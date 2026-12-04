package app

import (
	"bytes"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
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
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	req := httptest.NewRequest(http.MethodPost, "/v0/tenants/t1/agents/import-package?dry_run=true", &body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	c.Request = req

	archiveBytes, opts, err := parsePublicAgentPackageMultipart(c, agentpackage.DefaultLimits(), true)
	if err != nil {
		t.Fatalf("parsePublicAgentPackageMultipart failed: %v", err)
	}
	if !bytes.Equal(archiveBytes, res.Archive) {
		t.Fatalf("archive bytes mismatch")
	}
	if !opts.DryRun || opts.NameOverride != "Imported Audit Bot" || opts.RuntimeType != "claude" || opts.Model != "claude-sonnet-4-5" || opts.ImportMemory || !opts.ImportMCPServers {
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
