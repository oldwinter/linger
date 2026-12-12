package api_test

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func buildTestAgentPackageZip(t *testing.T, files map[string]string, symlinkName string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, content := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatalf("zip create %q: %v", name, err)
		}
		if _, err := w.Write([]byte(content)); err != nil {
			t.Fatalf("zip write %q: %v", name, err)
		}
	}
	if symlinkName != "" {
		hdr := &zip.FileHeader{Name: symlinkName}
		hdr.SetMode(fs.ModeSymlink | 0o777)
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			t.Fatalf("zip symlink: %v", err)
		}
		_, _ = w.Write([]byte("/etc/passwd"))
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("zip close: %v", err)
	}
	return buf.Bytes()
}

func validManifestV11JSON() string {
	return `{
		"schema_version": "1.1",
		"package_kind": "linger-agent",
		"agent": {
			"name": "Morning Triage Fox",
			"tagline": "Turns noisy PR threads into three crisp actions.",
			"description": "Concise release helper",
			"avatar_key": "figure:fox:356B70",
			"demo_prompts": [
				"Summarize overnight CI failures",
				"Draft a one-line release note",
				"Flag risky diffs first",
				"Fourth prompt gets capped"
			]
		},
		"includes": {
			"memory": true,
			"memory_files": ["MEMORY.md"],
			"skills": ["release-notes"],
			"schedules_count": 2,
			"mcp_servers_count": 1
		}
	}`
}

func newTestClient(t *testing.T) (*testutil.FakeServer, *api.Client) {
	t.Helper()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          srv.ValidToken,
		TLSFingerprint: srv.Fingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	return srv, cl
}

func TestPinnedWidgetsCRUDAndLimits(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	srv, cl := newTestClient(t)
	srv.SeedPinnedWidgetFixtures()
	ctx := context.Background()

	list, err := cl.ListPinnedWidgets(ctx, srv.TenantID)
	if err != nil {
		t.Fatalf("ListPinnedWidgets: %v", err)
	}
	if len(list.Items) != 3 || list.DesktopPinnedCount != 2 || list.MaxWidgets != 20 || list.MaxDesktopPinned != 3 {
		t.Fatalf("unexpected list: items=%d desktop=%d max=%d maxDesk=%d",
			len(list.Items), list.DesktopPinnedCount, list.MaxWidgets, list.MaxDesktopPinned)
	}

	// Client-side 128 KiB HTML limit rejects oversized payloads before network call.
	oversized := strings.Repeat("a", api.MaxPinnedWidgetHTMLBytes+1)
	if _, err := cl.CreatePinnedWidget(ctx, srv.TenantID, api.CreatePinnedWidgetRequest{
		SourceRoomID:    "room_eng",
		SourceMessageID: "msg_big",
		Title:           "Too Large",
		HTMLFragment:    oversized,
	}); !errors.Is(err, api.ErrPinnedWidgetHTMLTooLarge) {
		t.Fatalf("expected ErrPinnedWidgetHTMLTooLarge, got %v", err)
	}

	// Create 4th widget with desktop_pinned=true (hits 3/3 desktop limit cleanly).
	deskTrue := true
	preset := api.PinnedWidgetSizeMedium
	created, err := cl.CreatePinnedWidget(ctx, srv.TenantID, api.CreatePinnedWidgetRequest{
		SourceRoomID:    "room_eng",
		SourceMessageID: "msg_new_1",
		Title:           "Deploy Watch",
		HTMLFragment:    "<div>All green</div>",
		SummaryJSON: &api.PinnedWidgetSummary{
			Headline: "Canary steady at 0.01% errors",
			Metrics: []api.PinnedWidgetSummaryMetric{
				{Label: "Error Rate", Value: "0.01%", Tone: api.PinnedWidgetMetricPositive},
			},
		},
		SizePreset:    &preset,
		DesktopPinned: &deskTrue,
	})
	if err != nil {
		t.Fatalf("CreatePinnedWidget: %v", err)
	}
	if created.ID == "" || !created.DesktopPinned {
		t.Fatalf("unexpected created widget: %+v", created)
	}

	// Promoting another widget to desktop now triggers 409 DESKTOP_PIN_LIMIT_REACHED.
	_, err = cl.UpdatePinnedWidget(ctx, srv.TenantID, "pw_queue", api.UpdatePinnedWidgetRequest{
		DesktopPinned: &deskTrue,
	})
	var apiErr *api.APIError
	if !errors.As(err, &apiErr) || apiErr.StatusCode != 409 || apiErr.Code != "DESKTOP_PIN_LIMIT_REACHED" {
		t.Fatalf("expected 409 DESKTOP_PIN_LIMIT_REACHED, got %v", err)
	}
	if got := api.PresentError(err); !strings.Contains(got, "max 3") {
		t.Fatalf("PresentError(DESKTOP_PIN_LIMIT_REACHED) = %q", got)
	}

	// Update title & unpin desktop.
	deskFalse := false
	newTitle := "Deploy Watch v2"
	wide := api.PinnedWidgetSizeWide
	updated, err := cl.UpdatePinnedWidget(ctx, srv.TenantID, created.ID, api.UpdatePinnedWidgetRequest{
		Title:         &newTitle,
		SizePreset:    &wide,
		DesktopPinned: &deskFalse,
	})
	if err != nil {
		t.Fatalf("UpdatePinnedWidget: %v", err)
	}
	if updated.Title != newTitle || updated.SizePreset != api.PinnedWidgetSizeWide || updated.DesktopPinned {
		t.Fatalf("unexpected updated widget: %+v", updated)
	}

	// Delete widget.
	if err := cl.DeletePinnedWidget(ctx, srv.TenantID, created.ID, ""); err != nil {
		t.Fatalf("DeletePinnedWidget: %v", err)
	}
	after, err := cl.ListPinnedWidgets(ctx, srv.TenantID)
	if err != nil {
		t.Fatalf("ListPinnedWidgets after delete: %v", err)
	}
	if len(after.Items) != 3 {
		t.Fatalf("expected 3 widgets after delete, got %d", len(after.Items))
	}

	// Server-side 422 SENSITIVE_SUMMARY_BLOCKED presentation.
	srv.Phase206State().BlockSummaryWord = "TOPSECRET"
	_, err = cl.CreatePinnedWidget(ctx, srv.TenantID, api.CreatePinnedWidgetRequest{
		SourceRoomID:    "room_eng",
		SourceMessageID: "msg_secret",
		Title:           "Secret",
		HTMLFragment:    "<div>ok</div>",
		SummaryJSON:     &api.PinnedWidgetSummary{Headline: "Contains TOPSECRET value"},
	})
	if !errors.As(err, &apiErr) || apiErr.StatusCode != 422 || apiErr.Code != "SENSITIVE_SUMMARY_BLOCKED" {
		t.Fatalf("expected 422 SENSITIVE_SUMMARY_BLOCKED, got %v", err)
	}
	if got := api.PresentError(err); got == "" || strings.Contains(got, "TOPSECRET") {
		t.Fatalf("PresentError(SENSITIVE_SUMMARY_BLOCKED) leaked or empty: %q", got)
	}
}

func TestScrubPinnedWidgetTextAndHTMLSummary(t *testing.T) {
	rawHTML := `<style>.x{color:red}</style><script>alert("sk-live-secret123456789012345678")</script><div>Deploy key sk-proj-abcdef1234567890123456 Bearer eyJhbGciOiJIUzI1NiJ9.aaa.bbb at /Users/alice/.ssh/id_rsa password=supersecret</div>`
	sum := api.BuildSafePinnedWidgetSummary("Release Card", rawHTML)
	for _, leaked := range []string{"alert(", "sk-proj-", "sk-live-", "eyJhbGci", "/Users/alice", "supersecret", "color:red"} {
		if strings.Contains(sum.Headline, leaked) {
			t.Fatalf("summary headline leaked %q: %q", leaked, sum.Headline)
		}
	}
	pem := "-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----"
	if scrubbed := api.ScrubPinnedWidgetText(pem); strings.Contains(scrubbed, "MIIBVQ") {
		t.Fatalf("PEM key leaked: %q", scrubbed)
	}
}

func TestInspectAgentPackageZipValidation(t *testing.T) {
	// Valid v1.1 manifest caps demo_prompts at 3.
	validZip := buildTestAgentPackageZip(t, map[string]string{
		"manifest.json": validManifestV11JSON(),
		"prompt.md":     "Be helpful and brief.",
	}, "")
	m, err := api.InspectAgentPackageZip(validZip)
	if err != nil {
		t.Fatalf("InspectAgentPackageZip(valid v1.1): %v", err)
	}
	if m.SchemaVersion != "1.1" || m.Name != "Morning Triage Fox" || m.AvatarKey != "figure:fox:356B70" {
		t.Fatalf("unexpected manifest: %+v", m)
	}
	if len(m.DemoPrompts) != 3 {
		t.Fatalf("expected 3 capped demo_prompts, got %d (%v)", len(m.DemoPrompts), m.DemoPrompts)
	}

	// Valid v1.0 manifest accepted.
	v10Zip := buildTestAgentPackageZip(t, map[string]string{
		"manifest.json": `{"schema_version":"1.0","package_kind":"linger-agent","agent":{"name":"Classic Owl"}}`,
	}, "")
	if m10, err := api.InspectAgentPackageZip(v10Zip); err != nil || m10.SchemaVersion != "1.0" {
		t.Fatalf("expected v1.0 valid, got (%+v, %v)", m10, err)
	}

	// Empty.
	if _, err := api.InspectAgentPackageZip(nil); !errors.Is(err, api.ErrAgentPackageEmpty) {
		t.Fatalf("empty: got %v", err)
	}
	// Oversized (>16 MiB).
	big := make([]byte, api.MaxAgentPackageArchiveBytes+1)
	copy(big, []byte{'P', 'K', 3, 4})
	if _, err := api.InspectAgentPackageZip(big); !errors.Is(err, api.ErrAgentPackageTooLarge) {
		t.Fatalf("oversized: got %v", err)
	}
	// Non-ZIP magic bytes.
	if _, err := api.InspectAgentPackageZip([]byte("not a zip file")); !errors.Is(err, api.ErrAgentPackageNotZip) {
		t.Fatalf("not zip: got %v", err)
	}
	// Path traversal (../).
	travZip := buildTestAgentPackageZip(t, map[string]string{
		"manifest.json": validManifestV11JSON(),
		"../evil.txt":   "boom",
	}, "")
	if _, err := api.InspectAgentPackageZip(travZip); !errors.Is(err, api.ErrAgentPackageUnsafeArchive) {
		t.Fatalf("traversal: got %v", err)
	}
	// Absolute path.
	absZip := buildTestAgentPackageZip(t, map[string]string{
		"manifest.json": validManifestV11JSON(),
		"/etc/hosts":    "127.0.0.1",
	}, "")
	if _, err := api.InspectAgentPackageZip(absZip); !errors.Is(err, api.ErrAgentPackageUnsafeArchive) {
		t.Fatalf("absolute path: got %v", err)
	}
	// Backslash path.
	bsZip := buildTestAgentPackageZip(t, map[string]string{
		"manifest.json":   validManifestV11JSON(),
		`sub\windows.txt`: "x",
	}, "")
	if _, err := api.InspectAgentPackageZip(bsZip); !errors.Is(err, api.ErrAgentPackageUnsafeArchive) {
		t.Fatalf("backslash: got %v", err)
	}
	// Symlink entry.
	symZip := buildTestAgentPackageZip(t, map[string]string{
		"manifest.json": validManifestV11JSON(),
	}, "link.md")
	if _, err := api.InspectAgentPackageZip(symZip); !errors.Is(err, api.ErrAgentPackageUnsafeArchive) {
		t.Fatalf("symlink: got %v", err)
	}
	// Too many entries (>128).
	many := map[string]string{"manifest.json": validManifestV11JSON()}
	for i := 0; i < api.MaxAgentPackageZipEntries; i++ {
		many[strings.Repeat("f", 1)+string(rune('a'+(i%26)))+"/"+jsonNumber(i)+".txt"] = "ok"
	}
	manyZip := buildTestAgentPackageZip(t, many, "")
	if _, err := api.InspectAgentPackageZip(manyZip); !errors.Is(err, api.ErrAgentPackageUnsafeArchive) {
		t.Fatalf("too many entries: got %v", err)
	}
	// Unsupported schema_version "2.0".
	v20Zip := buildTestAgentPackageZip(t, map[string]string{
		"manifest.json": `{"schema_version":"2.0","package_kind":"linger-agent","agent":{"name":"Future"}}`,
	}, "")
	if _, err := api.InspectAgentPackageZip(v20Zip); !errors.Is(err, api.ErrAgentPackageInvalidManifest) {
		t.Fatalf("unsupported schema: got %v", err)
	}
	// Wrong package_kind.
	wrongKindZip := buildTestAgentPackageZip(t, map[string]string{
		"manifest.json": `{"schema_version":"1.1","package_kind":"skill-pack","agent":{"name":"Wrong"}}`,
	}, "")
	if _, err := api.InspectAgentPackageZip(wrongKindZip); !errors.Is(err, api.ErrAgentPackageInvalidManifest) {
		t.Fatalf("wrong kind: got %v", err)
	}
	// Oversized manifest.json (>64 KiB) rejected before decompression.
	hugeManifest := `{"schema_version":"1.1","package_kind":"linger-agent","agent":{"name":"Huge","description":"` + strings.Repeat("x", api.MaxAgentPackageManifestBytes+100) + `"}}`
	hugeZip := buildTestAgentPackageZip(t, map[string]string{"manifest.json": hugeManifest}, "")
	if _, err := api.InspectAgentPackageZip(hugeZip); !errors.Is(err, api.ErrAgentPackageUnsafeArchive) {
		t.Fatalf("huge manifest: got %v", err)
	}
}

func jsonNumber(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}

func TestPreviewChatAgentPackageEndToEndAndErrors(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	srv, cl := newTestClient(t)
	ctx := context.Background()
	raw := buildTestAgentPackageZip(t, map[string]string{
		"manifest.json": validManifestV11JSON(),
	}, "")
	b64 := base64.StdEncoding.EncodeToString(raw)

	// Turn 1 success.
	resp, err := cl.PreviewChatAgentPackage(ctx, srv.TenantID, api.AgentPackagePreviewChatRequest{
		ArchiveBase64: b64,
		Messages:      []api.AgentPackagePreviewMessage{{Role: "user", Content: "Hello fox"}},
	})
	if err != nil {
		t.Fatalf("turn 1: %v", err)
	}
	if resp.TurnIndex != 1 || resp.MaxTurns != 3 || resp.RemainingTurns != 2 || resp.Reply == "" {
		t.Fatalf("unexpected turn 1 response: %+v", resp)
	}
	if len(resp.SandboxGuarantees) != 3 {
		t.Fatalf("expected 3 sandbox guarantees, got %v", resp.SandboxGuarantees)
	}

	// Client rejects 4th user turn (>5 messages / >3 user turns).
	tooManyMsgs := []api.AgentPackagePreviewMessage{
		{Role: "user", Content: "1"},
		{Role: "assistant", Content: "a1"},
		{Role: "user", Content: "2"},
		{Role: "assistant", Content: "a2"},
		{Role: "user", Content: "3"},
		{Role: "assistant", Content: "a3"},
		{Role: "user", Content: "4"},
	}
	if err := api.ValidateAgentPackagePreviewMessages(tooManyMsgs); !errors.Is(err, api.ErrAgentPackageTurnLimit) {
		t.Fatalf("expected ErrAgentPackageTurnLimit, got %v", err)
	}

	// HTTP 422 Secret Scanner Blocked response parses top-level findings without leaking details.
	st := srv.Phase206State()
	st.PreviewBlocked = &api.AgentPackageBlockedResponse{
		Blocked: true,
		Code:    "SECRET_SCAN_BLOCKED",
		Message: "Detected credential-like token",
		Findings: []api.AgentPackageSecretFinding{
			{File: "prompt.md", Line: 12, Column: 8, Rule: "openai_api_key", Severity: "critical", MaskedLocation: "sk-****9f2a"},
		},
	}
	_, err = cl.PreviewChatAgentPackage(ctx, srv.TenantID, api.AgentPackagePreviewChatRequest{
		ArchiveBase64: b64,
		Messages:      []api.AgentPackagePreviewMessage{{Role: "user", Content: "Hi"}},
	})
	var blkErr *api.AgentPackageBlockedError
	if !errors.As(err, &blkErr) || !blkErr.Response.Blocked || len(blkErr.Response.Findings) != 1 {
		t.Fatalf("expected AgentPackageBlockedError with 1 finding, got %v", err)
	}
	if detail := api.PresentErrorDetail(err); detail != "" {
		t.Fatalf("expected empty PresentErrorDetail for blocked error, got %q", detail)
	}
	st.PreviewBlocked = nil

	// HTTP 429 rate limit parses Retry-After header.
	st.PreviewRateLimit = 45
	_, err = cl.PreviewChatAgentPackage(ctx, srv.TenantID, api.AgentPackagePreviewChatRequest{
		ArchiveBase64: b64,
		Messages:      []api.AgentPackagePreviewMessage{{Role: "user", Content: "Hi"}},
	})
	var rlErr *api.AgentPackageRateLimitError
	if !errors.As(err, &rlErr) || rlErr.RetryAfterSeconds != 45 {
		t.Fatalf("expected AgentPackageRateLimitError(45), got %v", err)
	}
	st.PreviewRateLimit = 0

	// HTTP 503 PREVIEW_MODEL_UNAVAILABLE.
	st.PreviewUnavail = true
	_, err = cl.PreviewChatAgentPackage(ctx, srv.TenantID, api.AgentPackagePreviewChatRequest{
		ArchiveBase64: b64,
		Messages:      []api.AgentPackagePreviewMessage{{Role: "user", Content: "Hi"}},
	})
	var apiErr *api.APIError
	if !errors.As(err, &apiErr) || apiErr.StatusCode != 503 || apiErr.Code != "PREVIEW_MODEL_UNAVAILABLE" {
		t.Fatalf("expected 503 PREVIEW_MODEL_UNAVAILABLE, got %v", err)
	}
	st.PreviewUnavail = false

	// ZeroBytes wipes byte slice in-place.
	buf := []byte("sensitive-archive-payload")
	api.ZeroBytes(buf)
	for i, b := range buf {
		if b != 0 {
			t.Fatalf("ZeroBytes left non-zero byte at %d: %d", i, b)
		}
	}

	// Verify PreviewChatAgentPackage uses c.sseHTTP (Timeout: 0) and honors caller
	// context deadline instead of being silently truncated by short c.http.Timeout.
	shortCl, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          srv.ValidToken,
		TLSFingerprint: srv.Fingerprint,
		Timeout:        40 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewClient(short timeout): %v", err)
	}
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if strings.HasSuffix(r.URL.Path, "/agents/package-preview-chat") {
			time.Sleep(90 * time.Millisecond)
		}
		return false
	})
	defer srv.SetBeforeServe(nil)
	longCtx, cancelLong := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancelLong()
	if _, err := shortCl.PreviewChatAgentPackage(longCtx, srv.TenantID, api.AgentPackagePreviewChatRequest{
		ArchiveBase64: b64,
		Messages:      []api.AgentPackagePreviewMessage{{Role: "user", Content: "Slow model turn"}},
	}); err != nil {
		t.Fatalf("PreviewChatAgentPackage should outlive short c.http.Timeout when ctx permits: %v", err)
	}
}

func TestPinnedBriefingConfirmationAndRevision(t *testing.T) {
	t.Parallel()
	const version = "2026-12-12T08:01:00.123456Z"
	const path = "/v0/tenants/ten/pinned-widgets/card"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete {
			if r.URL.Path != path || r.URL.Query().Get("expected_updated_at") != version {
				t.Error("lost delete revision")
			}
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.Method != http.MethodPost || r.URL.Path != path+"/briefing" {
			t.Error("wrong endpoint")
		}
		var req api.RenderBriefingRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.ExpectedUpdatedAt != version || req.AudioIndex == nil || *req.AudioIndex != 0 || req.Preview != nil || req.OutlineID != "hash" {
			t.Errorf("invalid confirmation: %+v", req)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"outline":["Done"],"outline_id":"hash","audio_base64":"YWJj"}`))
	}))
	t.Cleanup(srv.Close)
	cl, err := api.NewClient(api.ClientConfig{BaseURL: srv.URL, Mode: api.AuthModeCompanion, AllowPlainHTTP: true})
	if err != nil {
		t.Fatal(err)
	}
	index := 0
	out, err := cl.RenderPinnedBriefing(context.Background(), "ten", "card", api.RenderBriefingRequest{ExpectedUpdatedAt: version, OutlineID: "hash", AudioIndex: &index})
	if err != nil || out.AudioBase64 != "YWJj" || out.OutlineID != "hash" {
		t.Fatal(out, err)
	}
	if err := cl.DeletePinnedWidget(context.Background(), "ten", "card", version); err != nil {
		t.Fatal(err)
	}
}

func TestPinnedBriefingAudioHonorsCallerDeadlineWithoutShortHTTPTimeout(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"outline":["Done"],"outline_id":"hash","audio_base64":"YWJj"}`))
	}))
	t.Cleanup(srv.Close)
	cl, err := api.NewClient(api.ClientConfig{BaseURL: srv.URL, Mode: api.AuthModeCompanion, AllowPlainHTTP: true, Timeout: time.Nanosecond})
	if err != nil {
		t.Fatal(err)
	}
	index := 0
	req := api.RenderBriefingRequest{ExpectedUpdatedAt: "2026-12-12T08:01:00Z", OutlineID: "hash", AudioIndex: &index}
	if out, err := cl.RenderPinnedBriefing(context.Background(), "ten", "card", req); err != nil || out.AudioBase64 == "" {
		t.Fatal(out, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := cl.RenderPinnedBriefing(ctx, "ten", "card", req); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled speech: %v", err)
	}
	req.AudioIndex = nil
	if _, err := cl.RenderPinnedBriefing(context.Background(), "ten", "card", req); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("preview timeout: %v", err)
	}
}
