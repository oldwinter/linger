package activitysummary

import (
	"strings"
	"testing"
	"unicode/utf8"
)

func TestCleanSummaryRejectsGenericAndStripsFormatting(t *testing.T) {
	genericInputs := []string{
		"",
		"a",
		"Ran tools",
		"ran tools.",
		"Tool calls",
		"3 tool calls",
		"Other steps",
		"Multiple steps",
		"Activity updates",
		"Background activity",
		"Working",
		"Processing",
		"\u5de5\u5177\u8c03\u7528",
		"\u5176\u4ed6\u6b65\u9aa4",
		"\u6267\u884c\u5de5\u5177",
		"3 \u9879\u8fdb\u5c55",
		"\u5904\u7406\u4e2d",
		"**Ran tools!**",
		"\"Other steps.\"",
	}
	for _, raw := range genericInputs {
		if got := CleanSummary(raw); got != "" {
			t.Errorf("CleanSummary(%q) = %q, want empty", raw, got)
		}
	}

	cases := []struct {
		raw  string
		want string
	}{
		{
			raw:  "  **Checked** `login.ts` timeout and updated test config.  ",
			want: "Checked login.ts timeout and updated test config",
		},
		{
			raw:  "<b>Verified</b> [auth handler](https://example.com/a) retry behavior!",
			want: "Verified auth handler retry behavior",
		},
		{
			raw:  "- \u201c\u6838\u67e5\u767b\u5f55\u8d85\u65f6\u539f\u56e0\u5e76\u66f4\u65b0\u6d4b\u8bd5\u914d\u7f6e\u3002\u201d",
			want: "\u6838\u67e5\u767b\u5f55\u8d85\u65f6\u539f\u56e0\u5e76\u66f4\u65b0\u6d4b\u8bd5\u914d\u7f6e",
		},
		{
			raw:  "Line one\nline two\tline three",
			want: "Line one line two line three",
		},
	}
	for _, tc := range cases {
		if got := CleanSummary(tc.raw); got != tc.want {
			t.Errorf("CleanSummary(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}

	// Truncates cleanly to 80 runes without splitting multibyte UTF-8 characters.
	longText := strings.Repeat("\u6d4b", 100)
	truncated := CleanSummary(longText)
	if utf8.RuneCountInString(truncated) != MaxSummaryRunes {
		t.Fatalf("expected %d runes, got %d", MaxSummaryRunes, utf8.RuneCountInString(truncated))
	}
	if !utf8.ValidString(truncated) {
		t.Fatalf("truncated string is not valid UTF-8")
	}
}

func TestNormalizeToolNameAndKeyArgMinimalDisclosure(t *testing.T) {
	if got := NormalizeToolName("default_api:read_file"); got != "read_file" {
		t.Fatalf("NormalizeToolName default_api = %q", got)
	}
	if got := NormalizeToolName("functions.search_docs"); got != "search_docs" {
		t.Fatalf("NormalizeToolName functions = %q", got)
	}
	if got := NormalizeToolName("mcp_tools_list_prs"); got != "list_prs" {
		t.Fatalf("NormalizeToolName mcp_tools = %q", got)
	}
	if got := NormalizeToolName("mcp__github__create_pull_request"); got != "create_pull_request" {
		t.Fatalf("NormalizeToolName mcp__ = %q", got)
	}

	if got := KeyArg("/Users/alice/secret-repo/apps/web/config.ts"); got != "config.ts" {
		t.Fatalf("KeyArg unix path = %q, want config.ts", got)
	}
	if got := KeyArg(`C:\Users\alice\repo\settings.json`); got != "settings.json" {
		t.Fatalf("KeyArg windows path = %q, want settings.json", got)
	}
	if got := KeyArg("https://api.example.com/v1/private?token=ghp_1234567890abcdef1234567890"); got != "api.example.com" {
		t.Fatalf("KeyArg URL = %q, want api.example.com", got)
	}

	longArg := strings.Repeat("a", 150)
	if got := KeyArg(longArg); utf8.RuneCountInString(got) != MaxKeyArgRunes {
		t.Fatalf("KeyArg truncation len=%d, want %d", utf8.RuneCountInString(got), MaxKeyArgRunes)
	}
}

func TestBuildPromptEnforcesEntryAndCharacterBudgets(t *testing.T) {
	entries := make([]Entry, 0, 32)
	for i := range 32 {
		entries = append(entries, Entry{
			ID:      "e-" + string(rune('a'+i%26)),
			Kind:    "agent_progress",
			Actor:   "Scout",
			Action:  "default_api:read_file",
			Target:  "/private/dir/auth.go",
			Subject: "Inspecting token Bearer supersecret1234567890 and sk-live-secret9876543210 in auth flow " + strings.Repeat("x", 180),
		})
	}
	instructions, prompt := BuildPrompt(entries)
	if instructions == "" || prompt == "" {
		t.Fatal("expected non-empty instructions and prompt")
	}
	if strings.Contains(prompt, "supersecret1234567890") || strings.Contains(prompt, "sk-live-secret9876543210") {
		t.Fatalf("prompt leaked inline secret: %s", prompt)
	}
	if strings.Contains(prompt, "/private/dir/") {
		t.Fatalf("prompt leaked full directory path: %s", prompt)
	}
	if !strings.Contains(prompt, "8 middle steps omitted") {
		t.Fatalf("expected omission marker for 32 entries, got: %s", prompt)
	}
}
