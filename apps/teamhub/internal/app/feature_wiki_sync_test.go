package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentconnectedapps"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type stubWikiSyncStore struct {
	wiki            document.PersonalWiki
	wikiErr         error
	revision        document.WikiDocumentRevision
	revisionErr     error
	bodies          map[string]string
	accountID       string
	accountErr      error
	publishApproved map[string]bool
}

func (s *stubWikiSyncStore) ListPublishApprovedPageKeys(_ context.Context, _, _ string) (map[string]bool, error) {
	if s.publishApproved == nil {
		return map[string]bool{}, nil
	}
	out := make(map[string]bool, len(s.publishApproved))
	for k, v := range s.publishApproved {
		out[k] = v
	}
	return out, nil
}

func (s *stubWikiSyncStore) GetPersonalWiki(_ context.Context, _, _ string) (document.PersonalWiki, error) {
	return s.wiki, s.wikiErr
}

func (s *stubWikiSyncStore) GetCurrentWikiDocumentRevision(_ context.Context, _ string) (document.WikiDocumentRevision, error) {
	return s.revision, s.revisionErr
}

func (s *stubWikiSyncStore) OpenWikiDocumentVersion(_ context.Context, _, _, documentID, versionID string) (io.ReadCloser, error) {
	key := documentID + ":" + versionID
	body, ok := s.bodies[key]
	if !ok {
		return nil, document.ErrNotFound
	}
	return io.NopCloser(strings.NewReader(body)), nil
}

func (s *stubWikiSyncStore) SponsorAccountForActor(_ context.Context, _, _ string) (string, error) {
	if s.accountErr != nil {
		return "", s.accountErr
	}
	if s.accountID == "" {
		return "acct_sponsor_1", nil
	}
	return s.accountID, nil
}

type recordingWikiCorrectionSink struct {
	recorded []WikiCorrectionInput
	err      error
}

func (s *recordingWikiCorrectionSink) RecordCorrection(_ context.Context, input WikiCorrectionInput) (string, error) {
	if s.err != nil {
		return "", s.err
	}
	s.recorded = append(s.recorded, input)
	return "document_correction_000000000001", nil
}

func shaHex(text string) string {
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:])
}

func wikiSyncTestAuth() agentauth.Authorization {
	return agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:                 "tenant_1",
			AgentID:                  "agent_1",
			AgentActorID:             "actor_agent_1",
			AgentType:                "anotherme",
			SponsorActorID:           "actor_owner_1",
			UserArtifactOwnerActorID: "actor_owner_1",
		},
		RoomID: "room_1",
	}
}

func TestPullAgentWikiCorrectionsAuthorizesBeforeDecodingBody(t *testing.T) {
	t.Parallel()

	application := &App{
		agentAuth: agentauth.New(nil),
	}
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/wiki/pages/pull-corrections", strings.NewReader("{invalid-json"))
	req.Header.Set("Authorization", "Bearer invalid-token")
	c.Request = req

	application.pullAgentWikiCorrections(c)
	if rec.Code == http.StatusBadRequest {
		t.Fatalf("pullAgentWikiCorrections decoded unauthenticated body before authorization: status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestAgentWikiSyncEnforcesOwnerAndExternalIsolation(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	body := "# Architecture\n\nClean content.\n"
	wikiStore := &stubWikiSyncStore{
		revision: document.WikiDocumentRevision{
			ID:          "rev_1",
			PublishedAt: now,
			Pages: []document.WikiDocumentPage{
				{
					PageKey:           "topics/architecture.md",
					DocumentID:        "document_111111111111",
					DocumentVersionID: "version_111111111111",
					SHA256:            shaHex(body),
					SizeBytes:         int64(len(body)),
				},
			},
		},
		bodies: map[string]string{
			"document_111111111111:version_111111111111": body,
		},
	}

	t.Run("rejects immutable external non-owner token", func(t *testing.T) {
		tainted := wikiSyncTestAuth()
		tainted.ExternalAttribution = agentauth.ExternalAttribution{ExternalNonOwner: true}
		app := &App{
			agentAuth:             stubConnectorAuthorizer{auth: tainted},
			externalAttribution:   stubExternalAttribution{},
			wikiSyncStoreOverride: wikiStore,
		}
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/wiki/pages/export", strings.NewReader(`{}`))
		req.Header.Set("Authorization", "Bearer th_agent_test")
		c.Request = req

		app.exportAgentWikiPages(c)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("status=%d body=%s, want 403", rec.Code, rec.Body.String())
		}
	})

	t.Run("fails closed when external attribution lookup errors", func(t *testing.T) {
		app := &App{
			agentAuth:             stubConnectorAuthorizer{auth: wikiSyncTestAuth()},
			externalAttribution:   stubExternalAttribution{err: errors.New("db offline")},
			wikiSyncStoreOverride: wikiStore,
		}
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/wiki/garden/export", strings.NewReader(`{}`))
		req.Header.Set("Authorization", "Bearer th_agent_test")
		c.Request = req

		app.exportAgentWikiGarden(c)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("status=%d body=%s, want 503", rec.Code, rec.Body.String())
		}
	})

	t.Run("rejects DB-resolved external non-owner", func(t *testing.T) {
		app := &App{
			agentAuth: stubConnectorAuthorizer{auth: wikiSyncTestAuth()},
			externalAttribution: stubExternalAttribution{
				attr: agentconnectedapps.ExternalAttribution{ExternalNonOwner: true},
			},
			wikiSyncStoreOverride: wikiStore,
		}
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/wiki/pages/export", strings.NewReader(`{}`))
		req.Header.Set("Authorization", "Bearer th_agent_test")
		c.Request = req

		app.exportAgentWikiPages(c)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("status=%d body=%s, want 403", rec.Code, rec.Body.String())
		}
	})

	t.Run("rejects agent without bound Human owner", func(t *testing.T) {
		unbound := wikiSyncTestAuth()
		unbound.UserArtifactOwnerActorID = ""
		app := &App{
			agentAuth:             stubConnectorAuthorizer{auth: unbound},
			externalAttribution:   stubExternalAttribution{},
			wikiSyncStoreOverride: wikiStore,
		}
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/wiki/pages/export", strings.NewReader(`{}`))
		req.Header.Set("Authorization", "Bearer th_agent_test")
		c.Request = req

		app.exportAgentWikiPages(c)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("status=%d body=%s, want 403", rec.Code, rec.Body.String())
		}
	})
}

func TestExportAgentWikiPagesFiltersAndRejectsTraversal(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	topicMD := "# Local AI\n\nNotes on local inference.\n"
	projMD := "# Alpha Project\n\nRoadmap.\n"
	app := &App{
		agentAuth:           stubConnectorAuthorizer{auth: wikiSyncTestAuth()},
		externalAttribution: stubExternalAttribution{},
		wikiSyncStoreOverride: &stubWikiSyncStore{
			revision: document.WikiDocumentRevision{
				ID:          "rev_42",
				PublishedAt: now,
				Pages: []document.WikiDocumentPage{
					{
						PageKey:           "topics/local-ai.md",
						DocumentID:        "document_aaaaaaaaaaaa",
						DocumentVersionID: "version_aaaaaaaaaaaa",
						SHA256:            shaHex(topicMD),
						SizeBytes:         int64(len(topicMD)),
					},
					{
						PageKey:           "projects/alpha.md",
						DocumentID:        "document_bbbbbbbbbbbb",
						DocumentVersionID: "version_bbbbbbbbbbbb",
						SHA256:            shaHex(projMD),
						SizeBytes:         int64(len(projMD)),
					},
				},
			},
			bodies: map[string]string{
				"document_aaaaaaaaaaaa:version_aaaaaaaaaaaa": topicMD,
				"document_bbbbbbbbbbbb:version_bbbbbbbbbbbb": projMD,
			},
		},
	}

	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/wiki/pages/export", strings.NewReader(`{"collection":"topics"}`))
	req.Header.Set("Authorization", "Bearer th_agent_test")
	c.Request = req
	app.exportAgentWikiPages(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s, want 200", rec.Code, rec.Body.String())
	}
	var resp api.WikiSyncExportResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if resp.WikiRevisionId != "rev_42" || len(resp.Pages) != 1 || resp.Pages[0].PageKey != "topics/local-ai.md" || resp.Pages[0].Title != "Local AI" {
		t.Fatalf("unexpected export response: %+v", resp)
	}

	badRec := httptest.NewRecorder()
	badCtx, _ := gin.CreateTestContext(badRec)
	badReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/wiki/pages/export", strings.NewReader(`{"page_keys":["../secret.md"]}`))
	badReq.Header.Set("Authorization", "Bearer th_agent_test")
	badCtx.Request = badReq
	app.exportAgentWikiPages(badCtx)
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("traversal status=%d body=%s, want 400", badRec.Code, badRec.Body.String())
	}
}

func TestPullAgentWikiCorrectionsConflictProtectionAndObsidianConversion(t *testing.T) {
	t.Parallel()

	origMD := "# Architecture\n\nOriginal fact.\n"
	origSHA := shaHex(origMD)
	updatedObsidian := "---\ntitle: \"Architecture\"\nlinger_page_key: \"topics/architecture.md\"\n---\n\n# Architecture\n\nUpdated fact referencing [[projects/alpha|Alpha]].\n"
	newNoteMD := "# Decision 001\n\nAdopt Vault sync.\n"

	sink := &recordingWikiCorrectionSink{}
	app := &App{
		agentAuth:           stubConnectorAuthorizer{auth: wikiSyncTestAuth()},
		externalAttribution: stubExternalAttribution{},
		wikiSyncStoreOverride: &stubWikiSyncStore{
			revision: document.WikiDocumentRevision{
				ID:          "rev_10",
				PublishedAt: time.Now().UTC(),
				Pages: []document.WikiDocumentPage{
					{
						PageKey:           "topics/architecture.md",
						DocumentID:        "document_111111111111",
						DocumentVersionID: "version_v2",
						SHA256:            origSHA,
						SizeBytes:         int64(len(origMD)),
					},
				},
			},
			bodies: map[string]string{
				"document_111111111111:version_v2": origMD,
			},
		},
		wikiCorrectionSinkOverride: sink,
	}

	payload := map[string]any{
		"edits": []map[string]any{
			{
				"page_key":        "topics/architecture.md",
				"base_version_id": "version_v2",
				"base_sha256":     origSHA,
				"local_sha256":    origSHA,
				"markdown":        origMD,
			},
			{
				"page_key":        "topics/architecture.md",
				"base_version_id": "version_v1_stale",
				"base_sha256":     shaHex("old"),
				"local_sha256":    shaHex("local"),
				"markdown":        "# Architecture\n\nStale edit.\n",
			},
			{
				"page_key":     "topics/architecture.md",
				"local_sha256": shaHex("no base"),
				"markdown":     "# Architecture\n\nMissing base edit.\n",
			},
			{
				"page_key":        "topics/retired.md",
				"base_version_id": "version_old",
				"local_sha256":    shaHex("retired edit"),
				"markdown":        "# Retired\n\nEdit.\n",
			},
			{
				"page_key":     "../escape.md",
				"local_sha256": shaHex("bad"),
				"markdown":     "# Bad\n",
			},
			{
				"page_key":        "topics/architecture.md",
				"base_version_id": "version_v2",
				"base_sha256":     origSHA,
				"local_sha256":    shaHex(updatedObsidian),
				"summary":         "Clarified Alpha reference",
				"markdown":        updatedObsidian,
			},
			{
				"page_key":     "topics/adr-001.md",
				"local_sha256": shaHex(newNoteMD),
				"markdown":     newNoteMD,
			},
		},
	}
	raw, _ := json.Marshal(payload)

	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/wiki/pages/pull-corrections", bytes.NewReader(raw))
	req.Header.Set("Authorization", "Bearer th_agent_test")
	c.Request = req
	app.pullAgentWikiCorrections(c)

	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s, want 200", rec.Code, rec.Body.String())
	}
	var resp api.WikiSyncPullResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	wantStatuses := []api.WikiSyncPullOutcomeStatus{
		api.WikiSyncPullOutcomeStatusUnchanged,
		api.WikiSyncPullOutcomeStatusConflict,
		api.WikiSyncPullOutcomeStatusConflict,
		api.WikiSyncPullOutcomeStatusConflict,
		api.WikiSyncPullOutcomeStatusRejected,
		api.WikiSyncPullOutcomeStatusApplied,
		api.WikiSyncPullOutcomeStatusApplied,
	}
	if len(resp.Results) != len(wantStatuses) {
		t.Fatalf("got %d results, want %d: %+v", len(resp.Results), len(wantStatuses), resp.Results)
	}
	for i, want := range wantStatuses {
		if resp.Results[i].Status != want {
			t.Errorf("result[%d] (%s): got status=%s (%s), want %s",
				i, resp.Results[i].PageKey, resp.Results[i].Status, resp.Results[i].Message, want)
		}
	}
	if len(sink.recorded) != 2 {
		t.Fatalf("expected 2 recorded corrections, got %d", len(sink.recorded))
	}
	if !strings.Contains(sink.recorded[0].CanonicalMarkdown, "[Alpha](../projects/alpha.md)") {
		t.Fatalf("expected Obsidian link to be converted to relative Markdown, got: %q", sink.recorded[0].CanonicalMarkdown)
	}
	if strings.Contains(sink.recorded[0].CanonicalMarkdown, "linger_page_key") {
		t.Fatalf("expected sync frontmatter to be stripped before recording: %q", sink.recorded[0].CanonicalMarkdown)
	}
}

func TestWikiGardenExportSanitizesAndHardBlocksSecrets(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 6, 15, 0, 0, 0, time.UTC)
	cleanMD := strings.Join([]string{
		"---",
		"publish: true",
		"---",
		"",
		"# Hybrid Search ADR",
		"",
		"Reviewed with [Alice](../contacts/alice.md) via [chat](teamhub://room/room_0123456789abcdef).",
		"Contact alice@private-corp.io or +1-415-555-0199.",
		"Internal ref room_0123456789abcdef and actor_fedcba9876543210.",
		"Keep example demo@example.com and link to [Architecture](./architecture.md).",
		"",
		"## Sources",
		"- Private thread room_0123456789abcdef",
		"- Public RFC https://example.org/rfc",
	}, "\n")
	archMD := "---\npublish: true\n---\n\n# Architecture\n\nPublic architecture overview.\n"
	syntheticSecret := "sk" + "-proj-" + strings.Repeat("Ab3d9Z", 5)
	secretMD := "---\npublish: true\n---\n\n# Leaky Note\n\nOPENAI_API_KEY=" + syntheticSecret + "\n"

	wikiStore := &stubWikiSyncStore{
		wiki: document.PersonalWiki{
			TenantID:     "tenant_1",
			OwnerActorID: "actor_owner_1",
		},
		revision: document.WikiDocumentRevision{
			ID:          "rev_99",
			PublishedAt: now,
			Pages: []document.WikiDocumentPage{
				{
					PageKey:           "topics/hybrid-search.md",
					DocumentID:        "document_clean1111111",
					DocumentVersionID: "version_clean1111111",
					SHA256:            shaHex(cleanMD),
					SizeBytes:         int64(len(cleanMD)),
				},
				{
					PageKey:           "topics/architecture.md",
					DocumentID:        "document_arch3333333",
					DocumentVersionID: "version_arch3333333",
					SHA256:            shaHex(archMD),
					SizeBytes:         int64(len(archMD)),
				},
				{
					PageKey:           "topics/leaky.md",
					DocumentID:        "document_leaky2222222",
					DocumentVersionID: "version_leaky2222222",
					SHA256:            shaHex(secretMD),
					SizeBytes:         int64(len(secretMD)),
				},
			},
		},
		bodies: map[string]string{
			"document_clean1111111:version_clean1111111": cleanMD,
			"document_arch3333333:version_arch3333333":   archMD,
			"document_leaky2222222:version_leaky2222222": secretMD,
		},
	}

	app := &App{
		agentAuth:             stubConnectorAuthorizer{auth: wikiSyncTestAuth()},
		externalAttribution:   stubExternalAttribution{},
		wikiSyncStoreOverride: wikiStore,
	}

	t.Run("public endpoint returns 200 sanitized markdown for clean page", func(t *testing.T) {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Params = gin.Params{{Key: "tenantId", Value: "tenant_1"}}
		c.Set(principalKey, principal{Session: store.GetActiveSessionRow{AccountID: "acct_1"}})
		req := httptest.NewRequest(http.MethodPost, "/v0/tenants/tenant_1/personal-wiki/garden-export",
			strings.NewReader(`{"document_id":"document_clean1111111","link_format":"obsidian"}`))
		c.Request = req

		app.exportPersonalWikiGarden(c)
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s, want 200", rec.Code, rec.Body.String())
		}
		var resp httpapi.WikiGardenExportResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if resp.Blocked || len(resp.Pages) != 1 {
			t.Fatalf("unexpected response: %+v", resp)
		}
		out := resp.Pages[0].SanitizedMarkdown
		for _, forbidden := range []string{"teamhub://", "alice@private-corp.io", "415-555-0199", "room_0123456789abcdef", "actor_fedcba9876543210", "contacts/alice.md"} {
			if strings.Contains(out, forbidden) {
				t.Errorf("sanitized markdown still contains %q:\n%s", forbidden, out)
			}
		}
		if !strings.Contains(out, "demo@example.com") {
			t.Errorf("expected @example.com address to be preserved:\n%s", out)
		}
		if !strings.Contains(out, "[[architecture|Architecture]]") {
			t.Errorf("expected obsidian garden link rewrite:\n%s", out)
		}
		if len(resp.Pages[0].Redactions) == 0 {
			t.Errorf("expected non-empty redaction summary")
		}
	})

	t.Run("agent batch export hard-blocks with 422 and zero secret leakage if any page contains a secret", func(t *testing.T) {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/wiki/garden/export", strings.NewReader(`{"collection":"topics"}`))
		req.Header.Set("Authorization", "Bearer th_agent_test")
		c.Request = req

		app.exportAgentWikiGarden(c)
		if rec.Code != http.StatusUnprocessableEntity {
			t.Fatalf("status=%d body=%s, want 422", rec.Code, rec.Body.String())
		}
		if bytes.Contains(rec.Body.Bytes(), []byte(syntheticSecret)) {
			t.Fatalf("422 response leaked raw secret bytes!")
		}
		if bytes.Contains(rec.Body.Bytes(), []byte("Hybrid Search ADR")) {
			t.Fatalf("422 blocked response must emit zero sanitized pages!")
		}
		var blocked api.WikiGardenBlockedResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &blocked); err != nil {
			t.Fatalf("unmarshal blocked response: %v", err)
		}
		if !blocked.Blocked || blocked.Code != "SECRET_SCAN_BLOCKED" || len(blocked.Findings) == 0 {
			t.Fatalf("unexpected blocked payload: %+v", blocked)
		}
	})

	t.Run("public endpoint hard-blocks leaky page with 422", func(t *testing.T) {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Params = gin.Params{{Key: "tenantId", Value: "tenant_1"}}
		c.Set(principalKey, principal{Session: store.GetActiveSessionRow{AccountID: "acct_1"}})
		req := httptest.NewRequest(http.MethodPost, "/v0/tenants/tenant_1/personal-wiki/garden-export",
			strings.NewReader(`{"page_key":"topics/leaky.md"}`))
		c.Request = req

		app.exportPersonalWikiGarden(c)
		if rec.Code != http.StatusUnprocessableEntity {
			t.Fatalf("status=%d body=%s, want 422", rec.Code, rec.Body.String())
		}
		if bytes.Contains(rec.Body.Bytes(), []byte(syntheticSecret)) {
			t.Fatalf("public 422 response leaked raw secret bytes!")
		}
	})

	t.Run("returns 404 when explicit document_id is not found", func(t *testing.T) {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Params = gin.Params{{Key: "tenantId", Value: "tenant_1"}}
		c.Set("request_id", "req_test_404")
		c.Set(principalKey, principal{Session: store.GetActiveSessionRow{AccountID: "acct_1"}})
		req := httptest.NewRequest(http.MethodPost, "/v0/tenants/tenant_1/personal-wiki/garden-export",
			strings.NewReader(`{"document_id":"document_missing99999"}`))
		c.Request = req

		app.exportPersonalWikiGarden(c)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("status=%d body=%s, want 404", rec.Code, rec.Body.String())
		}
	})

	t.Run("unfiltered batch export defaults to fail-closed allowlist and blocks private collections even with publish: true", func(t *testing.T) {
		publicTopic := "---\npublish: true\n---\n\n# Public Topic\n\nSafe engineering note.\n"
		unpublishedTopic := "# Draft Topic\n\nNot approved yet.\n"
		nonBoolPublish := "---\npublish: \"true\"\n---\n\n# String Publish\n\nMust be rejected.\n"
		privateContact := "---\npublish: true\n---\n\n# Alice\n\nPersonal dossier.\n"
		privateSession := "---\npublish: true\n---\n\n# 1:1 Chat\n\nPrivate transcript.\n"
		rootIndex := "---\npublish: true\n---\n\n# Index\n\nLists private contacts.\n"
		filteredApp := &App{
			agentAuth:           stubConnectorAuthorizer{auth: wikiSyncTestAuth()},
			externalAttribution: stubExternalAttribution{},
			wikiSyncStoreOverride: &stubWikiSyncStore{
				revision: document.WikiDocumentRevision{
					ID:          "rev_100",
					PublishedAt: now,
					Pages: []document.WikiDocumentPage{
						{PageKey: "index.md", DocumentID: "doc_idx", DocumentVersionID: "v_idx", SHA256: shaHex(rootIndex)},
						{PageKey: "topics/public.md", DocumentID: "doc_pub", DocumentVersionID: "v_pub", SHA256: shaHex(publicTopic)},
						{PageKey: "topics/draft.md", DocumentID: "doc_draft", DocumentVersionID: "v_draft", SHA256: shaHex(unpublishedTopic)},
						{PageKey: "topics/non-bool.md", DocumentID: "doc_str", DocumentVersionID: "v_str", SHA256: shaHex(nonBoolPublish)},
						{PageKey: "contacts/alice.md", DocumentID: "doc_cnt", DocumentVersionID: "v_cnt", SHA256: shaHex(privateContact)},
						{PageKey: "sessions/chat-1.md", DocumentID: "doc_ses", DocumentVersionID: "v_ses", SHA256: shaHex(privateSession)},
					},
				},
				bodies: map[string]string{
					"doc_idx:v_idx":     rootIndex,
					"doc_pub:v_pub":     publicTopic,
					"doc_draft:v_draft": unpublishedTopic,
					"doc_str:v_str":     nonBoolPublish,
					"doc_cnt:v_cnt":     privateContact,
					"doc_ses:v_ses":     privateSession,
				},
				publishApproved: map[string]bool{
					"contacts/alice":  true,
					"sessions/chat-1": true,
				},
			},
		}

		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/wiki/garden/export", strings.NewReader(`{}`))
		req.Header.Set("Authorization", "Bearer th_agent_test")
		c.Request = req

		filteredApp.exportAgentWikiGarden(c)
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s, want 200", rec.Code, rec.Body.String())
		}
		var resp api.WikiGardenExportResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if len(resp.Pages) != 1 || resp.Pages[0].PageKey != "topics/public.md" {
			t.Fatalf("expected only topics/public.md in strict allowlist export, got %+v", resp.Pages)
		}

		// Agent cannot disable only_published.
		bypassRec := httptest.NewRecorder()
		bypassCtx, _ := gin.CreateTestContext(bypassRec)
		bypassReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/wiki/garden/export", strings.NewReader(`{"only_published":false}`))
		bypassReq.Header.Set("Authorization", "Bearer th_agent_test")
		bypassCtx.Request = bypassReq
		filteredApp.exportAgentWikiGarden(bypassCtx)
		if bypassRec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 when agent disables only_published, got %d body=%s", bypassRec.Code, bypassRec.Body.String())
		}
	})
}

func TestFormatVaultCorrectionAnnotationBoundsLength(t *testing.T) {
	t.Parallel()

	withSummary := formatVaultCorrectionAnnotation(WikiCorrectionInput{
		PageKey: "topics/architecture.md",
		Summary: "Updated deployment target to local Apple Silicon.",
	}, "document_corr_01")
	if !strings.Contains(withSummary, "topics/architecture.md") ||
		!strings.Contains(withSummary, "document_corr_01") ||
		!strings.Contains(withSummary, "Updated deployment target") {
		t.Fatalf("unexpected summary annotation: %q", withSummary)
	}

	hugeBody := strings.Repeat("a", document.MaxWikiAnnotationContentRunes*2)
	bounded := formatVaultCorrectionAnnotation(WikiCorrectionInput{
		PageKey:           "topics/huge.md",
		CanonicalMarkdown: hugeBody,
	}, "document_corr_02")
	if len([]rune(bounded)) > document.MaxWikiAnnotationContentRunes {
		t.Fatalf("annotation exceeded MaxWikiAnnotationContentRunes: got %d", len([]rune(bounded)))
	}
}

func TestDeriveWikiPageTitleHandlesUTF8BasenamesAndGardenSanitizesTitle(t *testing.T) {
	t.Parallel()

	// Multi-byte UTF-8 fallback filename must not slice mid-rune.
	gotCJK := deriveWikiPageTitle("topics/\u67b6\u6784\u8bbe\u8ba1.md", "\u6b63\u6587\u6ca1\u6709\u4e00\u7ea7\u6807\u9898")
	if gotCJK != "\u67b6\u6784\u8bbe\u8ba1" {
		t.Fatalf("deriveWikiPageTitle CJK = %q, want %q", gotCJK, "\u67b6\u6784\u8bbe\u8ba1")
	}

	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	leakyTitleMD := "---\npublish: true\n---\n\n# \u548c alice@corp.com (+86 138-1234-5678) \u5728 room_0123456789abcdef \u7684\u590d\u76d8\n\n\u5e72\u51c0\u6b63\u6587\u3002\n"
	app := &App{
		agentAuth:           stubConnectorAuthorizer{auth: wikiSyncTestAuth()},
		externalAttribution: stubExternalAttribution{},
		wikiSyncStoreOverride: &stubWikiSyncStore{
			revision: document.WikiDocumentRevision{
				ID:          "rev_cjk",
				PublishedAt: now,
				Pages: []document.WikiDocumentPage{
					{
						PageKey:           "topics/review.md",
						DocumentID:        "document_review111111",
						DocumentVersionID: "version_review111111",
						SHA256:            shaHex(leakyTitleMD),
						SizeBytes:         int64(len(leakyTitleMD)),
					},
				},
			},
			bodies: map[string]string{
				"document_review111111:version_review111111": leakyTitleMD,
			},
		},
	}

	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/wiki/garden/export", strings.NewReader(`{"page_key":"topics/review.md"}`))
	req.Header.Set("Authorization", "Bearer th_agent_test")
	c.Request = req
	app.exportAgentWikiGarden(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s, want 200", rec.Code, rec.Body.String())
	}
	var resp api.WikiGardenExportResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if len(resp.Pages) != 1 {
		t.Fatalf("expected 1 page, got %+v", resp.Pages)
	}
	page := resp.Pages[0]
	for _, forbidden := range []string{"alice@corp.com", "138-1234-5678", "room_0123456789abcdef"} {
		if strings.Contains(page.Title, forbidden) {
			t.Errorf("exported page.Title leaked %q: %q", forbidden, page.Title)
		}
		if strings.Contains(page.SanitizedMarkdown, forbidden) {
			t.Errorf("exported page.SanitizedMarkdown leaked %q:\n%s", forbidden, page.SanitizedMarkdown)
		}
	}
}
