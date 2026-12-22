package localmodels

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestSanitizeByokDisplayName(t *testing.T) {
	if got := SanitizeByokDisplayName("  My DeepSeek V3 \n\t "); got != "My DeepSeek V3" {
		t.Fatalf("SanitizeByokDisplayName = %q, want %q", got, "My DeepSeek V3")
	}
	if got := SanitizeByokDisplayName("   \r\n "); got != "" {
		t.Fatalf("whitespace-only display name = %q, want empty", got)
	}
	longUnicode := strings.Repeat("\u6a21", 80)
	got := SanitizeByokDisplayName(longUnicode)
	if len([]rune(got)) != MaxByokDisplayNameRunes {
		t.Fatalf("capped rune len = %d, want %d", len([]rune(got)), MaxByokDisplayNameRunes)
	}
}

func TestSaveLoadAndAttachByokAliasIsolationAndCompat(t *testing.T) {
	stateDir := t.TempDir()
	creds := ByokCredentials{
		Protocol: "openai-chat",
		BaseURL:  "https://relay.example.com",
		Path:     "/v1",
		Endpoint: "/chat/completions",
		APIKey:   "sk-secret-key-do-not-expose",
		ModelID:  "deepseek-ai/DeepSeek-V3-0324",
	}

	// Backward compat: when byok-alias.json is absent, returns empty & falls back to ModelID.
	if got := LoadByokAlias(stateDir, &creds); got != "" {
		t.Fatalf("absent alias = %q, want empty", got)
	}
	if got := ByokDisplayLabel(stateDir, &creds); got != creds.ModelID {
		t.Fatalf("fallback label = %q, want %q", got, creds.ModelID)
	}

	// Save alias with surrounding whitespace & verify 0600 permissions + no secret stored.
	if err := SaveByokAlias(stateDir, creds, "  Team Primary DeepSeek V3  "); err != nil {
		t.Fatalf("SaveByokAlias: %v", err)
	}
	aliasPath := filepath.Join(stateDir, byokAliasFileName)
	raw, err := os.ReadFile(aliasPath)
	if err != nil {
		t.Fatalf("read alias file: %v", err)
	}
	if strings.Contains(string(raw), creds.APIKey) {
		t.Fatalf("alias file leaked API key: %s", string(raw))
	}
	if runtime.GOOS != "windows" {
		info, _ := os.Stat(aliasPath)
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Fatalf("alias file perm = %04o, want 0600", perm)
		}
	}

	// Matching credentials resolve the alias, while real ModelID remains untouched.
	summary := AttachByokDisplayName(stateDir, &creds, ByokSummaryFrom(&creds))
	if summary.DisplayName != "Team Primary DeepSeek V3" {
		t.Fatalf("summary.DisplayName = %q, want %q", summary.DisplayName, "Team Primary DeepSeek V3")
	}
	if summary.ModelID != creds.ModelID {
		t.Fatalf("summary.ModelID mutated to %q, must remain real model id %q", summary.ModelID, creds.ModelID)
	}

	// Changing ModelID or BaseURL must NOT inherit stale alias.
	differentModel := creds
	differentModel.ModelID = "openai/gpt-4.1"
	if got := LoadByokAlias(stateDir, &differentModel); got != "" {
		t.Fatalf("stale alias bled onto different model: %q", got)
	}

	// Clearing with empty/whitespace removes alias file cleanly.
	if err := SaveByokAlias(stateDir, creds, "   "); err != nil {
		t.Fatalf("clear alias: %v", err)
	}
	if got := LoadByokAlias(stateDir, &creds); got != "" {
		t.Fatalf("cleared alias = %q, want empty", got)
	}
}
