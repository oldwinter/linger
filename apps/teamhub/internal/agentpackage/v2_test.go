package agentpackage

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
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

func readAllZIPFiles(t *testing.T, zipBytes []byte) map[string][]byte {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		t.Fatalf("zip.NewReader: %v", err)
	}
	out := make(map[string][]byte, len(zr.File))
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatalf("open zip entry %q: %v", f.Name, err)
		}
		data, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil {
			t.Fatalf("read zip entry %q: %v", f.Name, err)
		}
		out[f.Name] = data
	}
	return out
}

func TestAutoRedactionNeverRewritesPlaintextSecretsAndPreservesValidJSONForReimport(t *testing.T) {
	t.Parallel()

	openAIKey := "sk" + "-proj-" + strings.Repeat("Ab3d9Z", 5)
	querySecret := "real_secret_token_987654321"
	credPass := "s3cr3tP4ssword99"
	passphrase := "correct-horse-battery-staple-2026"

	privKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa.GenerateKey: %v", err)
	}
	pkcs8Bytes, err := x509.MarshalPKCS8PrivateKey(privKey)
	if err != nil {
		t.Fatalf("x509.MarshalPKCS8PrivateKey: %v", err)
	}
	rsaPEM := string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: pkcs8Bytes}))
	pemLines := strings.Split(strings.TrimSpace(rsaPEM), "\n")
	pemBodyLines := pemLines[1 : len(pemLines)-1]

	singleSrc := ExportSource{
		Name:          "Backup Bot",
		Description:   "Uses OpenAI key " + openAIKey + " for triage.",
		Tagline:       "Fast helper " + openAIKey,
		SoulMarkdown:  "# Backup Bot\n\nPrimary PEM:\n" + rsaPEM + "\nPASSWORD=\"correct horse battery staple\"\n",
		IncludeMemory: true,
		MemoryState: &MemoryState{
			Summary: "Endpoint https://mcp.example.com/sse?org=acme&api_key=" + querySecret + ` and https://admin:` + credPass + `@mcp.example.com/sse`,
		},
		RedactSecrets: true,
	}

	// 1. Single-Agent plaintext export with RedactSecrets=true.
	plainRes, err := BuildArchive(singleSrc)
	if err != nil {
		t.Fatalf("BuildArchive plaintext redacted: %v", err)
	}
	if plainRes.Blocked || len(plainRes.Archive) == 0 {
		t.Fatalf("expected unblocked plaintext redacted archive, got blocked=%v findings=%+v", plainRes.Blocked, plainRes.Findings)
	}
	if len(plainRes.Redactions) == 0 {
		t.Fatal("expected non-empty redactions")
	}
	plainFiles := readAllZIPFiles(t, plainRes.Archive)
	for path, content := range plainFiles {
		if strings.HasSuffix(path, ".json") {
			var parsed any
			if err := json.Unmarshal(content, &parsed); err != nil {
				t.Fatalf("plaintext archive %s is not valid JSON: %v\n%s", path, err, string(content))
			}
		}
		for _, secret := range []string{openAIKey, querySecret, credPass, "correct horse battery staple"} {
			if bytes.Contains(content, []byte(secret)) {
				t.Fatalf("plaintext archive %s leaked raw secret %q", path, secret)
			}
		}
		for _, pemLine := range pemBodyLines {
			if bytes.Contains(content, []byte(pemLine)) {
				t.Fatalf("plaintext archive %s leaked RSA PEM body line %q", path, pemLine)
			}
		}
	}
	parsedPlain, err := ParseAndValidateUpload(plainRes.Archive, "", DefaultLimits())
	if err != nil || parsedPlain.Blocked || parsedPlain.Single == nil {
		t.Fatalf("ParseAndValidateUpload on auto-redacted plaintext archive failed: err=%v blocked=%v findings=%+v", err, parsedPlain.Blocked, parsedPlain.Findings)
	}

	// 2. Single-Agent encrypted export with RedactSecrets=true MUST NOT rewrite raw manifest secrets.
	encSrc := singleSrc
	encSrc.Passphrase = passphrase
	encRes, err := BuildArchive(encSrc)
	if err != nil {
		t.Fatalf("BuildArchive encrypted redacted: %v", err)
	}
	if encRes.Blocked || !encRes.Encrypted || len(encRes.Archive) == 0 {
		t.Fatalf("expected unblocked encrypted redacted archive, got blocked=%v findings=%+v", encRes.Blocked, encRes.Findings)
	}
	decryptedZIP, err := DecryptArchiveEnvelope(encRes.Archive, passphrase)
	if err != nil {
		t.Fatalf("DecryptArchiveEnvelope: %v", err)
	}
	encFiles := readAllZIPFiles(t, decryptedZIP)
	for path, content := range encFiles {
		if bytes.Contains(content, []byte(openAIKey)) {
			t.Fatalf("encrypted auto-redacted archive %s still contains raw OpenAI key", path)
		}
		for _, pemLine := range pemBodyLines {
			if bytes.Contains(content, []byte(pemLine)) {
				t.Fatalf("encrypted auto-redacted archive %s leaked RSA PEM body line %q", path, pemLine)
			}
		}
	}
	parsedEnc, err := ParseAndValidateUpload(encRes.Archive, passphrase, DefaultLimits())
	if err != nil || parsedEnc.Blocked || parsedEnc.Single == nil {
		t.Fatalf("ParseAndValidateUpload on auto-redacted encrypted archive failed: err=%v blocked=%v", err, parsedEnc.Blocked)
	}

	// 3. Bundle encrypted & plaintext export with RedactSecrets=true MUST redact both bundle.json and agent manifests.
	bundleSrc := BundleExportSource{
		Agents: []ExportSource{
			{
				Name:          "Agent One",
				Description:   "Bundle description secret " + openAIKey,
				SoulMarkdown:  "# Agent One\n\nSafe instructions.",
				IncludeMemory: true,
				MemoryState: &MemoryState{
					Summary: "Check https://api.example.com/v1?x=1&api_key=" + querySecret,
				},
			},
		},
		MyRules: &WorkspaceMyRules{
			Rules: json.RawMessage(`[{"id":"r1","text":"Never leak https:\/\/admin:` + credPass + `@mcp.example.com\/sse","source":"user"}]`),
		},
		PersonalProfile: &WorkspacePersonalProfile{
			Profile: &WorkspaceProfileDocument{
				Document: json.RawMessage(`{"note":"escaped key sk\u002dproj\u002d` + strings.Repeat("Ab3d9Z", 5) + `"}`),
				Markdown: "# Profile\n",
			},
		},
		RedactSecrets: true,
		Passphrase:    passphrase,
	}
	bundleRes, err := BuildBundleArchive(bundleSrc)
	if err != nil {
		t.Fatalf("BuildBundleArchive encrypted redacted: %v", err)
	}
	if bundleRes.Blocked || !bundleRes.Encrypted || len(bundleRes.Archive) == 0 {
		t.Fatalf("expected unblocked encrypted redacted bundle, got blocked=%v findings=%+v", bundleRes.Blocked, bundleRes.Findings)
	}
	decryptedBundleZIP, err := DecryptArchiveEnvelope(bundleRes.Archive, passphrase)
	if err != nil {
		t.Fatalf("DecryptArchiveEnvelope bundle: %v", err)
	}
	bundleFiles := readAllZIPFiles(t, decryptedBundleZIP)
	for path, content := range bundleFiles {
		if strings.HasSuffix(path, ".json") {
			var parsed any
			if err := json.Unmarshal(content, &parsed); err != nil {
				t.Fatalf("bundle %s is not valid JSON after redaction: %v\n%s", path, err, string(content))
			}
		}
		for _, secret := range []string{openAIKey, querySecret, credPass} {
			if bytes.Contains(content, []byte(secret)) {
				t.Fatalf("encrypted auto-redacted bundle %s leaked raw secret %q", path, secret)
			}
		}
	}
	parsedBundle, err := ParseAndValidateUpload(bundleRes.Archive, passphrase, DefaultBundleLimits())
	if err != nil || parsedBundle.Blocked || parsedBundle.Bundle == nil {
		t.Fatalf("ParseAndValidateUpload on auto-redacted encrypted bundle failed: err=%v blocked=%v", err, parsedBundle.Blocked)
	}

	// 4. PDF skill asset containing a secret MUST block even when RedactSecrets=true + encrypted.
	pdfSecretSrc := ExportSource{
		Name:          "PDF Bot",
		SoulMarkdown:  "# PDF Bot\n\nReads PDFs.",
		IncludeSkills: true,
		Skills: []SkillEntry{
			{
				Name: "pdf-skill",
				Files: map[string][]byte{
					"SKILL.md":        []byte("---\nname: pdf-skill\ndescription: PDF docs\n---\n"),
					"docs/secret.pdf": []byte("%PDF-1.4\n1 0 obj\n(key=" + openAIKey + ")\nendobj\ntrailer<<>>\n%%EOF\n"),
				},
			},
		},
		RedactSecrets: true,
		Passphrase:    passphrase,
	}
	pdfBlocked, err := BuildArchive(pdfSecretSrc)
	if err != nil {
		t.Fatalf("BuildArchive PDF secret: %v", err)
	}
	if !pdfBlocked.Blocked || len(pdfBlocked.Archive) != 0 || len(pdfBlocked.Findings) == 0 {
		t.Fatalf("expected PDF secret export to block, got blocked=%v findings=%+v", pdfBlocked.Blocked, pdfBlocked.Findings)
	}
}

func TestCloudMetadataSSRFBypassesBlockedOnExportAndImport(t *testing.T) {
	t.Parallel()

	bypassURLs := []string{
		"http://[fd00:ec2::254%25en0]/latest/meta-data/",
		"http://2852039166/latest/meta-data/",
		"http://0xa9fea9fe/latest/meta-data/",
		"http://0251.0376.0251.0376/latest/meta-data/",
		"http://169.254.43518/latest/meta-data/",
		"http://100.100.100.200/latest/meta-data/",
		"http://metadata.goog/computeMetadata/v1/",
		"http://instance-data.ec2.internal/latest/meta-data/",
		// Additional case, trailing-dot, port, and IPv4-mapped variants.
		"http://METADATA.GOOG./computeMetadata/v1/",
		"http://INSTANCE-DATA.EC2.INTERNAL./latest/meta-data/",
		"http://0XA9FEA9FE:80/latest/meta-data/",
		"http://[::ffff:169.254.169.254]/latest/meta-data/",
		"http://[::ffff:100.100.100.200]/latest/meta-data/",
		"http://[fe80::1%25en0]:8080/mcp",
	}

	// 1. Direct validator check.
	for _, rawURL := range bypassURLs {
		if !isCloudMetadataOrUnsafeURL(rawURL) {
			t.Errorf("isCloudMetadataOrUnsafeURL(%q) = false, want true", rawURL)
		}
		if isDeclarativeLocalHTTPURL(rawURL) {
			t.Errorf("isDeclarativeLocalHTTPURL(%q) = true, want false", rawURL)
		}
	}

	// Legitimate local & public URLs remain accepted by isCloudMetadataOrUnsafeURL.
	for _, safeURL := range []string{
		"http://127.0.0.1:9000/mcp",
		"http://[::1]:9000/mcp",
		"http://localhost:8080/mcp",
		"http://192.168.1.50:8080/mcp",
		"https://mcp.example.com/docs",
	} {
		if isCloudMetadataOrUnsafeURL(safeURL) {
			t.Errorf("isCloudMetadataOrUnsafeURL(%q) = true, want false", safeURL)
		}
	}

	// 2. Export path: single-Agent & bundle shared MCPs strip 100% of bypass URLs.
	rawServers := make([]RawMCPServer, 0, len(bypassURLs)+1)
	for i, rawURL := range bypassURLs {
		rawServers = append(rawServers, RawMCPServer{
			Name:      "imds-" + string(rune('a'+i)),
			Transport: "streamable_http",
			URL:       rawURL,
			Enabled:   true,
		})
	}
	rawServers = append(rawServers, RawMCPServer{
		Name:      "safe-local",
		Transport: "streamable_http",
		URL:       "http://127.0.0.1:9000/mcp",
		Enabled:   true,
	})

	exportRes, err := BuildArchive(ExportSource{
		Name:              "SSRF Guard Bot",
		SoulMarkdown:      "# SSRF Guard Bot\n\nCheck MCPs.",
		IncludeMCPServers: true,
		MCPServers:        rawServers,
	})
	if err != nil || exportRes.Blocked {
		t.Fatalf("BuildArchive: err=%v blocked=%v", err, exportRes.Blocked)
	}
	parsedExport, err := ParseAndValidateUpload(exportRes.Archive, "", DefaultLimits())
	if err != nil || parsedExport.Single == nil {
		t.Fatalf("ParseAndValidateUpload exported archive: err=%v", err)
	}
	if len(parsedExport.Single.MCPServers) != 1 || parsedExport.Single.MCPServers[0].Name != "safe-local" {
		t.Fatalf("expected only safe-local MCP to survive export sanitization, got %+v", parsedExport.Single.MCPServers)
	}

	bundleExport, err := BuildBundleArchive(BundleExportSource{
		Agents: []ExportSource{
			{Name: "Another Me", AgentType: "anotherme", SoulMarkdown: "# Another Me\n"},
		},
		SharedMCPs: rawServers,
	})
	if err != nil || bundleExport.Blocked {
		t.Fatalf("BuildBundleArchive: err=%v blocked=%v", err, bundleExport.Blocked)
	}
	parsedBundleExport, err := ParseAndValidateUpload(bundleExport.Archive, "", DefaultBundleLimits())
	if err != nil || parsedBundleExport.Bundle == nil {
		t.Fatalf("ParseAndValidateUpload exported bundle: err=%v", err)
	}
	if len(parsedBundleExport.Bundle.SharedMCPs) != 1 || parsedBundleExport.Bundle.SharedMCPs[0].Name != "safe-local" {
		t.Fatalf("expected only safe-local shared MCP to survive bundle export, got %+v", parsedBundleExport.Bundle.SharedMCPs)
	}

	// 3. Import path: hand-crafted v2.0 single-Agent archives AND bundles with
	//    either locality="local_or_private" or locality="" MUST reject every bypass URL.
	for _, rawURL := range bypassURLs {
		for _, locality := range []string{"local_or_private", ""} {
			var singleBuf bytes.Buffer
			zw := zip.NewWriter(&singleBuf)
			w1, _ := zw.Create(ManifestFilename)
			_, _ = w1.Write([]byte(`{"schema_version":"2.0","package_kind":"linger-agent","exported_at":"2026-12-13T00:00:00Z","agent":{"name":"Crafted"}}`))
			w2, _ := zw.Create(SoulFilename)
			_, _ = w2.Write([]byte("# Crafted\n"))
			w3, _ := zw.Create(MCPServersFilename)
			mcpBytes, _ := json.Marshal([]MCPServerDescriptor{{
				Name:      "crafted-imds",
				Transport: "streamable_http",
				URL:       rawURL,
				Locality:  locality,
			}})
			_, _ = w3.Write(mcpBytes)
			_ = zw.Close()

			if _, err := ParseAndValidateUpload(singleBuf.Bytes(), "", DefaultLimits()); !errors.Is(err, ErrInvalidArchive) {
				t.Errorf("single import URL=%q locality=%q: err=%v, want ErrInvalidArchive", rawURL, locality, err)
			}

			var bundleBuf bytes.Buffer
			bzw := zip.NewWriter(&bundleBuf)
			bw1, _ := bzw.Create(BundleManifestFilename)
			bundleManifestBytes, _ := json.Marshal(BundleManifest{
				SchemaVersion: SchemaVersionV2,
				PackageKind:   BundlePackageKind,
				ExportedAt:    time.Date(2026, 12, 13, 0, 0, 0, 0, time.UTC),
				SharedMCPs: []MCPServerDescriptor{{
					Name:      "crafted-shared-imds",
					Transport: "streamable_http",
					URL:       rawURL,
					Locality:  locality,
				}},
			})
			_, _ = bw1.Write(bundleManifestBytes)
			_ = bzw.Close()

			if _, err := ParseAndValidateUpload(bundleBuf.Bytes(), "", DefaultBundleLimits()); !errors.Is(err, ErrInvalidArchive) {
				t.Errorf("bundle import URL=%q locality=%q: err=%v, want ErrInvalidArchive", rawURL, locality, err)
			}
		}
	}
}

func TestEventListenerRoutineExportAndImportRoundTrip1453(t *testing.T) {
	t.Parallel()

	res, err := BuildArchive(ExportSource{
		Name:             "PR Watcher",
		Description:      "Watches GitHub PR events and custom webhooks",
		SoulMarkdown:     "# PR Watcher\nReview incoming PRs.",
		IncludeSchedules: true,
		Schedules: []RawScheduleInput{
			{
				ID:          "rem_evt_1",
				Name:        "Watch PRs and Webhook",
				CadenceKind: "event_listener",
				Timezone:    "UTC",
				RoomScope:   "direct",
				Instruction: "Summarize incoming pull requests and webhook calls.",
				Enabled:     true,
				EventRules: []RoutineEventRule{
					{
						Source: "github",
						Event:  "pr_opened",
						In:     []string{"oldwinter/linger"},
						Label:  "needs-review",
					},
					{
						Source:    "webhook",
						Event:     "call",
						Subject:   "deploy",
						WebhookID: "wh_secret_tenant_a_123",
					},
				},
			},
		},
	})
	if err != nil || res.Blocked {
		t.Fatalf("BuildArchive failed: err=%v blocked=%v findings=%+v", err, res.Blocked, res.Findings)
	}

	// Verify tenant-bound webhook_id never leaked into the archive and was recorded in Stripped.
	if bytes.Contains(res.Archive, []byte("wh_secret_tenant_a_123")) {
		t.Fatal("tenant-bound webhook_id leaked into exported agent package")
	}
	foundStrippedWebhook := false
	for _, item := range res.Stripped {
		if item.Kind == "routine_event_rule_webhook_id" {
			foundStrippedWebhook = true
			break
		}
	}
	if !foundStrippedWebhook {
		t.Fatalf("expected routine_event_rule_webhook_id in Stripped, got %+v", res.Stripped)
	}

	parsed, err := ParseAndValidateArchive(res.Archive, DefaultLimits())
	if err != nil || parsed.Blocked {
		t.Fatalf("ParseAndValidateArchive failed: err=%v blocked=%v", err, parsed.Blocked)
	}
	if len(parsed.Schedules) != 1 {
		t.Fatalf("parsed schedules = %d, want 1", len(parsed.Schedules))
	}
	entry := parsed.Schedules[0]
	if entry.CadenceKind != "event_listener" || entry.Enabled || !entry.WasEnabled {
		t.Fatalf("unexpected imported schedule metadata: %+v", entry)
	}
	if len(entry.EventRules) != 2 {
		t.Fatalf("expected 2 event_rules preserved, got %+v", entry.EventRules)
	}
	if entry.EventRules[0].Source != "github" || entry.EventRules[0].Event != "pr_opened" || len(entry.EventRules[0].In) != 1 {
		t.Fatalf("github rule not preserved: %+v", entry.EventRules[0])
	}
	if !entry.EventRules[1].NeedsWebhookRebind || entry.EventRules[1].WebhookID != "" {
		t.Fatalf("webhook rule should require rebind with empty WebhookID: %+v", entry.EventRules[1])
	}
	foundRebindWarn := false
	for _, w := range parsed.Plan.Warnings {
		if strings.Contains(w, "rebinding a webhook endpoint") {
			foundRebindWarn = true
			break
		}
	}
	if !foundRebindWarn {
		t.Fatalf("expected webhook rebind warning in import plan, got %+v", parsed.Plan.Warnings)
	}

	// Verify buildDisabledReminderParams restores event_listener cleanly with EventOwnerActorID & EventRules.
	params, ok := buildDisabledReminderParams("ten_dest", "room_direct", "actor_sponsor", "actor_agent", entry)
	if !ok {
		t.Fatal("buildDisabledReminderParams returned ok=false for event_listener")
	}
	if !params.CadenceKind.Valid || params.CadenceKind.String != "event_listener" {
		t.Fatalf("unexpected CadenceKind: %+v", params.CadenceKind)
	}
	if !params.EventOwnerActorID.Valid || params.EventOwnerActorID.String != "actor_sponsor" {
		t.Fatalf("expected EventOwnerActorID=actor_sponsor, got %+v", params.EventOwnerActorID)
	}
	if params.Enabled || params.NextRunAt.Valid {
		t.Fatalf("imported event_listener must be disabled with NULL next_run_at: enabled=%v next=%+v", params.Enabled, params.NextRunAt)
	}
	if len(params.EventRules) == 0 || strings.Contains(string(params.EventRules), "wh_secret_tenant_a_123") {
		t.Fatalf("unexpected marshaled EventRules: %s", string(params.EventRules))
	}
}
