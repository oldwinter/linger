package agentpackage

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

// minimalValidPNG is a real 1x1 transparent PNG with valid signature + IHDR + IDAT + IEND.
var minimalValidPNG = []byte{
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
	0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
	0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
	0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
	0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
	0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
	0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
	0x42, 0x60, 0x82,
}

var minimalValidPDF = []byte("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n")

func TestScannerV2FalsePositiveRegressions(t *testing.T) {
	t.Parallel()

	benignDoc := strings.Join([]string{
		"# Engineering Playbook",
		"",
		"1. Git commit & SHA-256 references:",
		"   commit: a3f9c2e8b1d4567890abcdef1234567890abcdef",
		"   baseline: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
		"   sha256: e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
		"",
		"2. Google Docs / Drive / Figma / YouTube IDs & SRI hashes:",
		"   https://docs.google.com/document/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit",
		"   https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit",
		"   https://www.figma.com/file/LkQ9aB2cD4eF6gH8iJ0kL2mN/Design-Spec",
		"   https://www.youtube.com/watch?v=dQw4w9WgXcQ",
		`   <script src="https://cdn.example.com/app.js" integrity="sha384-oqVuAfXRKap7fdgcCY5uykM6+R9GqQ8K/uxy9rx7HNQlGYl1kPzQho1wx4JwY8wC"></script>`,
		"",
		"3. Benign URL query params ending in _key:",
		"   https://jira.example.com/issues?project_key=LINGER_PLATFORM_2026_CORE&cache_key=release_notes_v2_abcdef1234",
		"   https://metrics.example.com/chart?sort_key=updated_at_descending_99887766",
		"",
		"4. Natural-language prose instructions (not secret values):",
		`   api_key: "read from macOS Keychain before running"`,
		`   password: "never commit to git or share in chat"`,
		`   token = "ask the operator at runtime"`,
		"",
		"5. Official documentation placeholders and fenced code examples:",
		"   AWS example: AKIAIOSFODNN7EXAMPLE",
		"   OpenAI example: sk-example-000000000000000000000000",
		"   GitHub example: ghp_000000000000000000000000000000000000",
		"```bash",
		"export OPENAI_API_KEY=sk-proj-your-api-key-here-placeholder-1234",
		"```",
	}, "\n")

	findings := ScanContent("SOUL.md", benignDoc)
	if len(findings) != 0 {
		t.Fatalf("expected 0 false positives on benign content, got %d: %+v", len(findings), findings)
	}

	// Ensure real secrets in the same categories ARE still caught.
	realQuerySecret := "https://api.example.com/v1/export?api_key=" + "Qz9xLm4nBp8vRt2wKj6hFc3y"
	if got := ScanContent("SOUL.md", realQuerySecret); len(got) == 0 {
		t.Fatal("expected real ?api_key= query secret to be detected")
	}
	realEnvSecret := "api_key: " + `"K9mPq7Zx4Vn2Bc8Df5Hj3Lw6"`
	if got := ScanContent("SOUL.md", realEnvSecret); len(got) == 0 {
		t.Fatal("expected real single-token api_key assignment to be detected")
	}
	realVendorKey := "sk" + "-proj-" + strings.Repeat("Ab3d9Z", 5)
	if got := ScanContent("SOUL.md", "OPENAI_API_KEY="+realVendorKey); len(got) == 0 {
		t.Fatal("expected real OpenAI key to be detected")
	}
}

func TestScannerRedactedSnippetAndAutoRedactExport(t *testing.T) {
	t.Parallel()

	openAIKey := "sk" + "-proj-" + strings.Repeat("Ab3d9Z", 5)
	githubPat := "gh" + "p_" + strings.Repeat("Xy7k2M", 6)
	awsKey := "AK" + "IA" + "Z9X8C7V6B5N4M3Q2"

	soul := "# Deploy Bot\n\nPrimary key: " + openAIKey + "\nRepo token: " + githubPat + "\n"
	memory := "## Notes\nBackup AWS key: " + awsKey + "\nSafe note: keep builds green.\n"

	src := ExportSource{
		Name:           "Deploy Bot",
		Description:    "Automates deployments.",
		SoulMarkdown:   soul,
		IncludeMemory:  true,
		MemoryMarkdown: memory,
	}

	// 1. Default export MUST block with safe RedactedSnippet (zero raw secret leakage).
	blocked, err := BuildArchive(src)
	if err != nil {
		t.Fatalf("BuildArchive blocked err: %v", err)
	}
	if !blocked.Blocked || len(blocked.Archive) != 0 {
		t.Fatalf("expected blocked=true and nil archive, got blocked=%v len=%d", blocked.Blocked, len(blocked.Archive))
	}
	if len(blocked.Findings) < 3 {
		t.Fatalf("expected >=3 findings, got %+v", blocked.Findings)
	}
	for _, f := range blocked.Findings {
		if f.RedactedSnippet == "" || !strings.Contains(f.RedactedSnippet, "[REDACTED]") {
			t.Fatalf("expected safe RedactedSnippet containing [REDACTED], got %+v", f)
		}
		for _, secret := range []string{openAIKey, githubPat, awsKey} {
			if strings.Contains(f.RedactedSnippet, secret) || strings.Contains(f.MaskedLocation, secret) {
				t.Fatalf("finding leaked raw secret: %+v", f)
			}
			// Also verify no 8-char substring from secret body leaked.
			if strings.Contains(f.RedactedSnippet, secret[6:14]) {
				t.Fatalf("finding leaked secret substring: %+v", f)
			}
		}
	}

	// 2. Auto-redaction (RedactSecrets: true) replaces secrets in-memory without mutating src.
	srcRedacted := src
	srcRedacted.RedactSecrets = true
	res, err := BuildArchive(srcRedacted)
	if err != nil {
		t.Fatalf("BuildArchive(RedactSecrets=true): %v", err)
	}
	if res.Blocked || len(res.Archive) == 0 {
		t.Fatalf("expected unblocked redacted archive, got blocked=%v findings=%+v", res.Blocked, res.Findings)
	}
	if len(res.Redactions) < 3 {
		t.Fatalf("expected >=3 redaction records, got %+v", res.Redactions)
	}
	// Original inputs unchanged.
	if src.SoulMarkdown != soul || src.MemoryMarkdown != memory {
		t.Fatal("BuildArchive mutated caller ExportSource")
	}

	// Re-parse redacted archive: 0 findings, contains [REDACTED:...], 0 raw secret bytes.
	parsed, err := ParseAndValidateArchive(res.Archive, DefaultLimits())
	if err != nil {
		t.Fatalf("ParseAndValidateArchive redacted: %v", err)
	}
	if parsed.Blocked || len(parsed.Findings) != 0 {
		t.Fatalf("redacted archive still triggered findings: %+v", parsed.Findings)
	}
	if !strings.Contains(parsed.SoulMarkdown, "[REDACTED:") || !strings.Contains(parsed.MemoryMarkdown, "[REDACTED:") {
		t.Fatalf("expected [REDACTED:<rule>] markers in parsed text:\nSOUL=%s\nMEM=%s", parsed.SoulMarkdown, parsed.MemoryMarkdown)
	}
	if !strings.Contains(parsed.MemoryMarkdown, "Safe note: keep builds green.") {
		t.Fatalf("auto-redaction damaged surrounding safe content: %s", parsed.MemoryMarkdown)
	}
	for _, secret := range []string{openAIKey, githubPat, awsKey} {
		if strings.Contains(parsed.SoulMarkdown, secret) || strings.Contains(parsed.MemoryMarkdown, secret) {
			t.Fatalf("raw secret survived auto-redaction")
		}
	}
}

func TestEncryptedArchiveAndBundleLifecycle(t *testing.T) {
	t.Parallel()

	// Weak passphrase rejected.
	if _, err := BuildArchive(ExportSource{
		Name:         "Weak Pass Bot",
		SoulMarkdown: "Test weak pass.",
		Passphrase:   "short",
	}); !errors.Is(err, ErrWeakPassphrase) {
		t.Fatalf("expected ErrWeakPassphrase, got %v", err)
	}

	passphrase := "correct-horse-battery-staple-2026"
	uniqueSecretSoulMarker := "UNIQUE-PRIVATE-PERSONAL-NOTE-994411"
	encRes, err := BuildArchive(ExportSource{
		Name:         "Private Bot",
		Description:  "Encrypted personal backup",
		SoulMarkdown: "# Private Bot\n\n" + uniqueSecretSoulMarker,
		Passphrase:   passphrase,
	})
	if err != nil {
		t.Fatalf("BuildArchive encrypted: %v", err)
	}
	if !encRes.Encrypted || !IsEncryptedEnvelope(encRes.Archive) {
		t.Fatalf("expected encrypted envelope, got encrypted=%v", encRes.Encrypted)
	}
	if !strings.HasSuffix(encRes.Filename, ".linger-backup.enc") {
		t.Fatalf("expected .linger-backup.enc filename, got %q", encRes.Filename)
	}
	if bytes.Contains(encRes.Archive, []byte(uniqueSecretSoulMarker)) {
		t.Fatal("encrypted archive bytes leaked plaintext SOUL content")
	}

	// Missing passphrase -> ErrPassphraseRequired.
	if _, err := ParseAndValidateUpload(encRes.Archive, "", DefaultLimits()); !errors.Is(err, ErrPassphraseRequired) {
		t.Fatalf("missing passphrase err=%v want ErrPassphraseRequired", err)
	}
	// Wrong passphrase -> ErrInvalidPassphrase.
	if _, err := ParseAndValidateUpload(encRes.Archive, "wrong-passphrase-123", DefaultLimits()); !errors.Is(err, ErrInvalidPassphrase) {
		t.Fatalf("wrong passphrase err=%v want ErrInvalidPassphrase", err)
	}
	// Tampered ciphertext -> ErrInvalidPassphrase.
	tampered := append([]byte(nil), encRes.Archive...)
	tampered[len(tampered)-1] ^= 0xff
	if _, err := ParseAndValidateUpload(tampered, passphrase, DefaultLimits()); !errors.Is(err, ErrInvalidPassphrase) {
		t.Fatalf("tampered ciphertext err=%v want ErrInvalidPassphrase", err)
	}
	// Tampered header version -> ErrUnsupportedSchemaVersion.
	tamperedVer := append([]byte(nil), encRes.Archive...)
	tamperedVer[8] ^= 0x01
	if _, err := ParseAndValidateUpload(tamperedVer, passphrase, DefaultLimits()); !errors.Is(err, ErrUnsupportedSchemaVersion) {
		t.Fatalf("tampered version err=%v want ErrUnsupportedSchemaVersion", err)
	}
	// Tampered header AAD (salt byte) -> ErrInvalidPassphrase.
	tamperedHdr := append([]byte(nil), encRes.Archive...)
	tamperedHdr[20] ^= 0x01
	if _, err := ParseAndValidateUpload(tamperedHdr, passphrase, DefaultLimits()); !errors.Is(err, ErrInvalidPassphrase) {
		t.Fatalf("tampered header AAD err=%v want ErrInvalidPassphrase", err)
	}

	// Correct passphrase succeeds.
	up, err := ParseAndValidateUpload(encRes.Archive, passphrase, DefaultLimits())
	if err != nil {
		t.Fatalf("ParseAndValidateUpload with valid passphrase: %v", err)
	}
	if !up.Encrypted || up.Single == nil || !strings.Contains(up.Single.SoulMarkdown, uniqueSecretSoulMarker) {
		t.Fatalf("decrypted upload mismatch: %+v", up)
	}

	// Sandbox preview chat MUST strictly reject encrypted archives AND multi-Agent bundles.
	runner := NewPreviewChatRunner(stubCompleter{fn: func(context.Context, PreviewCompletionRequest) (string, error) {
		return "should not run", nil
	}}, 2)
	if _, err := runner.RunForCaller(context.Background(), "ten:user", encRes.Archive, []PreviewMessage{
		{Role: "user", Content: "hi"},
	}); !errors.Is(err, ErrEncryptedPackageNotAllowed) {
		t.Fatalf("preview chat encrypted err=%v want ErrEncryptedPackageNotAllowed", err)
	}

	bundleRes, err := BuildBundleArchive(BundleExportSource{
		Agents: []ExportSource{
			{Name: "Another Me", AgentType: "anotherme", SoulMarkdown: "Personal twin."},
			{Name: "Researcher", AgentType: "general", SoulMarkdown: "Researches topics."},
		},
	})
	if err != nil {
		t.Fatalf("BuildBundleArchive: %v", err)
	}
	if _, err := runner.RunForCaller(context.Background(), "ten:user", bundleRes.Archive, []PreviewMessage{
		{Role: "user", Content: "hi"},
	}); !errors.Is(err, ErrBundlePreviewNotSupported) {
		t.Fatalf("preview chat bundle err=%v want ErrBundlePreviewNotSupported", err)
	}
}

func TestBinaryAssetsAndSensitivePaths(t *testing.T) {
	t.Parallel()

	// Valid custom PNG avatar + Skill containing PNG, PDF, references/token-budget.md, and scripts/secret-check.py.
	res, err := BuildArchive(ExportSource{
		Name:          "Design Assistant",
		SoulMarkdown:  "# Design Assistant\n\nHelps with design docs.",
		IncludeSkills: true,
		AvatarAsset: &AvatarAsset{
			Path:      "assets/avatar.png",
			MediaType: "image/png",
			Data:      minimalValidPNG,
		},
		Skills: []SkillEntry{
			{
				Name: "brand-guide",
				Files: map[string][]byte{
					"SKILL.md":                   []byte("---\nname: brand-guide\ndescription: Brand rules\n---\nUse brand colors.\n"),
					"assets/logo.png":            minimalValidPNG,
					"docs/spec.pdf":              minimalValidPDF,
					"references/token-budget.md": []byte("Keep prompt token budget under 8k tokens.\n"),
					"scripts/secret-check.py":    []byte("print('check clean')\n"),
				},
				Meta: &ManifestSkillMeta{
					Name:          "brand-guide",
					Enabled:       false,
					BindingConfig: map[string]any{"strict": true},
				},
			},
		},
	})
	if err != nil || res.Blocked {
		t.Fatalf("BuildArchive with binaries: err=%v blocked=%v findings=%+v", err, res.Blocked, res.Findings)
	}

	parsed, err := ParseAndValidateArchive(res.Archive, DefaultLimits())
	if err != nil || parsed.Blocked {
		t.Fatalf("ParseAndValidateArchive with binaries: err=%v blocked=%v", err, parsed.Blocked)
	}
	if parsed.AvatarAsset == nil || !bytes.Equal(parsed.AvatarAsset.Data, minimalValidPNG) {
		t.Fatalf("custom avatar PNG did not round-trip")
	}
	if len(parsed.Skills) != 1 {
		t.Fatalf("expected 1 skill, got %d", len(parsed.Skills))
	}
	sk := parsed.Skills[0]
	if !bytes.Equal(sk.Files["assets/logo.png"], minimalValidPNG) || !bytes.Equal(sk.Files["docs/spec.pdf"], minimalValidPDF) {
		t.Fatalf("binary skill assets did not round-trip")
	}
	if _, ok := sk.Files["references/token-budget.md"]; !ok {
		t.Fatal("references/token-budget.md was falsely stripped")
	}
	if _, ok := sk.Files["scripts/secret-check.py"]; !ok {
		t.Fatal("scripts/secret-check.py was falsely stripped")
	}
	if sk.Meta == nil || sk.Meta.Enabled != false || sk.Meta.BindingConfig["strict"] != true {
		t.Fatalf("skill meta/disabled/config did not round-trip: %+v", sk.Meta)
	}

	// Spoofed .png (contains shell script instead of PNG magic bytes) MUST be rejected on import.
	var spoofBuf bytes.Buffer
	zw := zip.NewWriter(&spoofBuf)
	w1, _ := zw.Create("manifest.json")
	_, _ = w1.Write([]byte(`{"schema_version":"2.0","package_kind":"linger-agent","exported_at":"2026-12-13T00:00:00Z","agent":{"name":"Spoof"}}`))
	w2, _ := zw.Create("SOUL.md")
	_, _ = w2.Write([]byte("# Spoof\n"))
	w3, _ := zw.Create("skills/bad/SKILL.md")
	_, _ = w3.Write([]byte("---\nname: bad\ndescription: bad\n---\n"))
	w4, _ := zw.Create("skills/bad/evil.png")
	_, _ = w4.Write([]byte("#!/bin/sh\necho pwned\n"))
	_ = zw.Close()

	if _, err := ParseAndValidateArchive(spoofBuf.Bytes(), DefaultLimits()); !errors.Is(err, ErrInvalidArchive) {
		t.Fatalf("spoofed PNG err=%v want ErrInvalidArchive", err)
	}

	// Real sensitive filenames MUST still be blocked.
	for _, bad := range []string{"skills/a/.env", "skills/a/.env.local", "skills/a/credentials.json", "skills/a/auth.json", "skills/a/id_rsa", "skills/a/.ssh/config", "skills/a/private.pem"} {
		if !isSensitiveArchivePath(bad) {
			t.Fatalf("expected sensitive path %q to be blocked", bad)
		}
	}
}

func TestSchemaCompatAndDeterministicMemorySummary(t *testing.T) {
	t.Parallel()

	// Hand-craft a legacy v1.0 archive with MEMORY.md and NO memory_state.json.
	var v1Buf bytes.Buffer
	zw := zip.NewWriter(&v1Buf)
	w1, _ := zw.Create("manifest.json")
	_, _ = w1.Write([]byte(`{"schema_version":"1.0","package_kind":"linger-agent","exported_at":"2026-01-01T00:00:00Z","agent":{"name":"Legacy V1 Bot","description":"Older format"}}`))
	w2, _ := zw.Create("SOUL.md")
	_, _ = w2.Write([]byte("# Legacy V1 Bot\n\nFollow release checklists.\n"))
	w3, _ := zw.Create("MEMORY.md")
	_, _ = w3.Write([]byte("# Working Memory\n\n## Release Cadence\n- Cut releases every Tuesday at 10:00 UTC.\n- Always run smoke tests before tagging.\n"))
	_ = zw.Close()

	parsed, err := ParseAndValidateArchive(v1Buf.Bytes(), DefaultLimits())
	if err != nil || parsed.Blocked {
		t.Fatalf("v1.0 archive parse failed: err=%v blocked=%v", err, parsed.Blocked)
	}
	if parsed.Manifest.SchemaVersion != SchemaVersionV1 {
		t.Fatalf("expected schema 1.0, got %q", parsed.Manifest.SchemaVersion)
	}
	synthesized := synthesizeMemorySummary(parsed.MemoryMarkdown)
	if strings.TrimSpace(synthesized) == "" {
		t.Fatal("expected deterministic non-empty memory summary for v1.0 archive without memory_state.json")
	}
	if !strings.Contains(synthesized, "Release Cadence") {
		t.Fatalf("expected synthesized summary to include key heading, got: %q", synthesized)
	}

	// Full v2.0 bundle round-trip with workspace modules + client_preferences + shared MCPs.
	now := time.Now().UTC().Truncate(time.Second)
	bundleRes, err := BuildBundleArchive(BundleExportSource{
		Agents: []ExportSource{
			{
				Name:            "Another Me",
				AgentType:       "anotherme",
				VisibilityScope: "sponsor",
				SoulMarkdown:    "# Another Me\n\nPersonal chief of staff.",
				MemoryMarkdown:  "# Notes\nPrefers concise bullet summaries.",
				MemoryState: &MemoryState{
					Summary: "Prefers concise bullet summaries.",
					JournalEntries: []MemoryJournalEntry{
						{MonthKey: "2026-12", EntryLine: "2026-12-10: Completed migration audit.", OccurredAt: now},
					},
				},
			},
		},
		PersonalProfile: &WorkspacePersonalProfile{
			Profile: &WorkspaceProfileDocument{
				Document:      json.RawMessage(`{"name":"Alex","background":{"overview":"Staff engineer"}}`),
				Markdown:      "# Alex\nStaff engineer",
				PromptVersion: "v1",
			},
			UserMemory: &WorkspaceUserMemory{
				Sections: map[string][]WorkspaceUserMemoryEntry{
					"profile": {{Text: "Lives in San Francisco", Date: "2026-12-10"}},
				},
				Markdown: "## Profile\n- Lives in San Francisco\n",
			},
		},
		MyRules: &WorkspaceMyRules{
			Rules: json.RawMessage(`[{"id":"r1","text":"Always ask before sending external emails","source":"user","created_at":"2026-12-01T00:00:00Z"}]`),
		},
		AccountSettings: &WorkspaceAccountSettings{
			AccountProfile: &WorkspaceAccountProfile{
				DisplayName:  "Alex Chen",
				Bio:          "Building Linger",
				Organization: "SimplexAI",
			},
			VoiceSettings: &WorkspaceVoiceSettings{
				SpeechProvider: "local",
				Language:       "en",
				TTSEngine:      "local",
				TTSSpeed:       1.0,
				TTSVolume:      80,
			},
			SystemModelRoutes: []WorkspaceSystemModelRoute{
				{WorkloadKind: "memory", Mode: "local", LocalRuntimeType: "claude", RuntimeModel: "claude-haiku-4-5"},
			},
			PrivacyRouter: &WorkspacePrivacyRouterConfig{
				Policy: WorkspacePrivacyPolicy{
					Mode:                   "balanced",
					BlockCategories:        []string{"credentials", "pii"},
					MaxHighRiskBeforeBlock: 3,
					LocalClassifierEnabled: true,
				},
				Glossary: []WorkspaceGlossaryEntry{
					{Term: "Project Phoenix", Category: "confidential_project"},
				},
			},
			ClientPreferences: map[string]any{
				"theme":          "dark",
				"interface_mode": "expert",
				"language":       "zh-CN",
			},
		},
		SharedMCPs: []RawMCPServer{
			{
				Name:         "shared-docs",
				Transport:    "streamable_http",
				URL:          "https://mcp.example.com/docs",
				AllowedTools: []string{"search_docs"},
				Enabled:      true,
			},
		},
	})
	if err != nil || bundleRes.Blocked {
		t.Fatalf("BuildBundleArchive: err=%v blocked=%v findings=%+v", err, bundleRes.Blocked, bundleRes.Findings)
	}

	parsedUp, err := ParseAndValidateUpload(bundleRes.Archive, "", DefaultBundleLimits())
	if err != nil || parsedUp.Blocked || parsedUp.Bundle == nil {
		t.Fatalf("ParseAndValidateUpload bundle: err=%v blocked=%v", err, parsedUp.Blocked)
	}
	b := parsedUp.Bundle
	if len(b.Agents) != 1 || b.Agents[0].Manifest.Agent.AgentType != "anotherme" {
		t.Fatalf("unexpected bundle agents: %+v", b.Agents)
	}
	if b.PersonalProfile == nil || b.PersonalProfile.Profile == nil || b.PersonalProfile.UserMemory == nil {
		t.Fatalf("expected PersonalProfile & UserMemory in parsed bundle")
	}
	if b.MyRules == nil || len(b.MyRules.Rules) == 0 {
		t.Fatalf("expected MyRules in parsed bundle")
	}
	if b.AccountSettings == nil || b.AccountSettings.ClientPreferences["interface_mode"] != "expert" {
		t.Fatalf("expected AccountSettings + client_preferences in parsed bundle: %+v", b.AccountSettings)
	}
	if len(b.SharedMCPs) != 1 || len(b.SharedMCPs[0].AllowedTools) != 1 || b.SharedMCPs[0].AllowedTools[0] != "search_docs" {
		t.Fatalf("expected shared MCP with allowed_tools in parsed bundle: %+v", b.SharedMCPs)
	}
}
