package lingerpack

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func testCleanPack(systemPrompt string) Pack {
	return Pack{
		SchemaVersion: SchemaVersionV1,
		PackID:        "sec-regression-pack",
		Name:          "Security Regression Pack",
		Description:   "Regression fixture for host path redaction and importer panic cleanup.",
		AuthorLabel:   "security-qa",
		ExportedAt:    "2026-12-26T12:00:00Z",
		VerificationSeal: VerificationSeal{
			Passed:              0,
			Total:               0,
			RedactedFieldsCount: 0,
			ZeroSecretsVerified: false,
		},
		Persona: Persona{
			DisplayName:  "Security Auditor",
			RoleSummary:  "Verifies redaction and import safety.",
			SystemPrompt: systemPrompt,
		},
		FillInTemplates: []FillInTemplate{},
		SkillRefs:       []SkillRef{},
		SampleChecks:    []SampleCheck{},
	}
}

func TestSanitizePackAndVerifyZeroSecretsHostPathCaseAndSlashVariants(t *testing.T) {
	t.Run("issue 2515 exact PoC lowercase windows and unix paths", func(t *testing.T) {
		p := testCleanPack("Windows: C:\\users\\alice.admin\\secrets\\prod.env\nmacOS: /users/alice.admin/.ssh/id_ed25519")

		rawFindings, err := VerifyZeroSecrets(p)
		if err != nil {
			t.Fatalf("VerifyZeroSecrets(unsanitized): %v", err)
		}
		if len(rawFindings) == 0 {
			t.Fatalf("VerifyZeroSecrets missed unsanitized lowercase host paths")
		}

		sanitized, summary, err := SanitizePack(p)
		if err != nil {
			t.Fatalf("SanitizePack: %v", err)
		}
		if summary.TotalRedactions < 2 {
			t.Fatalf("expected at least 2 redactions, got %+v (prompt=%q)", summary, sanitized.Persona.SystemPrompt)
		}
		if !sanitized.VerificationSeal.ZeroSecretsVerified {
			t.Fatalf("expected zero_secrets_verified=true after sanitization")
		}
		for _, leaked := range []string{`C:\users\alice.admin`, `/users/alice.admin`, "alice.admin", "prod.env", "id_ed25519"} {
			if strings.Contains(sanitized.Persona.SystemPrompt, leaked) {
				t.Fatalf("host path fragment %q leaked after SanitizePack: %q", leaked, sanitized.Persona.SystemPrompt)
			}
		}
		postFindings, err := VerifyZeroSecrets(sanitized)
		if err != nil {
			t.Fatalf("VerifyZeroSecrets(sanitized): %v", err)
		}
		if len(postFindings) != 0 {
			t.Fatalf("expected 0 residual findings after SanitizePack, got %+v", postFindings)
		}
	})

	variants := []struct {
		name      string
		prompt    string
		leaked    []string
		wantRule  string
		wantExact string
	}{
		{
			name:      "unix lowercase users",
			prompt:    "Read /users/alice.admin/.ssh/id_ed25519 before deploying.",
			leaked:    []string{"alice.admin", "id_ed25519"},
			wantRule:  "host_path_unix",
			wantExact: "Read [REDACTED:host_path] before deploying.",
		},
		{
			name:      "unix uppercase USERS",
			prompt:    "Key at /USERS/ALICE.ADMIN/.ssh/id_rsa",
			leaked:    []string{"ALICE.ADMIN", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "Key at [REDACTED:host_path]",
		},
		{
			name:      "unix mixed-case Home",
			prompt:    "Profile /Home/bob.dev/.aws/credentials",
			leaked:    []string{"bob.dev", "credentials"},
			wantRule:  "host_path_unix",
			wantExact: "Profile [REDACTED:host_path]",
		},
		{
			name:      "unix uppercase HOME",
			prompt:    "Config /HOME/bob.dev/.env",
			leaked:    []string{"bob.dev", ".env"},
			wantRule:  "host_path_unix",
			wantExact: "Config [REDACTED:host_path]",
		},
		{
			name:      "unix file URI lowercase users",
			prompt:    "Load file:///users/alice.admin/.env now.",
			leaked:    []string{"alice.admin", ".env"},
			wantRule:  "host_path_unix",
			wantExact: "Load [REDACTED:host_path] now.",
		},
		{
			name:      "unix file localhost URI",
			prompt:    "Load file://localhost/Users/alice.admin/.env now.",
			leaked:    []string{"alice.admin", ".env"},
			wantRule:  "host_path_unix",
			wantExact: "Load [REDACTED:host_path] now.",
		},
		{
			name:      "windows lowercase users backslash",
			prompt:    `Windows: C:\users\alice.admin\secrets\prod.env`,
			leaked:    []string{"alice.admin", "prod.env"},
			wantRule:  "host_path_windows",
			wantExact: "Windows: [REDACTED:host_path]",
		},
		{
			name:      "windows lowercase drive forward slashes",
			prompt:    "Env: c:/users/alice.admin/.env",
			leaked:    []string{"alice.admin", ".env", "c:"},
			wantRule:  "host_path_windows",
			wantExact: "Env: [REDACTED:host_path]",
		},
		{
			name:      "windows mixed slashes",
			prompt:    `Mixed: C:\Users/alice.admin\secrets/prod.env`,
			leaked:    []string{"alice.admin", "prod.env"},
			wantRule:  "host_path_windows",
			wantExact: "Mixed: [REDACTED:host_path]",
		},
		{
			name:      "unix file named-host URI",
			prompt:    "Load file://macbook-pro/users/alice.admin/.env now.",
			leaked:    []string{"alice.admin", ".env"},
			wantRule:  "host_path_unix",
			wantExact: "Load [REDACTED:host_path] now.",
		},
		{
			name:      "unix file 127.0.0.1 URI",
			prompt:    "Load file://127.0.0.1/home/bob.dev/.env now.",
			leaked:    []string{"bob.dev", ".env"},
			wantRule:  "host_path_unix",
			wantExact: "Load [REDACTED:host_path] now.",
		},
		{
			name:      "unix file IPv6 loopback URI",
			prompt:    "Load file://[::1]/users/alice.admin/.env now.",
			leaked:    []string{"alice.admin", ".env"},
			wantRule:  "host_path_unix",
			wantExact: "Load [REDACTED:host_path] now.",
		},
		{
			name:      "unix double-slash path evasion",
			prompt:    "Read //users//alice.admin//.ssh/id_ed25519 now.",
			leaked:    []string{"alice.admin", "id_ed25519"},
			wantRule:  "host_path_unix",
			wantExact: "Read [REDACTED:host_path] now.",
		},
		{
			name:      "windows uppercase USERS",
			prompt:    `Profile: C:\USERS\Alice\AppData\Local\Linger\secret.json`,
			leaked:    []string{"Alice", "AppData", "secret.json"},
			wantRule:  "host_path_windows",
			wantExact: "Profile: [REDACTED:host_path]",
		},
		{
			name:      "windows file URI",
			prompt:    "URI: file:///c:/users/alice.admin/.env",
			leaked:    []string{"alice.admin", ".env", "c:"},
			wantRule:  "host_path_windows",
			wantExact: "URI: [REDACTED:host_path]",
		},
		{
			name:      "quoted lowercase windows and unix paths",
			prompt:    `See "C:\users\alice.admin\secrets\prod.env" and "/users/alice.admin/.ssh/id_ed25519"`,
			leaked:    []string{"alice.admin", "prod.env", "id_ed25519"},
			wantRule:  "host_path_windows",
			wantExact: `See "[REDACTED:host_path]" and "[REDACTED:host_path]"`,
		},
		{
			name:      "colon-prefixed unix host path",
			prompt:    "PATH=/usr/bin:/HOME/bob.dev/bin",
			leaked:    []string{"bob.dev"},
			wantRule:  "host_path_unix",
			wantExact: "PATH=/usr/bin:[REDACTED:host_path]",
		},
		{
			name:      "vscode file URI unix Users path",
			prompt:    "Open vscode://file/Users/alice/.ssh/id_rsa now.",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "Open vscode://file[REDACTED:host_path] now.",
		},
		{
			name:      "vscode file URI unix home path",
			prompt:    "Open vscode://file/home/alice/.ssh/id_rsa now.",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "Open vscode://file[REDACTED:host_path] now.",
		},
		{
			name:      "rooted var home path",
			prompt:    "Key /var/home/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "Key /var[REDACTED:host_path]",
		},
		{
			name:      "rooted mnt home path",
			prompt:    "Key /mnt/home/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "Key /mnt[REDACTED:host_path]",
		},
		{
			name:      "rooted macOS private Users path",
			prompt:    "Key /private/Users/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "Key /private[REDACTED:host_path]",
		},
		{
			name:      "rooted macOS System Volumes Data Users path",
			prompt:    "Key /System/Volumes/Data/Users/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "Key /System/Volumes/Data[REDACTED:host_path]",
		},
		{
			name:      "windows path preceded by word prefix",
			prompt:    `prefixC:\Users\alice\.ssh\id_rsa`,
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_windows",
			wantExact: "prefix[REDACTED:host_path]",
		},
		{
			name:      "windows path preceded by underscore",
			prompt:    `log_C:\Users\alice\secret.txt`,
			leaked:    []string{"alice", "secret.txt"},
			wantRule:  "host_path_windows",
			wantExact: "log_[REDACTED:host_path]",
		},
		{
			name:      "windows path preceded by dot",
			prompt:    `note.C:\Users\alice\secret.txt`,
			leaked:    []string{"alice", "secret.txt"},
			wantRule:  "host_path_windows",
			wantExact: "note.[REDACTED:host_path]",
		},
		{
			name:      "windows path preceded by hyphen",
			prompt:    `x-C:\Users\alice\secret.txt`,
			leaked:    []string{"alice", "secret.txt"},
			wantRule:  "host_path_windows",
			wantExact: "x-[REDACTED:host_path]",
		},
		{
			name:      "windows path preceded by digit",
			prompt:    `1C:\Users\alice\secret.txt`,
			leaked:    []string{"alice", "secret.txt"},
			wantRule:  "host_path_windows",
			wantExact: "1[REDACTED:host_path]",
		},
		{
			name:      "xfile prefixed unix file URI",
			prompt:    "xfile:///Users/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "x[REDACTED:host_path]",
		},
		{
			name:      "xfile prefixed windows file URI",
			prompt:    "xfile:///C:/Users/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_windows",
			wantExact: "x[REDACTED:host_path]",
		},
		{
			name:      "profile prefixed home file URI",
			prompt:    "profile:///home/alice/.env",
			leaked:    []string{"alice", ".env"},
			wantRule:  "host_path_unix",
			wantExact: "pro[REDACTED:host_path]",
		},
		{
			name:      "digit prefixed file URI",
			prompt:    "1file:///users/alice/.env",
			leaked:    []string{"alice", ".env"},
			wantRule:  "host_path_unix",
			wantExact: "1[REDACTED:host_path]",
		},
		{
			name:      "web URL query smuggling unix host path",
			prompt:    "http://evil.com?next=/Users/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "http://evil.com?next=[REDACTED:host_path]",
		},
		{
			name:      "web URL fragment smuggling unix host path",
			prompt:    "https://example.com/#/Users/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "https://example.com/#[REDACTED:host_path]",
		},
		{
			name:      "web URL pipe smuggling unix host path",
			prompt:    "https://example.com/foo|/Users/alice/.ssh/id_rsa",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "https://example.com/foo|[REDACTED:host_path]",
		},
		{
			name:      "web URL bracket smuggling unix host path",
			prompt:    "https://example.com[/Users/alice/.ssh/id_rsa]",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "https://example.com[[REDACTED:host_path]]",
		},
		{
			name:      "web URL brace smuggling unix host path",
			prompt:    "https://example.com{/Users/alice/.ssh/id_rsa}",
			leaked:    []string{"alice", "id_rsa"},
			wantRule:  "host_path_unix",
			wantExact: "https://example.com{[REDACTED:host_path]}",
		},
	}

	for _, tc := range variants {
		t.Run(tc.name, func(t *testing.T) {
			p := testCleanPack(tc.prompt)

			// 1. Unsanitized pack must fail VerifyZeroSecrets, Inspect, and PrepareImport.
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
				t.Fatalf("VerifyZeroSecrets missed rule %q; findings=%+v", tc.wantRule, findings)
			}

			rawBytes, err := json.Marshal(p)
			if err != nil {
				t.Fatalf("json.Marshal: %v", err)
			}
			if rawJSONFindings := ScanPackJSON(rawBytes); len(rawJSONFindings) == 0 {
				t.Fatalf("ScanPackJSON missed %q in serialized JSON: %s", tc.wantRule, string(rawBytes))
			}
			report, err := Inspect(rawBytes)
			if err != nil {
				t.Fatalf("Inspect: %v", err)
			}
			if report.SafeToImport || report.ResidualSecretFindingsCount == 0 {
				t.Fatalf("Inspect allowed unsanitized host path: %+v", report)
			}
			if _, err := PrepareImport(rawBytes, ImportRequest{OperationID: "op-redact-" + tc.name, Confirmed: true}); !errors.Is(err, ErrResidualSecretDetected) {
				t.Fatalf("PrepareImport err=%v, want ErrResidualSecretDetected", err)
			}

			// 2. SanitizePack must redact cleanly and verify zero residual findings.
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

func TestSanitizePackPreservesOrdinaryWebURLsAndRelativePaths(t *testing.T) {
	benignPrompt := strings.Join([]string{
		"Profile: https://example.com/users/alice/profile",
		"Docs: https://docs.example.com/home/getting-started",
		"Mixed case URL: http://example.org/Users/Alice/settings",
		"WebSocket URL: wss://host/users/1",
		"IPv6 loopback URL: http://[::1]/home/alice/dashboard",
		"IPv6 with port: https://[2001:db8::1]:8443/users/alice/profile",
		"Markdown link: [Guide](https://docs.example.com/home/start)",
		"Markdown IPv6 link: [Local](http://[::1]/home/alice/dashboard)",
		"Relative docs: docs/users/guide.md, ./home/index.html, ../users/alice, api/users/alice, src/home/index.ts",
		"Scheme host edge: https://users/alice and ssh://users/alice",
	}, "\n")

	p := testCleanPack(benignPrompt)

	findings, err := VerifyZeroSecrets(p)
	if err != nil {
		t.Fatalf("VerifyZeroSecrets: %v", err)
	}
	if len(findings) != 0 {
		t.Fatalf("false positive findings on ordinary web URLs / relative paths: %+v", findings)
	}

	sanitized, summary, err := SanitizePack(p)
	if err != nil {
		t.Fatalf("SanitizePack: %v", err)
	}
	if summary.TotalRedactions != 0 {
		t.Fatalf("expected 0 redactions on benign web URLs, got %+v", summary)
	}
	if sanitized.Persona.SystemPrompt != benignPrompt {
		t.Fatalf("benign URLs were modified:\ngot:  %q\nwant: %q", sanitized.Persona.SystemPrompt, benignPrompt)
	}

	// Mixed line with both an ordinary web URL and a real host path: keep URL, redact path.
	mixed := testCleanPack("See https://example.com/users/alice/profile and read /users/bob.secret/.ssh/id_ed25519")
	sanitizedMixed, mixedSummary, err := SanitizePack(mixed)
	if err != nil {
		t.Fatalf("SanitizePack(mixed): %v", err)
	}
	wantMixed := "See https://example.com/users/alice/profile and read [REDACTED:host_path]"
	if sanitizedMixed.Persona.SystemPrompt != wantMixed {
		t.Fatalf("mixed prompt = %q, want %q (summary=%+v)", sanitizedMixed.Persona.SystemPrompt, wantMixed, mixedSummary)
	}

	// Web URL path preserved while query-smuggled host path on same URL is redacted.
	queryMixed := testCleanPack("See https://example.com/users/alice/profile?next=/Users/bob.secret/.ssh/id_rsa")
	sanitizedQueryMixed, _, err := SanitizePack(queryMixed)
	if err != nil {
		t.Fatalf("SanitizePack(queryMixed): %v", err)
	}
	wantQueryMixed := "See https://example.com/users/alice/profile?next=[REDACTED:host_path]"
	if sanitizedQueryMixed.Persona.SystemPrompt != wantQueryMixed {
		t.Fatalf("queryMixed prompt = %q, want %q", sanitizedQueryMixed.Persona.SystemPrompt, wantQueryMixed)
	}
}

func TestScanPackJSONEscapedPathsAndSingleRuleWindowsFileURI(t *testing.T) {
	t.Run("ScanPackJSON catches JSON-escaped host paths", func(t *testing.T) {
		cases := []struct {
			name     string
			rawJSON  string
			wantRule string
		}{
			{
				name:     "escaped forward slashes",
				rawJSON:  `{"system_prompt":"\/users\/alice\/.ssh\/id_rsa"}`,
				wantRule: "host_path_unix",
			},
			{
				name:     "unicode escaped unix slashes",
				rawJSON:  `{"system_prompt":"\u002fusers\u002falice\u002f.ssh\u002fid_rsa"}`,
				wantRule: "host_path_unix",
			},
			{
				name:     "unicode escaped windows backslashes",
				rawJSON:  `{"system_prompt":"C:\u005cUsers\u005calice\u005csecret.txt"}`,
				wantRule: "host_path_windows",
			},
			{
				name:     "json newline escape before unix path",
				rawJSON:  `{"system_prompt":"line1\n/users/alice/.ssh/id_rsa"}`,
				wantRule: "host_path_unix",
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				findings := ScanPackJSON([]byte(tc.rawJSON))
				matched := false
				for _, f := range findings {
					if f.Rule == tc.wantRule {
						matched = true
						break
					}
				}
				if !matched {
					t.Fatalf("ScanPackJSON missed %q for %s; findings=%+v", tc.wantRule, tc.rawJSON, findings)
				}
			})
		}
	})

	t.Run("file://C:/users/... emits single host_path_windows finding without unix duplicate", func(t *testing.T) {
		p := testCleanPack("URI: file://C:/users/alice/.env")

		scanFindings := ScanPack(p)
		if len(scanFindings) != 1 || scanFindings[0].Rule != "host_path_windows" {
			t.Fatalf("ScanPack findings = %+v, want single host_path_windows finding", scanFindings)
		}

		raw, err := json.Marshal(p)
		if err != nil {
			t.Fatalf("json.Marshal: %v", err)
		}
		jsonFindings := ScanPackJSON(raw)
		if len(jsonFindings) != 1 || jsonFindings[0].Rule != "host_path_windows" {
			t.Fatalf("ScanPackJSON findings = %+v, want single host_path_windows finding", jsonFindings)
		}

		sanitized, summary, err := SanitizePack(p)
		if err != nil {
			t.Fatalf("SanitizePack: %v", err)
		}
		if sanitized.Persona.SystemPrompt != "URI: [REDACTED:host_path]" || summary.TotalRedactions != 1 {
			t.Fatalf("SanitizePack got prompt=%q summary=%+v", sanitized.Persona.SystemPrompt, summary)
		}
	})

	t.Run("linear-time two-pointer sweep on 256 KiB alternating URL and path payload", func(t *testing.T) {
		unit := []byte("https://example.com/a /users/a/x ")
		reps := (256 * 1024) / len(unit)
		payload := string(bytes.Repeat(unit, reps))

		start := time.Now()
		spans := findUnixHostPathSpans(payload)
		elapsed := time.Since(start)

		if len(spans) != reps {
			t.Fatalf("findUnixHostPathSpans found %d spans, want %d", len(spans), reps)
		}
		// Linear-time execution stays well under 100ms even under -race.
		if elapsed > 100*time.Millisecond {
			t.Fatalf("findUnixHostPathSpans took %v on %d bytes, expected < 100ms linear-time execution", elapsed, len(payload))
		}
	})
}

func TestIdempotentImporterApplyPanicUnblocksWaitersAndAllowsRetry(t *testing.T) {
	exported, err := Export(context.Background(), ExportRequest{
		PackID:      "panic-recovery-pack",
		Name:        "Panic Recovery Pack",
		Description: "Tests inFlight cleanup on applyFn panic.",
		AuthorLabel: "security-qa",
		Persona: Persona{
			DisplayName:  "Recovery Tester",
			RoleSummary:  "Checks concurrent import recovery.",
			SystemPrompt: "Stay deterministic.",
		},
		Now: time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC),
	}, nil)
	if err != nil {
		t.Fatalf("Export: %v", err)
	}

	t.Run("panic cleans inFlight, preserves leader panic, unblocks concurrent waiters, and allows clean retry", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			importer := NewIdempotentImporter()
			const opID = "op-panic-2515"
			req := ImportRequest{OperationID: opID, Confirmed: true}

			releasePanic := make(chan struct{})
			panicDone := make(chan any, 1)
			const panicSecret = "simulated downstream DB panic: /users/internal/db.key"

			go func() {
				defer func() {
					panicDone <- recover()
				}()
				_, _ = importer.Apply(t.Context(), exported.JSONBytes, req, func(_ context.Context, _ ImportPlan) (string, error) {
					<-releasePanic
					panic(panicSecret)
				})
			}()

			// Wait until leader is blocked inside applyFn.
			synctest.Wait()

			const numWaiters = 4
			waiterErrs := make([]error, numWaiters)
			waiterDone := make([]atomic.Bool, numWaiters)
			var waiterApplyCalls atomic.Int32
			var waitersWG sync.WaitGroup
			waitersWG.Add(numWaiters)
			for i := range numWaiters {
				go func() {
					defer waitersWG.Done()
					waitCtx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
					defer cancel()
					_, waiterErrs[i] = importer.Apply(waitCtx, exported.JSONBytes, req, func(_ context.Context, _ ImportPlan) (string, error) {
						waiterApplyCalls.Add(1)
						return "should-not-run", nil
					})
					waiterDone[i].Store(true)
				}()
			}

			// Ensure all concurrent waiters are durably blocked on inflight.done.
			synctest.Wait()
			for i := range numWaiters {
				if waiterDone[i].Load() {
					t.Fatalf("waiter %d exited before leader panicked", i)
				}
			}

			// Trigger the leader panic and wait for all waiters to unblock.
			beforePanic := time.Now()
			close(releasePanic)
			recovered := <-panicDone
			waitersWG.Wait()
			elapsed := time.Since(beforePanic)

			if recovered != panicSecret {
				t.Fatalf("leader panic = %v, want %q", recovered, panicSecret)
			}
			if waiterApplyCalls.Load() != 0 {
				t.Fatalf("concurrent waiter unexpectedly invoked applyFn %d times", waiterApplyCalls.Load())
			}
			for i, wErr := range waiterErrs {
				if !errors.Is(wErr, ErrImportApplyAborted) {
					t.Fatalf("waiter %d got err=%v, want ErrImportApplyAborted (elapsed=%v)", i, wErr, elapsed)
				}
				if strings.Contains(wErr.Error(), panicSecret) || strings.Contains(wErr.Error(), "/users/internal") {
					t.Fatalf("waiter %d error leaked raw panic payload: %v", i, wErr)
				}
			}
			if elapsed > 0 {
				t.Fatalf("waiters took %v to unblock after leader panic, want immediate unblock", elapsed)
			}

			importer.mu.Lock()
			_, stillInFlight := importer.inFlight[opID]
			_, inHistory := importer.history[opID]
			importer.mu.Unlock()
			if stillInFlight || inHistory {
				t.Fatalf("stale importer state after panic: inFlight=%t history=%t", stillInFlight, inHistory)
			}

			// Verify subsequent retry with the same OperationID executes fresh and succeeds.
			retryCtx, retryCancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer retryCancel()
			var retryCalls atomic.Int32
			retryOutcome, retryErr := importer.Apply(retryCtx, exported.JSONBytes, req, func(_ context.Context, _ ImportPlan) (string, error) {
				retryCalls.Add(1)
				return "assistant_recovered_1", nil
			})
			if retryErr != nil {
				t.Fatalf("subsequent retry after panic failed: %v", retryErr)
			}
			if retryCalls.Load() != 1 || retryOutcome.Replayed || retryOutcome.AssistantID != "assistant_recovered_1" {
				t.Fatalf("unexpected retry outcome: %+v (calls=%d)", retryOutcome, retryCalls.Load())
			}

			// A follow-up retry after successful recovery should replay from history.
			replayOutcome, replayErr := importer.Apply(t.Context(), exported.JSONBytes, req, func(_ context.Context, _ ImportPlan) (string, error) {
				retryCalls.Add(1)
				return "should-not-run-again", nil
			})
			if replayErr != nil {
				t.Fatalf("replay after recovery failed: %v", replayErr)
			}
			if !replayOutcome.Replayed || replayOutcome.AssistantID != "assistant_recovered_1" || retryCalls.Load() != 1 {
				t.Fatalf("expected cached replay, got %+v (calls=%d)", replayOutcome, retryCalls.Load())
			}
		})
	})

	t.Run("runtime.Goexit in applyFn cleans inFlight and unblocks waiter", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			importer := NewIdempotentImporter()
			const opID = "op-goexit-2515"
			req := ImportRequest{OperationID: opID, Confirmed: true}

			releaseExit := make(chan struct{})
			go func() {
				_, _ = importer.Apply(t.Context(), exported.JSONBytes, req, func(_ context.Context, _ ImportPlan) (string, error) {
					<-releaseExit
					runtime.Goexit()
					return "", nil
				})
			}()

			synctest.Wait()

			var waiterErr error
			var wg sync.WaitGroup
			wg.Add(1)
			go func() {
				defer wg.Done()
				waitCtx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
				defer cancel()
				_, waiterErr = importer.Apply(waitCtx, exported.JSONBytes, req, func(_ context.Context, _ ImportPlan) (string, error) {
					return "should-not-run", nil
				})
			}()

			synctest.Wait()
			beforeExit := time.Now()
			close(releaseExit)
			wg.Wait()

			if !errors.Is(waiterErr, ErrImportApplyAborted) {
				t.Fatalf("waiter after runtime.Goexit got err=%v (elapsed=%v), want ErrImportApplyAborted", waiterErr, time.Since(beforeExit))
			}

			outcome, retryErr := importer.Apply(t.Context(), exported.JSONBytes, req, func(_ context.Context, _ ImportPlan) (string, error) {
				return "assistant_after_goexit", nil
			})
			if retryErr != nil || outcome.AssistantID != "assistant_after_goexit" || outcome.Replayed {
				t.Fatalf("retry after Goexit failed: outcome=%+v err=%v", outcome, retryErr)
			}
		})
	})

	t.Run("panic(nil) in applyFn cleans inFlight and unblocks waiter", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			importer := NewIdempotentImporter()
			const opID = "op-panic-nil-2515"
			req := ImportRequest{OperationID: opID, Confirmed: true}

			releasePanic := make(chan struct{})
			recoveredCh := make(chan any, 1)
			go func() {
				defer func() {
					recoveredCh <- recover()
				}()
				_, _ = importer.Apply(t.Context(), exported.JSONBytes, req, func(_ context.Context, _ ImportPlan) (string, error) {
					<-releasePanic
					panic(nil)
				})
			}()

			synctest.Wait()

			var waiterErr error
			var wg sync.WaitGroup
			wg.Add(1)
			go func() {
				defer wg.Done()
				waitCtx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
				defer cancel()
				_, waiterErr = importer.Apply(waitCtx, exported.JSONBytes, req, func(_ context.Context, _ ImportPlan) (string, error) {
					return "should-not-run", nil
				})
			}()

			synctest.Wait()
			close(releasePanic)
			recovered := <-recoveredCh
			wg.Wait()

			if recovered == nil {
				t.Fatalf("expected non-nil recovered *runtime.PanicNilError")
			}
			if !errors.Is(waiterErr, ErrImportApplyAborted) {
				t.Fatalf("waiter after panic(nil) got err=%v, want ErrImportApplyAborted", waiterErr)
			}

			outcome, retryErr := importer.Apply(t.Context(), exported.JSONBytes, req, func(_ context.Context, _ ImportPlan) (string, error) {
				return "assistant_after_panic_nil", nil
			})
			if retryErr != nil || outcome.AssistantID != "assistant_after_panic_nil" || outcome.Replayed {
				t.Fatalf("retry after panic(nil) failed: outcome=%+v err=%v", outcome, retryErr)
			}
		})
	})

	t.Run("normal applyFn error cleans inFlight, propagates error to waiters, and allows retry", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			importer := NewIdempotentImporter()
			const opID = "op-error-2515"
			req := ImportRequest{OperationID: opID, Confirmed: true}
			sentinel := fmt.Errorf("transient db failure")

			releaseErr := make(chan struct{})
			var leaderErr, waiterErr error
			var wg sync.WaitGroup
			wg.Add(2)
			go func() {
				defer wg.Done()
				_, leaderErr = importer.Apply(t.Context(), exported.JSONBytes, req, func(_ context.Context, _ ImportPlan) (string, error) {
					<-releaseErr
					return "", sentinel
				})
			}()

			synctest.Wait()

			go func() {
				defer wg.Done()
				_, waiterErr = importer.Apply(t.Context(), exported.JSONBytes, req, func(_ context.Context, _ ImportPlan) (string, error) {
					return "unused", nil
				})
			}()

			synctest.Wait()
			close(releaseErr)
			wg.Wait()

			if !errors.Is(leaderErr, sentinel) || !errors.Is(waiterErr, sentinel) {
				t.Fatalf("leaderErr=%v waiterErr=%v, want %v", leaderErr, waiterErr, sentinel)
			}

			outcome, retryErr := importer.Apply(t.Context(), exported.JSONBytes, req, func(_ context.Context, _ ImportPlan) (string, error) {
				return "assistant_after_err", nil
			})
			if retryErr != nil || outcome.AssistantID != "assistant_after_err" || outcome.Replayed {
				t.Fatalf("retry after normal error failed: outcome=%+v err=%v", outcome, retryErr)
			}
		})
	})
}
