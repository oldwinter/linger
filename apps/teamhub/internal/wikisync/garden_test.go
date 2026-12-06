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
