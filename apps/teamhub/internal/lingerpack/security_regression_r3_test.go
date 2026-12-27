package lingerpack

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestRound3PunctuationPrefixedPathsAndDoubleSlashWindowsBypass(t *testing.T) {
	// F1: punctuation-prefixed rooted Unix host paths + F6: word-prefixed
	// Windows double-slash paths + negative cases for protocol-relative/IPv6.
	cases := []struct {
		name      string
		prompt    string
		leaked    []string
		wantRule  string
		wantExact string
	}{
		{
			name:      "F1 at-sign prefixed unix Users path",
			prompt:    "@/Users/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "@[REDACTED:host_path]",
		},
		{
			name:      "F1 tilde prefixed unix Users path",
			prompt:    "~/Users/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "~[REDACTED:host_path]",
		},
		{
			name:      "F1 dollar prefixed unix home path",
			prompt:    "$/home/alice/.env",
			leaked:    []string{"alice", ".env"},
			wantRule:  "host_path_unix",
			wantExact: "$[REDACTED:host_path]",
		},
		{
			name:      "F1 bang prefixed unix Users path",
			prompt:    "!/Users/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "![REDACTED:host_path]",
		},
		{
			name:      "F1 plus prefixed unix Users path",
			prompt:    "+/Users/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "+[REDACTED:host_path]",
		},
		{
			name:      "F1 ampersand prefixed unix Users path",
			prompt:    "&/Users/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "&[REDACTED:host_path]",
		},
		{
			name:      "F1 percent prefixed unix Users path",
			prompt:    "%/Users/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "%[REDACTED:host_path]",
		},
		{
			name:      "F1 asterisk prefixed unix Users path",
			prompt:    "*/Users/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "*[REDACTED:host_path]",
		},
		{
			name:      "F1 caret prefixed unix Users path",
			prompt:    "^/Users/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "^[REDACTED:host_path]",
		},
		{
			name:      "F1 user-at prefixed unix Users path",
			prompt:    "user@/Users/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "user@[REDACTED:host_path]",
		},
		{
			name:      "F6 word prefixed windows double-slash path",
			prompt:    "prefixC://users/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_windows",
			wantExact: "prefix[REDACTED:host_path]",
		},
		{
			name:      "F6 dot prefixed windows double-slash path",
			prompt:    "note.C://users/alice/secret.txt",
			leaked:    []string{"alice", "secret.txt"},
			wantRule:  "host_path_windows",
			wantExact: "note.[REDACTED:host_path]",
		},
		{
			name:      "F6 hyphen prefixed windows double-slash path",
			prompt:    "x-C://users/alice/secret.txt",
			leaked:    []string{"alice", "secret.txt"},
			wantRule:  "host_path_windows",
			wantExact: "x-[REDACTED:host_path]",
		},
		{
			name:      "F6 digit prefixed windows double-slash path",
			prompt:    "1C://users/alice/secret.txt",
			leaked:    []string{"alice", "secret.txt"},
			wantRule:  "host_path_windows",
			wantExact: "1[REDACTED:host_path]",
		},
		{
			name:      "F4 negative protocol-relative double-slash home path",
			prompt:    "//home/alice/.env",
			leaked:    []string{"alice", ".env"},
			wantRule:  "host_path_unix",
			wantExact: "[REDACTED:host_path]",
		},
		{
			name:      "F4 negative triple-slash users path",
			prompt:    "///users/alice/.env",
			leaked:    []string{"alice", ".env"},
			wantRule:  "host_path_unix",
			wantExact: "[REDACTED:host_path]",
		},
		{
			name:      "F4 protocol-relative URL query smuggling redacted",
			prompt:    "//example.com/foo?next=/Users/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "//example.com/foo?next=[REDACTED:host_path]",
		},
		{
			name:      "F7 IPv6 zone URL query smuggling redacted",
			prompt:    "http://[fe80::1%25eth0]?next=/Users/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "http://[fe80::1%25eth0]?next=[REDACTED:host_path]",
		},
		{
			name:      "F2 angle-bracket URL followed by real host path redacted",
			prompt:    "See <https://example.com>/Users/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "See <https://example.com>[REDACTED:host_path]",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p := testCleanPack(tc.prompt)

			findings, err := VerifyZeroSecrets(p)
			if err != nil {
				t.Fatalf("VerifyZeroSecrets(unsanitized): %v", err)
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

			rawBytes, err := json.Marshal(p)
			if err != nil {
				t.Fatalf("json.Marshal: %v", err)
			}
			if rawFindings := ScanPackJSON(rawBytes); len(rawFindings) == 0 {
				t.Fatalf("ScanPackJSON missed %q in %s", tc.wantRule, string(rawBytes))
			}
			report, err := Inspect(rawBytes)
			if err != nil {
				t.Fatalf("Inspect: %v", err)
			}
			if report.SafeToImport || report.ResidualSecretFindingsCount == 0 {
				t.Fatalf("Inspect allowed unsanitized path: %+v", report)
			}
			if _, err := PrepareImport(rawBytes, ImportRequest{OperationID: "op-r3-" + tc.name, Confirmed: true}); !errors.Is(err, ErrResidualSecretDetected) {
				t.Fatalf("PrepareImport err=%v, want ErrResidualSecretDetected", err)
			}

			sanitized, summary, err := SanitizePack(p)
			if err != nil {
				t.Fatalf("SanitizePack: %v", err)
			}
			if summary.TotalRedactions == 0 || !sanitized.VerificationSeal.ZeroSecretsVerified {
				t.Fatalf("unexpected sanitize summary=%+v seal=%+v", summary, sanitized.VerificationSeal)
			}
			if sanitized.Persona.SystemPrompt != tc.wantExact {
				t.Fatalf("sanitized prompt = %q, want %q", sanitized.Persona.SystemPrompt, tc.wantExact)
			}
			for _, frag := range tc.leaked {
				if strings.Contains(sanitized.Persona.SystemPrompt, frag) {
					t.Fatalf("leaked fragment %q remained in %q", frag, sanitized.Persona.SystemPrompt)
				}
			}
			postFindings, err := VerifyZeroSecrets(sanitized)
			if err != nil {
				t.Fatalf("VerifyZeroSecrets(sanitized): %v", err)
			}
			if len(postFindings) != 0 {
				t.Fatalf("residual findings after SanitizePack: %+v", postFindings)
			}
		})
	}
}

func TestRound3NetworkURLsAngleBracketsEmptyPortsAndIPv6Zones(t *testing.T) {
	// F2, F4, F5, F7: benign URLs must survive Export -> Inspect -> PrepareImport
	// with zero redactions and zero residual findings.
	benignPrompt := strings.Join([]string{
		"Read <https://docs.example.com/home/getting-started> first.",
		"Angle HTTPS: <https://example.com/users/alice/profile>",
		"Angle HTTP: <http://example.com/users/alice/profile>",
		"Angle WSS: <wss://example.com/users/alice/profile>",
		"Ampersand URL: a&https://example.com/users/alice/profile",
		"FTP URL: ftp://files.example.com/users/alice/readme.txt",
		"FTPS URL: ftps://files.example.com/home/alice/readme.txt",
		"SFTP URL: sftp://server.example.com/home/alice/archive.tar.gz",
		"SSH URL: ssh://git.example.com/home/alice/repo.git",
		"Git URL: git://git.example.com/users/alice/repo.git",
		"Redis URL: redis://cache.example.com:6379/users/1",
		"Rediss URL: rediss://cache.example.com:6380/home/0",
		"gRPC URL: grpc://api.example.com/users/v1",
		"gRPCS URL: grpcs://api.example.com/home/v1",
		"Protocol-relative: //example.com/users/alice/profile",
		`HTML protocol-relative: src="//cdn.example.com/home/bundle.js"`,
		"Protocol-relative IPv6: //[2001:db8::1]/users/alice/profile",
		"Empty port HTTPS users: https://example.com:/users/alice/profile",
		"Empty port HTTPS home: https://example.com:/home/alice/profile",
		"Empty port IPv6: https://[::1]:/users/alice/profile",
		"IPv6 zone pct25: http://[fe80::1%25eth0]/users/alice/profile",
		"IPv6 zone raw: http://[fe80::1%eth0]/users/alice/profile",
		"Multiline URL:\nhttps://example.com/users/alice/profile",
		"Network scheme host users: ftp://users/alice and ssh://users/alice",
	}, "\n")

	res, err := Export(context.Background(), ExportRequest{
		PackID:      "r3-benign-urls-pack",
		Name:        "Benign URLs Pack",
		Description: "Read <https://docs.example.com/home/getting-started> first.",
		AuthorLabel: "security-qa",
		Persona: Persona{
			DisplayName:  "URL Preservation Auditor",
			RoleSummary:  "Checks benign network URLs.",
			SystemPrompt: benignPrompt,
		},
		Now: time.Date(2026, 12, 27, 5, 0, 0, 0, time.UTC),
	}, nil)
	if err != nil {
		t.Fatalf("Export failed on benign URLs: %v", err)
	}
	if res.RedactionSummary.TotalRedactions != 0 {
		t.Fatalf("expected 0 redactions on benign URLs, got %+v", res.RedactionSummary)
	}
	if res.Pack.Persona.SystemPrompt != benignPrompt {
		t.Fatalf("benign URLs mutated during Export:\ngot:  %q\nwant: %q", res.Pack.Persona.SystemPrompt, benignPrompt)
	}

	report, err := Inspect(res.JSONBytes)
	if err != nil {
		t.Fatalf("Inspect: %v", err)
	}
	if !report.SafeToImport || report.ResidualSecretFindingsCount != 0 {
		t.Fatalf("Inspect flagged benign URLs: %+v", report)
	}
	if _, err := PrepareImport(res.JSONBytes, ImportRequest{OperationID: "op-r3-benign", Confirmed: true}); err != nil {
		t.Fatalf("PrepareImport failed on benign URLs: %v", err)
	}

	// F2 third-party Go-marshaled JSON containing \u003c / \u003e / \u0026 escapes.
	thirdPartyEscaped := []string{
		`{"system_prompt":"Read \u003chttps://docs.example.com/home/getting-started\u003e first."}`,
		`{"system_prompt":"\u003chttps://example.com/users/alice/profile\u003e"}`,
		`{"system_prompt":"\u003chttp://example.com/users/alice/profile\u003e"}`,
		`{"system_prompt":"\u003cwss://example.com/users/alice/profile\u003e"}`,
		`{"system_prompt":"a\u0026https://example.com/users/alice/profile"}`,
		`{"system_prompt":"\u003c//example.com/users/alice/profile\u003e"}`,
	}
	for _, raw := range thirdPartyEscaped {
		if findings := ScanPackJSON([]byte(raw)); len(findings) != 0 {
			t.Fatalf("ScanPackJSON falsely flagged HTML-escaped web URL %s: %+v", raw, findings)
		}
	}

	// Negative check: escaped URL followed by real host path must still be caught.
	smuggledEscaped := `{"system_prompt":"See \u003chttps://example.com\u003e/Users/alice/.ssh/id_rsa"}`
	if findings := ScanPackJSON([]byte(smuggledEscaped)); len(findings) == 0 {
		t.Fatalf("ScanPackJSON missed host path after HTML-escaped URL: %s", smuggledEscaped)
	}
}

func TestRound3LinearTimeAdversarialPayloads(t *testing.T) {
	// F3: adversarial 256 KiB payloads that triggered quadratic backward scan.
	payloads := []struct {
		name      string
		payload   string
		wantSpans int
	}{
		{
			name:      "256KiB repeated /users/a@",
			payload:   strings.Repeat("/users/a@", (256*1024)/9),
			wantSpans: (256 * 1024) / 9,
		},
		{
			name:      "256KiB repeated x/users/a@",
			payload:   strings.Repeat("x/users/a@", (256*1024)/10),
			wantSpans: 0,
		},
		{
			name:      "256KiB repeated !/users/a$+/users/b",
			payload:   strings.Repeat("!/users/a$+/users/b", (256*1024)/19),
			wantSpans: 2 * ((256 * 1024) / 19),
		},
		{
			name:      "256KiB zero-delimiter /users/a/b",
			payload:   strings.Repeat("/users/a/b", (256*1024)/10),
			wantSpans: 1,
		},
	}

	for _, tc := range payloads {
		t.Run(tc.name, func(t *testing.T) {
			start := time.Now()
			spans := findUnixHostPathSpans(tc.payload)
			elapsed := time.Since(start)
			if len(spans) != tc.wantSpans {
				t.Fatalf("findUnixHostPathSpans found %d spans, want %d", len(spans), tc.wantSpans)
			}
			if elapsed > 500*time.Millisecond {
				t.Fatalf("findUnixHostPathSpans took %v on %d bytes, expected < 500ms linear time", elapsed, len(tc.payload))
			}
		})
	}

	t.Run("256KiB findWindowsHostPathSpans adversarial C:/users/a@ stays linear", func(t *testing.T) {
		reps := (256 * 1024) / 11
		payload := strings.Repeat("C:/users/a@", reps)

		start := time.Now()
		spans := findWindowsHostPathSpans(payload)
		elapsed := time.Since(start)
		if len(spans) != reps {
			t.Fatalf("findWindowsHostPathSpans found %d spans, want %d", len(spans), reps)
		}
		if elapsed > 500*time.Millisecond {
			t.Fatalf("findWindowsHostPathSpans took %v on %d bytes, expected < 500ms linear time", elapsed, len(payload))
		}
	})

	t.Run("ScanPackJSON adversarial x/users/a@ scales linearly without quadratic blowup", func(t *testing.T) {
		runAt := func(sizeBytes int) time.Duration {
			body := strings.Repeat("x/users/a@", sizeBytes/10)
			raw := []byte(`{"system_prompt":"` + body + `"}`)
			start := time.Now()
			findings := ScanPackJSON(raw)
			elapsed := time.Since(start)
			if len(findings) != 0 {
				t.Fatalf("expected 0 findings on relative x/users/a@ payload, got %+v", findings)
			}
			return elapsed
		}
		d16 := runAt(16 * 1024)
		d32 := runAt(32 * 1024)
		// Quadratic scaling would grow ~4x (and >60s at 256 KiB); linear grows ~2x.
		if d32 > 3*d16+300*time.Millisecond {
			t.Fatalf("ScanPackJSON showed super-linear growth: 16KiB=%v 32KiB=%v", d16, d32)
		}
	})
}
