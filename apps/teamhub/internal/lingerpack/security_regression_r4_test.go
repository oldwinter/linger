package lingerpack

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestRound4OverlappingWindowsSpansCoalesced(t *testing.T) {
	// R3-1: overlapping Windows host path spans must coalesce instead of
	// dropping the second span and leaking its tail.
	cases := []struct {
		name      string
		prompt    string
		leaked    []string
		wantExact string
	}{
		{
			name:      "adjacent drive paths overlapping by 1 byte",
			prompt:    `C:\users\aC:\users\alice\.ssh\id_rsa`,
			leaked:    []string{"alice", "id_rsa", `\users\`},
			wantExact: "[REDACTED:host_path]",
		},
		{
			name:      "forward-slash then backslash overlapping drive paths",
			prompt:    `C:/users/aD:\users\bob\x`,
			leaked:    []string{"bob", `\users\`, `D:\users`, "C:/users"},
			wantExact: "[REDACTED:host_path]",
		},
		{
			name:      "file URI overlapping backslash drive path",
			prompt:    `file:///C:/users/aC:\users\alice\.ssh\id_rsa`,
			leaked:    []string{"alice", "id_rsa", "file:"},
			wantExact: "[REDACTED:host_path]",
		},
		{
			name:      "multi-segment username overlapping drive path",
			prompt:    `C:\users\aliceC:\users\bobby.tables\.ssh\id_rsa`,
			leaked:    []string{"alice", "bobby.tables", "id_rsa"},
			wantExact: "[REDACTED:host_path]",
		},
		{
			name:      "UNC path overlapping drive path",
			prompt:    `\\server\Users\aC:\users\alice\.ssh\id_rsa`,
			leaked:    []string{"server", "alice", "id_rsa"},
			wantExact: "[REDACTED:host_path]",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			res, err := Export(context.Background(), ExportRequest{
				PackID:      "r4-overlap-pack",
				Name:        "Overlap Pack",
				Description: "Tests overlapping span merging.",
				AuthorLabel: "security-qa",
				Persona: Persona{
					DisplayName:  "Overlap Auditor",
					RoleSummary:  "Checks overlapping redaction.",
					SystemPrompt: tc.prompt,
				},
				Now: time.Date(2026, 12, 27, 5, 30, 0, 0, time.UTC),
			}, nil)
			if err != nil {
				t.Fatalf("Export failed: %v", err)
			}
			if res.Pack.Persona.SystemPrompt != tc.wantExact {
				t.Fatalf("prompt = %q, want %q", res.Pack.Persona.SystemPrompt, tc.wantExact)
			}
			for _, frag := range tc.leaked {
				if strings.Contains(string(res.JSONBytes), frag) {
					t.Fatalf("leaked fragment %q in exported JSON: %s", frag, string(res.JSONBytes))
				}
			}
			report, err := Inspect(res.JSONBytes)
			if err != nil {
				t.Fatalf("Inspect: %v", err)
			}
			if !report.SafeToImport || report.ResidualSecretFindingsCount != 0 {
				t.Fatalf("Inspect unexpected report: %+v", report)
			}
			if _, err := PrepareImport(res.JSONBytes, ImportRequest{OperationID: "op-r4-overlap-" + tc.name, Confirmed: true}); err != nil {
				t.Fatalf("PrepareImport: %v", err)
			}
		})
	}

	t.Run("replaceSpans defensively merges unsorted and overlapping spans", func(t *testing.T) {
		got, count := replaceSpans("0123456789", [][2]int{{4, 8}, {2, 5}, {6, 9}}, "X")
		if got != "01X9" || count != 1 {
			t.Fatalf("replaceSpans = (%q, %d), want (%q, 1)", got, count, "01X9")
		}
	})
}

func TestRound4URLPathStrictGlueCharactersRedacted(t *testing.T) {
	// R3-2: all 12 non-path glue chars must terminate network URL path exemption.
	glueChars := []byte{'=', '&', '(', '@', ':', '!', '$', '%', '*', '+', '~', '^'}
	templates := []struct {
		name     string
		prefix   string
		hostPath string
	}{
		{"https_users", "https://example.com/a", "/Users/alice/.ssh/id_rsa"},
		{"http_home", "http://example.com/a", "/home/alice/.env"},
		{"proto_rel_users", "//example.com/a", "/Users/alice/.ssh/id_rsa"},
	}

	for _, tpl := range templates {
		for _, ch := range glueChars {
			name := fmt.Sprintf("%s_glue_%02x", tpl.name, ch)
			t.Run(name, func(t *testing.T) {
				prompt := tpl.prefix + string(ch) + tpl.hostPath
				wantPrompt := tpl.prefix + string(ch) + "[REDACTED:host_path]"
				p := testCleanPack(prompt)

				findings, err := VerifyZeroSecrets(p)
				if err != nil {
					t.Fatalf("VerifyZeroSecrets: %v", err)
				}
				if len(findings) == 0 {
					t.Fatalf("VerifyZeroSecrets missed glue char %q in %q", ch, prompt)
				}

				raw, err := json.Marshal(p)
				if err != nil {
					t.Fatalf("json.Marshal: %v", err)
				}
				if rawFindings := ScanPackJSON(raw); len(rawFindings) == 0 {
					t.Fatalf("ScanPackJSON missed glue char %q in %s", ch, string(raw))
				}

				sanitized, summary, err := SanitizePack(p)
				if err != nil {
					t.Fatalf("SanitizePack(%q): %v", prompt, err)
				}
				if summary.TotalRedactions == 0 || sanitized.Persona.SystemPrompt != wantPrompt {
					t.Fatalf("sanitized = %q (summary=%+v), want %q", sanitized.Persona.SystemPrompt, summary, wantPrompt)
				}
				if strings.Contains(sanitized.Persona.SystemPrompt, "alice") {
					t.Fatalf("username leaked in %q", sanitized.Persona.SystemPrompt)
				}
			})
		}
	}
}

func TestRound4PrivateNetworkURLsFixedPointRedaction(t *testing.T) {
	// R3-3: private-domain and private-IP URLs with /users/ or /home/ paths
	// must succeed cleanly across Export -> Inspect -> PrepareImport with zero
	// residual findings and zero raw host/username leakage.
	cases := []struct {
		name   string
		url    string
		leaked []string
	}{
		{
			name:   "https private internal users path",
			url:    "https://docs.internal/users/alice/profile",
			leaked: []string{"docs.internal", "alice", "/users/"},
		},
		{
			name:   "http private 10.x users path",
			url:    "http://10.0.0.5/users/guide",
			leaked: []string{"10.0.0.5", "/users/", "guide"},
		},
		{
			name:   "https private local users path",
			url:    "https://intranet.local/users/alice/profile",
			leaked: []string{"intranet.local", "alice", "/users/"},
		},
		{
			name:   "https private corp home path",
			url:    "https://docs.corp/home/alice/profile",
			leaked: []string{"docs.corp", "alice", "/home/"},
		},
		{
			name:   "https private 192.168 home path",
			url:    "https://192.168.1.5/home/alice/dashboard",
			leaked: []string{"192.168.1.5", "alice", "/home/"},
		},
		{
			name:   "protocol-relative internal users path",
			url:    "//docs.internal/users/alice/profile",
			leaked: []string{"docs.internal", "alice", "/users/"},
		},
		{
			name:   "protocol-relative corp Users ssh path",
			url:    "//server.corp/Users/alice/.ssh/id_rsa",
			leaked: []string{"server.corp", "alice", "id_rsa"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			res, err := Export(context.Background(), ExportRequest{
				PackID:      "r4-priv-url-pack",
				Name:        "Private URL Pack",
				Description: "See " + tc.url,
				AuthorLabel: "security-qa",
				Persona: Persona{
					DisplayName:  "Private URL Auditor",
					RoleSummary:  "Checks fixed-point redaction.",
					SystemPrompt: "Refer to " + tc.url + " for setup.",
				},
				Now: time.Date(2026, 12, 27, 5, 30, 0, 0, time.UTC),
			}, nil)
			if err != nil {
				t.Fatalf("Export(%s) failed: %v", tc.url, err)
			}
			if !res.Pack.VerificationSeal.ZeroSecretsVerified {
				t.Fatalf("expected zero_secrets_verified=true")
			}
			exported := string(res.JSONBytes)
			for _, frag := range tc.leaked {
				if strings.Contains(exported, frag) {
					t.Fatalf("leaked fragment %q in exported JSON: %s", frag, exported)
				}
			}
			report, err := Inspect(res.JSONBytes)
			if err != nil {
				t.Fatalf("Inspect: %v", err)
			}
			if !report.SafeToImport || report.ResidualSecretFindingsCount != 0 {
				t.Fatalf("Inspect unexpected report: %+v", report)
			}
			if _, err := PrepareImport(res.JSONBytes, ImportRequest{OperationID: "op-r4-priv-" + tc.name, Confirmed: true}); err != nil {
				t.Fatalf("PrepareImport: %v", err)
			}
		})
	}
}

func TestRound4SchemelessColonBypassAndUNCWindowsPaths(t *testing.T) {
	// R3-4: non-allowlisted :// bypasses + R3-5: backslash UNC Windows paths.
	cases := []struct {
		name      string
		prompt    string
		leaked    []string
		wantRule  string
		wantExact string
	}{
		{
			name:      "R3-4 bare colon-slash-slash users",
			prompt:    "://users/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: ":[REDACTED:host_path]",
		},
		{
			name:      "R3-4 double-colon slash-slash users",
			prompt:    ":://users/alice/.env",
			leaked:    []string{"alice", ".env"},
			wantRule:  "host_path_unix",
			wantExact: "::[REDACTED:host_path]",
		},
		{
			name:      "R3-4 at-colon slash-slash users",
			prompt:    "@://users/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "@:[REDACTED:host_path]",
		},
		{
			name:      "R3-4 path double-colon slash-slash users",
			prompt:    "path:://users/alice/.env",
			leaked:    []string{"alice", ".env"},
			wantRule:  "host_path_unix",
			wantExact: "path::[REDACTED:host_path]",
		},
		{
			name:      "R3-4 bare colon-slash-slash home",
			prompt:    "://home/alice/.env",
			leaked:    []string{"alice", ".env"},
			wantRule:  "host_path_unix",
			wantExact: ":[REDACTED:host_path]",
		},
		{
			name:      "R3-4 drive-like C://home",
			prompt:    "C://home/alice/.env",
			leaked:    []string{"alice", ".env"},
			wantRule:  "host_path_unix",
			wantExact: "C:[REDACTED:host_path]",
		},
		{
			name:      "R3-4 unknown single-letter scheme x://home",
			prompt:    "x://home/alice/.env",
			leaked:    []string{"alice", ".env"},
			wantRule:  "host_path_unix",
			wantExact: "x:[REDACTED:host_path]",
		},
		{
			name:      "R3-5 UNC simple server Users path",
			prompt:    `\\server\Users\alice\.ssh\id_rsa`,
			leaked:    []string{"server", "alice", "id_rsa"},
			wantRule:  "host_path_windows",
			wantExact: "[REDACTED:host_path]",
		},
		{
			name:      "R3-5 UNC corp server Users path",
			prompt:    `\\server.corp\Users\alice\.ssh\id_rsa`,
			leaked:    []string{"server.corp", "alice", "id_rsa"},
			wantRule:  "host_path_windows",
			wantExact: "[REDACTED:host_path]",
		},
		{
			name:      "R3-5 UNC private IPv4 users path",
			prompt:    `\\10.0.0.5\users\alice\prod.env`,
			leaked:    []string{"10.0.0.5", "alice", "prod.env"},
			wantRule:  "host_path_windows",
			wantExact: "[REDACTED:host_path]",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p := testCleanPack(tc.prompt)
			findings, err := VerifyZeroSecrets(p)
			if err != nil {
				t.Fatalf("VerifyZeroSecrets: %v", err)
			}
			matchedRule := false
			for _, f := range findings {
				if f.Rule == tc.wantRule {
					matchedRule = true
					break
				}
			}
			if !matchedRule {
				t.Fatalf("VerifyZeroSecrets missed %q; findings=%+v", tc.wantRule, findings)
			}

			raw, err := json.Marshal(p)
			if err != nil {
				t.Fatalf("json.Marshal: %v", err)
			}
			if rawFindings := ScanPackJSON(raw); len(rawFindings) == 0 {
				t.Fatalf("ScanPackJSON missed %q in %s", tc.wantRule, string(raw))
			}

			res, err := Export(context.Background(), ExportRequest{
				PackID:      "r4-colon-unc-pack",
				Name:        "Colon UNC Pack",
				Description: "Tests R3-4 and R3-5.",
				AuthorLabel: "security-qa",
				Persona: Persona{
					DisplayName:  "Auditor",
					RoleSummary:  "Verifies redaction.",
					SystemPrompt: tc.prompt,
				},
				Now: time.Date(2026, 12, 27, 5, 30, 0, 0, time.UTC),
			}, nil)
			if err != nil {
				t.Fatalf("Export: %v", err)
			}
			if res.Pack.Persona.SystemPrompt != tc.wantExact {
				t.Fatalf("prompt = %q, want %q", res.Pack.Persona.SystemPrompt, tc.wantExact)
			}
			for _, frag := range tc.leaked {
				if strings.Contains(string(res.JSONBytes), frag) {
					t.Fatalf("leaked fragment %q in exported JSON", frag)
				}
			}
			report, err := Inspect(res.JSONBytes)
			if err != nil || !report.SafeToImport || report.ResidualSecretFindingsCount != 0 {
				t.Fatalf("Inspect failed: report=%+v err=%v", report, err)
			}
			if _, err := PrepareImport(res.JSONBytes, ImportRequest{OperationID: "op-r4-" + tc.name, Confirmed: true}); err != nil {
				t.Fatalf("PrepareImport: %v", err)
			}
		})
	}

	t.Run("R3-5 JSON-escaped UNC path detected by ScanPackJSON", func(t *testing.T) {
		raw := []byte(`{"p":"\\\\server\\Users\\alice\\.ssh\\id_rsa"}`)
		findings := ScanPackJSON(raw)
		matched := false
		for _, f := range findings {
			if f.Rule == "host_path_windows" {
				matched = true
				break
			}
		}
		if !matched {
			t.Fatalf("ScanPackJSON missed JSON-escaped UNC path; findings=%+v", findings)
		}
	})

	t.Run("R3-5 non-UNC backslash paths do not false-positive in JSON", func(t *testing.T) {
		p := testCleanPack(`Check C:\docs\users\guide.md and foo\bar\users\guide.md`)
		findings, err := VerifyZeroSecrets(p)
		if err != nil {
			t.Fatalf("VerifyZeroSecrets: %v", err)
		}
		if len(findings) != 0 {
			t.Fatalf("false positive on non-UNC backslash paths: %+v", findings)
		}
	})

	t.Run("R3-4 allowlisted scheme host users and home stay intact", func(t *testing.T) {
		p := testCleanPack("https://users/alice ssh://users/alice ftp://users/alice https://home/docs")
		findings, err := VerifyZeroSecrets(p)
		if err != nil {
			t.Fatalf("VerifyZeroSecrets: %v", err)
		}
		if len(findings) != 0 {
			t.Fatalf("false positive on allowlisted scheme hosts: %+v", findings)
		}
	})
}

func TestRound4LinearTimeUNCAndOverlappingDrivePayloads(t *testing.T) {
	t.Run("256KiB repeated UNC paths", func(t *testing.T) {
		unit := `\\server\Users\a `
		reps := (256 * 1024) / len(unit)
		payload := strings.Repeat(unit, reps)

		start := time.Now()
		spans := findWindowsHostPathSpans(payload)
		elapsed := time.Since(start)
		if len(spans) != reps {
			t.Fatalf("findWindowsHostPathSpans found %d spans, want %d", len(spans), reps)
		}
		if elapsed > 50*time.Millisecond {
			t.Fatalf("findWindowsHostPathSpans took %v on %d bytes, expected < 50ms", elapsed, len(payload))
		}
	})

	t.Run("256KiB repeated overlapping drive paths", func(t *testing.T) {
		unit := `C:\users\a`
		reps := (256 * 1024) / len(unit)
		payload := strings.Repeat(unit, reps)

		start := time.Now()
		spans := findWindowsHostPathSpans(payload)
		elapsed := time.Since(start)
		if len(spans) != 1 || spans[0][0] != 0 || spans[0][1] != len(payload) {
			t.Fatalf("overlapping drive spans = %v, want single merged span [0 %d]", spans, len(payload))
		}
		if elapsed > 50*time.Millisecond {
			t.Fatalf("findWindowsHostPathSpans took %v on %d bytes, expected < 50ms", elapsed, len(payload))
		}
	})
}
