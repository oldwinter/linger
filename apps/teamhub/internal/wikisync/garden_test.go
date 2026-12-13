package wikisync

import (
	"strings"
	"testing"
)

func TestSanitizeForGardenBlocksRealSecrets(t *testing.T) {
	cases := []struct {
		name     string
		markdown string
		wantRule string
	}{
		{
			name:     "openai api key",
			markdown: "# Notes\n\nOPENAI_API_KEY=sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz123456\n",
			wantRule: "openai_api_key",
		},
		{
			name:     "github pat",
			markdown: "# CI\n\nToken: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789\n",
			wantRule: "github_token",
		},
		{
			name:     "linger credential",
			markdown: "# Debug\n\nAuth: th_agent_AbCdEfGhIjKlMnOpQrSt123456\n",
			wantRule: "linger_credential",
		},
		{
			name:     "pem private key",
			markdown: "# Certs\n\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n",
			wantRule: "pem_private_key",
		},
		{
			name:     "sensitive-text cli_ctx token",
			markdown: "# Context\n\ncli_ctx_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefg\n",
			wantRule: "linger_context_token",
		},
		{
			name:     "sensitive-text playwright token",
			markdown: "# Browser\n\nPLAYWRIGHT_MCP_EXTENSION_TOKEN=mySecretExtToken9988\n",
			wantRule: "playwright_extension_token",
		},
		{
			name:     "url credentials",
			markdown: "# DB\n\npostgres://admin:supersecretpass@db.internal:5432/app\n",
			wantRule: "url_credentials",
		},
		{
			name:     "intranet url with credentials",
			markdown: "# Admin\n\nhttp://ops:" + "topsecret99" + "@192.168.1.50:8080/admin\n",
			wantRule: "url_credentials",
		},
		{
			name:     "jwt token",
			markdown: "# Auth\n\n" + "eyJhbGciOiJIUzI1NiJ9" + "." + "eyJzdWIiOiJ0ZXN0In0" + "." + "syntheticSigPart12345\n",
			wantRule: "jwt_token",
		},
		{
			name:     "aws access key",
			markdown: "# Cloud\n\nAWS_ACCESS_KEY_ID=" + "AK" + "IA" + "9X8Y7Z6W5V4U3T2S\n",
			wantRule: "aws_access_key",
		},
		{
			name:     "bearer header",
			markdown: "# API\n\nAuthorization: Bearer " + "syntheticBearerValue123456\n",
			wantRule: "bearer_token",
		},
		{
			name:     "cookie header",
			markdown: "# Session\n\nCookie: session_id=" + "syntheticCookieValue12345\n",
			wantRule: "http_cookie_header",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			res := SanitizeForGarden(GardenExportInput{
				PageKey:  "topics/security.md",
				Title:    "Security Notes",
				Markdown: tc.markdown,
				Options:  DefaultGardenExportOptions(),
			})
			if !res.Blocked {
				t.Fatalf("expected export to be hard-blocked for %s", tc.name)
			}
			if res.SanitizedMarkdown != "" {
				t.Fatalf("expected empty sanitized output when blocked, got %q", res.SanitizedMarkdown)
			}
			if len(res.Findings) == 0 {
				t.Fatalf("expected at least one secret finding for %s", tc.name)
			}
			matchedRule := false
			for _, f := range res.Findings {
				if f.Rule == tc.wantRule {
					matchedRule = true
				}
				if strings.Contains(f.MaskedLocation, "supersecretpass") ||
					strings.Contains(f.MaskedLocation, "sk-proj-") ||
					strings.Contains(f.MaskedLocation, "ghp_") ||
					strings.Contains(f.MaskedLocation, "mySecretExtToken") {
					t.Fatalf("finding leaked raw secret text: %q", f.MaskedLocation)
				}
			}
			if !matchedRule {
				t.Fatalf("expected rule %q in findings %+v", tc.wantRule, res.Findings)
			}
		})
	}
}

func TestSanitizeForGardenStripsPrivateReferencesAndPII(t *testing.T) {
	raw := strings.Join([]string{
		"---",
		`title: "Architecture ADR"`,
		`linger_document_id: "document_aabbccddeeff00112233445566778899"`,
		`linger_page_key: "topics/architecture-adr.md"`,
		"---",
		"",
		"# Architecture ADR",
		"",
		"Reviewed with [Alice Chen](../contacts/alice-chen.md) (alice.private@corp.io, +1 415-555-0199).",
		"See [kickoff thread](teamhub://room/room_11223344556677889900aabbccddeeff/msg/message_11223344556677889900aabbccddeeff) [1](/t/tenant_1122334455667788/rooms/room_1122334455667788/chat?m=1).",
		"Also references [Sync Design](../topics/sync-design.md#conflict-policy) and actor_11223344556677889900aabb.",
		"Example email demo@example.com stays intact.",
		"",
		"## Sources",
		"- Room transcript room_11223344556677889900aabbccddeeff",
		"- [Public RFC](https://datatracker.ietf.org/doc/html/rfc9110)",
		"",
	}, "\n")

	res := SanitizeForGarden(GardenExportInput{
		DocumentID: "document_aabbccddeeff00112233445566778899",
		PageKey:    "topics/architecture-adr.md",
		Title:      "Architecture ADR",
		Collection: "topics",
		UpdatedAt:  "2026-12-06T12:00:00Z",
		Markdown:   raw,
		Options:    DefaultGardenExportOptions(),
	})

	if res.Blocked {
		t.Fatalf("expected clean page to pass secret scan, got findings: %+v", res.Findings)
	}
	out := res.SanitizedMarkdown

	// Must NOT contain any private data or internal identifiers.
	for _, forbidden := range []string{
		"teamhub://",
		"alice.private@corp.io",
		"415-555-0199",
		"room_11223344556677889900aabbccddeeff",
		"actor_11223344556677889900aabb",
		"document_aabbccddeeff00112233445566778899",
		"linger_document_id",
		"/t/tenant_1122334455667788",
		"contacts/alice-chen.md",
	} {
		if strings.Contains(out, forbidden) {
			t.Errorf("sanitized garden output still contains %q:\n%s", forbidden, out)
		}
	}

	// Must retain public content, clean frontmatter, public links, and rewritten topic links.
	for _, required := range []string{
		`title: "Architecture ADR"`,
		`slug: "architecture-adr"`,
		"published_from: lingerx-wiki",
		"sanitized: true",
		"[redacted-contact]",
		"[redacted-email]",
		"[redacted-phone]",
		"[Sync Design](./sync-design.md#conflict-policy)",
		"demo@example.com",
		"https://datatracker.ietf.org/doc/html/rfc9110",
	} {
		if !strings.Contains(out, required) {
			t.Errorf("expected sanitized garden output to contain %q:\n%s", required, out)
		}
	}

	if len(res.Redactions) < 4 {
		t.Errorf("expected itemized redactions, got %+v", res.Redactions)
	}
}

func TestSanitizeForGardenObsidianFormatRewritesTopicLinks(t *testing.T) {
	opts := DefaultGardenExportOptions()
	opts.LinkFormat = GardenLinkFormatObsidian
	res := SanitizeForGarden(GardenExportInput{
		PageKey:  "topics/garden.md",
		Title:    "Garden",
		Markdown: "# Garden\n\nSee [Vault Sync](../topics/vault-sync.md#overview).\n",
		Options:  opts,
	})
	if res.Blocked {
		t.Fatalf("unexpected block: %+v", res.Findings)
	}
	if !strings.Contains(res.SanitizedMarkdown, "[[vault-sync#overview|Vault Sync]]") {
		t.Fatalf("expected Obsidian wikilink rewrite, got:\n%s", res.SanitizedMarkdown)
	}
}

func TestSanitizeForGardenRedactsIntranetAddressesChinesePhonesAndPrivateLinks(t *testing.T) {
	raw := strings.Join([]string{
		"# Deployment Notes",
		"",
		"Reviewed with [Acme Corp](../clients/acme.md) in [Kickoff](../sessions/2026-12-01-kickoff.md) and [[sessions/2026-12-02|Followup]].",
		"Staging panel: http://192.168.1.50:8080/admin and https://git.corp.internal/org/repo and http://localhost:3000/debug and http://nas.local:5000.",
		"Internal nodes: 10.20.30.40:5432, 172.16.5.9, and 100.64.10.2.",
		"Keep release version v10.0.0.1 and RFC5737 doc IP 203.0.113.10 intact.",
		"On-call mobile: 13812345678 or 139-8765-4321.",
		"",
		"## Sources",
		"- Gmail: Q4 infrastructure thread",
		"- \u79c1\u804a: internal roadmap discussion",
		"- Internal dashboard http://192.168.1.50:8080/status",
		"- [Public Docs](https://docs.example.org/guide)",
		"",
	}, "\n")

	res := SanitizeForGarden(GardenExportInput{
		PageKey:    "topics/deployment.md",
		Title:      "Deployment Notes",
		Collection: "topics",
		Markdown:   raw,
		Options:    DefaultGardenExportOptions(),
	})

	if res.Blocked {
		t.Fatalf("expected clean page with no secrets to pass secret scan, got findings: %+v", res.Findings)
	}
	out := res.SanitizedMarkdown
	for _, forbidden := range []string{
		"192.168.1.50",
		"git.corp.internal",
		"localhost:3000",
		"nas.local",
		"10.20.30.40",
		"172.16.5.9",
		"100.64.10.2",
		"13812345678",
		"139-8765-4321",
		"clients/acme.md",
		"sessions/2026-12-01-kickoff",
		"sessions/2026-12-02",
		"Gmail: Q4",
		"internal roadmap discussion",
	} {
		if strings.Contains(out, forbidden) {
			t.Errorf("sanitized garden output still contains %q:\n%s", forbidden, out)
		}
	}
	for _, required := range []string{
		"[redacted-internal-address]",
		"[redacted-phone]",
		"[redacted-contact]",
		"[redacted-internal-link]",
		"v10.0.0.1",
		"203.0.113.10",
		"https://docs.example.org/guide",
	} {
		if !strings.Contains(out, required) {
			t.Errorf("expected sanitized garden output to contain %q:\n%s", required, out)
		}
	}
	foundIntranetRedaction := false
	for _, r := range res.Redactions {
		if r.Kind == "internal_addresses" && r.Count >= 7 {
			foundIntranetRedaction = true
		}
	}
	if !foundIntranetRedaction {
		t.Errorf("expected internal_addresses redaction count >= 7, got %+v", res.Redactions)
	}
}

func TestSanitizeForGardenClosesFivePrivacyBypasses(t *testing.T) {
	titleWithPII := "\u548c alice@corp.com (+86 138-1234-5678) \u5728 room_0123456789abcdef \u7684\u590d\u76d8"
	raw := strings.Join([]string{
		"# " + titleWithPII,
		"",
		"\u4e0e [\u5f20\u603b](contacts/\u5f20\u603b.md)\u3001[[contacts/Alice Smith]]\u3001[CEO](CONTACTS/Alice%20Smith.MD) \u6c9f\u901a\uff0c\u8bb0\u5f55\u5728 [[sessions/2026-12-08-\u8463\u4e8b\u4f1a]] \u548c [\u590d\u76d8\u4f1a](sessions/2026-12-08-\u8463\u4e8b\u4f1a.md)\u3002",
		"\u751f\u4ea7\u94fe\u63a5\uff1a[\u673a\u5bc6\u9875](https://teamhub.acme.io/t/acme-prod/wiki/contacts/ceo) \u4e0e [\u4f1a\u8bae\u5ba4](https://teamhub.acme.io/t/acme-prod/rooms/q4-ma)\uff0c\u4ee5\u53ca\u88f8\u94fe https://teamhub.acme.io/t/acme-prod/memory/2026-12-08 \u3002",
		"",
		"```text",
		"teamhub://room/secret-deal-123",
		"[Alice](contacts/alice.md)",
		"[[sessions/board-2026]]",
		"https://teamhub.acme.io/t/acme-prod/wiki/contacts/ceo",
		"```",
		"",
		"## \u6765\u6e90",
		"- \u79c1\u804a\uff1a\u6628\u665a\u548c\u5f20\u603b\u786e\u8ba4\u62a5\u4ef7 5000 \u4e07",
		"- \u90ae\u4ef6\uff1a\u6cd5\u52a1\u5df2\u53d1\u7ec8\u7248\u534f\u8bae",
		"",
		"## \u53c2\u8003\u6765\u6e90",
		"- \u5185\u90e8\u90ae\u4ef6\uff1a\u8463\u4e8b\u4f1a\u7eaa\u8981",
		"- [\u516c\u5f00 RFC](https://datatracker.ietf.org/doc/html/rfc9110)",
		"",
	}, "\n")

	res := SanitizeForGarden(GardenExportInput{
		PageKey:    "topics/\u67b6\u6784\u8bbe\u8ba1.md",
		Title:      titleWithPII,
		Collection: "topics",
		UpdatedAt:  "2026-12-08T12:00:00Z",
		Markdown:   raw,
		Options:    DefaultGardenExportOptions(),
	})

	if res.Blocked {
		t.Fatalf("unexpected block on non-secret page: %+v", res.Findings)
	}

	out := res.SanitizedMarkdown
	for _, forbidden := range []string{
		"alice@corp.com",
		"138-1234-5678",
		"room_0123456789abcdef",
		"contacts/\u5f20\u603b.md",
		"Alice Smith",
		"Alice%20Smith",
		"2026-12-08-\u8463\u4e8b\u4f1a",
		"teamhub://",
		"secret-deal-123",
		"contacts/alice.md",
		"sessions/board-2026",
		"teamhub.acme.io",
		"/t/acme-prod/",
		"\u62a5\u4ef7 5000 \u4e07",
		"\u6cd5\u52a1\u5df2\u53d1\u7ec8\u7248\u534f\u8bae",
		"\u8463\u4e8b\u4f1a\u7eaa\u8981",
		"## \u6765\u6e90",
	} {
		if strings.Contains(out, forbidden) {
			t.Errorf("sanitized markdown leaked %q:\n%s", forbidden, out)
		}
	}

	// Sanitized title (both frontmatter and result metadata) must not leak PII.
	for _, forbidden := range []string{"alice@corp.com", "138-1234-5678", "room_0123456789abcdef"} {
		if strings.Contains(res.Title, forbidden) {
			t.Errorf("result Title leaked %q: %q", forbidden, res.Title)
		}
	}
	wantFMTitle := "title: \"\u548c [redacted-email] ([redacted-phone]) \u5728 [redacted-id] \u7684\u590d\u76d8\""
	if !strings.Contains(out, wantFMTitle) {
		t.Errorf("expected sanitized YAML frontmatter title %q, got:\n%s", wantFMTitle, out)
	}
	// Public bullet under localized references heading must survive; links rewritten cleanly without residual host.
	for _, required := range []string{
		"\u673a\u5bc6\u9875",
		"\u4f1a\u8bae\u5ba4",
		"## \u53c2\u8003\u6765\u6e90",
		"https://datatracker.ietf.org/doc/html/rfc9110",
		"sanitized: true",
	} {
		if !strings.Contains(out, required) {
			t.Errorf("expected sanitized output to retain %q:\n%s", required, out)
		}
	}

	// Secret placed only in Title must also hard-block.
	secretTitleRes := SanitizeForGarden(GardenExportInput{
		PageKey:  "topics/leak-title.md",
		Title:    "Key " + "ghp" + "_" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
		Markdown: "# Clean body\n",
		Options:  DefaultGardenExportOptions(),
	})
	if !secretTitleRes.Blocked {
		t.Fatalf("expected secret in Title to hard-block export")
	}
}

func TestGardenSlugGeneratesDistinctStableSlugsForCJKPages(t *testing.T) {
	s1 := GardenSlug("topics/\u67b6\u6784\u8bbe\u8ba1.md", "\u67b6\u6784\u8bbe\u8ba1")
	s2 := GardenSlug("topics/\u7a33\u5b9a\u6027\u590d\u76d8.md", "\u7a33\u5b9a\u6027\u590d\u76d8")
	s3 := GardenSlug("topics/\u53d1\u5e03\u89c4\u8303.md", "\u53d1\u5e03\u89c4\u8303")

	for _, s := range []string{s1, s2, s3} {
		if !strings.HasPrefix(s, "wiki-page-") || len(s) <= len("wiki-page-") {
			t.Fatalf("expected hashed wiki-page slug for CJK page, got %q", s)
		}
	}
	if s1 == s2 || s2 == s3 || s1 == s3 {
		t.Fatalf("expected distinct CJK slugs, got %q %q %q", s1, s2, s3)
	}
	// Deterministic across calls.
	if again := GardenSlug("topics/\u67b6\u6784\u8bbe\u8ba1.md", ""); again != s1 {
		t.Fatalf("expected deterministic slug, got %q vs %q", again, s1)
	}
	// ASCII slugs remain unchanged.
	if got := GardenSlug("topics/architecture-adr.md", "Architecture ADR"); got != "architecture-adr" {
		t.Fatalf("expected unchanged ASCII slug, got %q", got)
	}
}
