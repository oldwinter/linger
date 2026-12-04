package botimport

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func writeFixtureFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", path, err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func TestDiscoverAndPreviewFindsOpenClawHermesAndOrcaFixtures(t *testing.T) {
	home := t.TempDir()

	// OpenClaw (.openclaw and .moltbot)
	writeFixtureFile(t, filepath.Join(home, ".openclaw", "agents", "release-bot", "SOUL.md"), "You help coordinate releases safely.\n")
	writeFixtureFile(t, filepath.Join(home, ".openclaw", "agents", "release-bot", "MEMORY.md"), "- Always check migration numbering.\n")
	writeFixtureFile(t, filepath.Join(home, ".openclaw", "agents", "release-bot", "skills", "changelog", "SKILL.md"), "# Changelog helper\nSummarize merged PRs.\n")
	writeFixtureFile(t, filepath.Join(home, ".moltbot", "SOUL.md"), "You are Molt helper.\n")

	// Hermes (.hermes/profiles/triage)
	writeFixtureFile(t, filepath.Join(home, ".hermes", "profiles", "triage", "SOUL.md"), "You triage support issues.\n")
	writeFixtureFile(t, filepath.Join(home, ".hermes", "profiles", "triage", "profile.json"), `{"name":"Hermes Triage","description":"Triages incoming tickets."}`)

	// Orca (.orca/bots/pr-helper)
	writeFixtureFile(t, filepath.Join(home, ".orca", "bots", "pr-helper", "bot.json"), `{"name":"PR Helper","description":"Reviews pull requests."}`)
	writeFixtureFile(t, filepath.Join(home, ".orca", "bots", "pr-helper", "SOUL.md"), "Review PRs for security and correctness.\n")
	writeFixtureFile(t, filepath.Join(home, ".orca", "bots", "pr-helper", "MEMORY.md"), "- Never approve without checking tests.\n")
	writeFixtureFile(t, filepath.Join(home, ".orca", "bots", "pr-helper", "memory", "repo.md"), "- Main branch requires green CI.\n")

	preview, err := DiscoverAndPreview(PreviewOptions{HomeDir: home})
	if err != nil {
		t.Fatalf("DiscoverAndPreview = %v", err)
	}
	if len(preview.Candidates) != 4 {
		t.Fatalf("candidates = %d, want 4: %+v", len(preview.Candidates), preview.Candidates)
	}
	sources := map[SourceKind]int{}
	for _, candidate := range preview.Candidates {
		sources[candidate.Source]++
		if candidate.TotalChars == 0 || candidate.CompiledInstructions == "" {
			t.Fatalf("candidate %+v missing content", candidate)
		}
	}
	if sources[SourceOpenClaw] != 2 || sources[SourceHermes] != 1 || sources[SourceOrca] != 1 {
		t.Fatalf("unexpected source counts: %+v", sources)
	}
}

func TestHardDenySensitiveFilesAndSymlinkEscapes(t *testing.T) {
	home := t.TempDir()
	botDir := filepath.Join(home, ".orca", "bots", "sec-bot")
	writeFixtureFile(t, filepath.Join(botDir, "SOUL.md"), "Safe instructions only.\n")

	// Plant forbidden files and directories inside the Bot directory.
	fakeOpenAI := "sk" + "-proj-supersecretvalue1234567890"
	fakeGitHub := "ghp" + "_123456789012345678901234567890"
	pemBegin := "-----BEGIN " + "RSA PRIVATE KEY-----"
	pemEnd := "-----END " + "RSA PRIVATE KEY-----"
	secretPayloads := map[string]string{
		".env":                            "OPENAI_API_KEY=" + fakeOpenAI,
		".env.local":                      "TOKEN=" + fakeGitHub,
		"my_secret_notes.md":              "TOP_SECRET_MARKER_1",
		"oauth_token.md":                  "TOP_SECRET_MARKER_2",
		"api_key.md":                      "TOP_SECRET_MARKER_3",
		"auth.json":                       `{"token":"TOP_SECRET_MARKER_4"}`,
		"credentials.json":                `{"client_secret":"TOP_SECRET_MARKER_5"}`,
		"id_rsa":                          pemBegin + "\nTOP_SECRET_MARKER_6\n" + pemEnd,
		"state.sqlite":                    "SQLite format 3\x00TOP_SECRET_MARKER_7",
		"history.db":                      "TOP_SECRET_MARKER_8",
		"bot-tools.json":                  `{"headers":{"Authorization":"Bearer TOP_SECRET_MARKER_9"}}`,
		"credentials/provider.md":         "TOP_SECRET_MARKER_10",
		".git/config":                     "TOP_SECRET_MARKER_11",
		"skills/my-secret-skill/SKILL.md": "TOP_SECRET_MARKER_12",
	}
	for rel, body := range secretPayloads {
		writeFixtureFile(t, filepath.Join(botDir, filepath.FromSlash(rel)), body)
	}

	// Plant symlink escape pointing outside the Bot root (skip only if OS denies symlinks).
	outsideFile := filepath.Join(home, "outside-private.md")
	writeFixtureFile(t, outsideFile, "OUTSIDE_ESCAPE_SECRET_MARKER")
	symlinkCreated := false
	if err := os.Symlink(outsideFile, filepath.Join(botDir, "MEMORY.md")); err == nil {
		symlinkCreated = true
	} else if runtime.GOOS != "windows" {
		t.Fatalf("create escape symlink: %v", err)
	}

	// Plant internal symlink pointing from allowed filename to .env.
	if err := os.Symlink(filepath.Join(botDir, ".env"), filepath.Join(botDir, "AGENTS.md")); err != nil && runtime.GOOS != "windows" {
		t.Fatalf("create internal secret symlink: %v", err)
	}

	preview, err := DiscoverAndPreview(PreviewOptions{
		HomeDir: home,
		Sources: []SourceKind{SourceOrca},
	})
	if err != nil {
		t.Fatalf("DiscoverAndPreview = %v", err)
	}
	if len(preview.Candidates) != 1 {
		t.Fatalf("candidates = %d, want 1", len(preview.Candidates))
	}
	candidate := preview.Candidates[0]
	if len(candidate.Files) != 1 || candidate.Files[0].RelativePath != "SOUL.md" {
		t.Fatalf("expected only SOUL.md to be read, got files: %+v", candidate.Files)
	}
	if len(candidate.SkippedSensitiveFiles) < 10 {
		t.Fatalf("expected sensitive files to be recorded as blocked, got %v", candidate.SkippedSensitiveFiles)
	}
	if strings.Contains(candidate.CompiledInstructions, "TOP_SECRET_MARKER") ||
		strings.Contains(candidate.MemorySeed, "OUTSIDE_ESCAPE_SECRET_MARKER") ||
		strings.Contains(candidate.CompiledInstructions, "OUTSIDE_ESCAPE_SECRET_MARKER") {
		t.Fatalf("sensitive or escaped content leaked into candidate: %+v", candidate)
	}
	if symlinkCreated {
		if _, err := SafeReadWithinRoot(botDir, filepath.Join(botDir, "MEMORY.md"), MaxImportedFileBytes); !errors.Is(err, ErrSymlinkEscapeBlocked) {
			t.Fatalf("SafeReadWithinRoot on escaping symlink = %v, want ErrSymlinkEscapeBlocked", err)
		}
		if _, err := SafeReadWithinRoot(botDir, filepath.Join(botDir, "AGENTS.md"), MaxImportedFileBytes); !errors.Is(err, ErrSensitivePathBlocked) {
			t.Fatalf("SafeReadWithinRoot on symlink to .env = %v, want ErrSensitivePathBlocked", err)
		}
	}
}

func TestSecretPatternScanningAndRedaction(t *testing.T) {
	home := t.TempDir()
	botDir := filepath.Join(home, ".hermes", "profiles", "leaky")
	fakeOpenAI := "sk" + "-proj-AbCdEfGhIjKlMnOpQrStUvWx1234"
	fakeAnthropic := "sk" + "-ant-api03-AbCdEfGhIjKlMnOpQrStUv"
	fakeGitHub := "ghp" + "_1234567890abcdefghij1234567890"
	fakeSlackBot := "xox" + "b-1234567890-abcdef123456"
	fakeSlackCfg := "xox" + "e-1-abcdef1234567890"
	pemBegin := "-----BEGIN " + "PRIVATE KEY-----"
	pemEnd := "-----END " + "PRIVATE KEY-----"
	leakyText := strings.Join([]string{
		"Use OpenAI key " + fakeOpenAI,
		"Use Anthropic key " + fakeAnthropic,
		"GitHub token " + fakeGitHub,
		"Slack bot " + fakeSlackBot,
		"Slack config " + fakeSlackCfg,
		"Header: Bearer super_secret_bearer_token_123456",
		pemBegin,
		"MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIB",
		pemEnd,
		"api_key=my_inline_secret_value_9999",
	}, "\n")
	writeFixtureFile(t, filepath.Join(botDir, "SOUL.md"), leakyText)

	preview, err := DiscoverAndPreview(PreviewOptions{
		HomeDir: home,
		Sources: []SourceKind{SourceHermes},
	})
	if err != nil {
		t.Fatalf("DiscoverAndPreview = %v", err)
	}
	if len(preview.Candidates) != 1 {
		t.Fatalf("candidates = %d, want 1", len(preview.Candidates))
	}
	candidate := preview.Candidates[0]
	if candidate.TotalRedactions < 7 {
		t.Fatalf("TotalRedactions = %d, want >= 7", candidate.TotalRedactions)
	}
	for _, forbidden := range []string{
		fakeOpenAI[:12],
		fakeAnthropic[:12],
		fakeGitHub[:14],
		fakeSlackBot[:14],
		fakeSlackCfg[:13],
		"super_secret_bearer_token_123456",
		"MIIEvQIBADAN",
		"my_inline_secret_value_9999",
	} {
		if strings.Contains(candidate.CompiledInstructions, forbidden) {
			t.Fatalf("raw secret %q leaked into compiled instructions:\n%s", forbidden, candidate.CompiledInstructions)
		}
	}
	if !strings.Contains(candidate.CompiledInstructions, "[REDACTED:") {
		t.Fatalf("expected [REDACTED:...] markers in compiled instructions")
	}
}

func TestApplyImportRequiresExplicitConfirmationAndSupportsIncrementalMerge(t *testing.T) {
	home := t.TempDir()
	botDir := filepath.Join(home, ".openclaw", "agents", "planner")
	writeFixtureFile(t, filepath.Join(botDir, "SOUL.md"), "Plan milestones clearly.\n")
	writeFixtureFile(t, filepath.Join(botDir, "MEMORY.md"), "- Shared rule.\n- Imported new rule.\n")

	preview, err := DiscoverAndPreview(PreviewOptions{
		HomeDir: home,
		Sources: []SourceKind{SourceOpenClaw},
	})
	if err != nil || len(preview.Candidates) != 1 {
		t.Fatalf("preview = %+v, err = %v", preview, err)
	}
	candidate := preview.Candidates[0]

	// Unconfirmed apply must fail closed.
	if _, err := ApplyImport(ApplyOptions{
		Preview:     preview,
		CandidateID: candidate.ID,
		Confirm:     false,
	}); !errors.Is(err, ErrConfirmationRequired) {
		t.Fatalf("unconfirmed ApplyImport = %v, want ErrConfirmationRequired", err)
	}

	// Confirmed create.
	created, err := ApplyImport(ApplyOptions{
		Preview:     preview,
		CandidateID: candidate.ID,
		Confirm:     true,
	})
	if err != nil {
		t.Fatalf("confirmed create ApplyImport = %v", err)
	}
	if created.Action != "create" || !strings.Contains(created.Instructions, "Plan milestones clearly.") {
		t.Fatalf("created = %+v", created)
	}

	// Confirmed incremental update preserves existing local Linger memory lines.
	updated, err := ApplyImport(ApplyOptions{
		Preview:     preview,
		CandidateID: candidate.ID,
		Confirm:     true,
		Existing: &ExistingAgentState{
			ActorID:      "actor_existing",
			Name:         "My Custom Planner",
			Instructions: "Old instructions.",
			Memory:       "## Local\n\n- Shared rule.\n- Local Linger only rule.\n",
		},
	})
	if err != nil {
		t.Fatalf("confirmed update ApplyImport = %v", err)
	}
	if updated.Action != "update" || updated.Name != "My Custom Planner" {
		t.Fatalf("updated = %+v", updated)
	}
	if !strings.Contains(updated.Memory, "- Local Linger only rule.") || !strings.Contains(updated.Memory, "- Imported new rule.") {
		t.Fatalf("incremental memory merge failed:\n%s", updated.Memory)
	}
}

func TestDiscoverBlocksSymlinkedFrameworkRootAndContainerEscape(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privilege on Windows")
	}
	home := t.TempDir()
	outside := t.TempDir()
	writeFixtureFile(t, filepath.Join(outside, "agents", "escaped", "SOUL.md"), "ESCAPED_OUTSIDE_SECRET")
	writeFixtureFile(t, filepath.Join(outside, "escaped-profile", "SOUL.md"), "ESCAPED_PROFILE_SECRET")

	// Symlink ~/.openclaw to an outside directory.
	if err := os.Symlink(outside, filepath.Join(home, ".openclaw")); err != nil {
		t.Fatalf("symlink framework root: %v", err)
	}
	// Symlink ~/.hermes/profiles to an outside directory.
	if err := os.MkdirAll(filepath.Join(home, ".hermes"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(home, ".hermes", "profiles")); err != nil {
		t.Fatalf("symlink profiles dir: %v", err)
	}

	preview, err := DiscoverAndPreview(PreviewOptions{HomeDir: home})
	if err != nil {
		t.Fatalf("DiscoverAndPreview = %v", err)
	}
	if len(preview.Candidates) != 0 {
		t.Fatalf("expected 0 candidates from escaped symlinks, got %+v", preview.Candidates)
	}
}

func TestRedactSecretsCoversPrefixedEnvJSONURLsPGPAndHyphenTokens(t *testing.T) {
	stripeLive := "sk" + "_live_1234567890abcdef1234"
	webhookSec := "wh" + "sec_1234567890abcdef1234"
	gitlabTok := "gl" + "pat-AbCdEfGhIjKlMnOpQrSt"
	googleHyphen := "AI" + "zaSyAbCdEfGhIjKlMnOpQrStUvWxYz123456-"
	pgpBegin := "-----BEGIN " + "PGP PRIVATE KEY BLOCK-----"
	pgpEnd := "-----END " + "PGP PRIVATE KEY BLOCK-----"
	unclosedBegin := "-----BEGIN " + "EC PRIVATE KEY-----"

	input := strings.Join([]string{
		"OPENAI_API_KEY=my_super_secret_env_value",
		"DB_PASSWORD=my_db_password_9999",
		`{"password": "json_secret_value_1234"}`,
		"postgres://admin:super_pg_pass@db.internal:5432/prod",
		"Authorization: Basic dXNlcjpzdXBlcnNlY3JldA==",
		"Stripe: " + stripeLive + " and " + webhookSec,
		"GitLab: " + gitlabTok,
		"Google: " + googleHyphen,
		pgpBegin + "\nmQENBFsecretbody12345678\n" + pgpEnd,
		unclosedBegin + "\nMHcCAQEEIPrettyLongBase64PrivateKeyBody1234567890",
	}, "\n")

	res := RedactSecrets(input)
	for _, secret := range []string{
		"my_super_secret_env_value",
		"my_db_password_9999",
		"json_secret_value_1234",
		"super_pg_pass",
		"dXNlcjpzdXBlcnNlY3JldA==",
		stripeLive,
		webhookSec,
		gitlabTok,
		googleHyphen,
		"mQENBFsecretbody12345678",
		"MHcCAQEEIPrettyLongBase64PrivateKeyBody1234567890",
	} {
		if strings.Contains(res.Text, secret) {
			t.Errorf("secret %q leaked after RedactSecrets:\n%s", secret, res.Text)
		}
	}
}
