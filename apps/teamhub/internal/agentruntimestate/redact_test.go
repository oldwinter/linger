package agentruntimestate

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestStripHostPathsCoversAllBypassClasses1236(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name           string
		input          string
		mustNotContain []string
		mustContain    []string
	}{
		{
			name:           "lowercase_macos_apfs_user_path",
			input:          "cwd=/users/alice/code",
			mustNotContain: []string{"/users/alice", "alice/code"},
			mustContain:    []string{"cwd=[redacted-path]"},
		},
		{
			name:           "lowercase_windows_user_path",
			input:          `Allow C:\users\alice\.ssh\id_rsa`,
			mustNotContain: []string{`C:\users`, `alice`, `id_rsa`},
			mustContain:    []string{"Allow [redacted-path]"},
		},
		{
			name:           "windows_forward_slash_user_path_with_spaces",
			input:          "Open c:/users/alice/My Documents/budget.xlsx now",
			mustNotContain: []string{"c:/users", "My Documents", "budget.xlsx"},
			mustContain:    []string{"Open [redacted-path] now"},
		},
		{
			name:           "macos_path_with_spaces_in_directory",
			input:          "Opening /Users/alice/My Projects/secret-app",
			mustNotContain: []string{"/Users/alice", "My Projects", "secret-app"},
			mustContain:    []string{"Opening [redacted-path]"},
		},
		{
			name:           "windows_path_with_spaces_in_directory",
			input:          `Reading C:\Users\Alice\My Documents\Q4 Finance\budget.xlsx done`,
			mustNotContain: []string{`C:\Users`, "My Documents", "Q4 Finance", "budget.xlsx"},
			mustContain:    []string{"Reading [redacted-path] done"},
		},
		{
			name:           "general_tilde_home_subpath",
			input:          "Check ~/projects/prod/keys.env and ~/My Projects/secret/app.env today",
			mustNotContain: []string{"~/projects", "keys.env", "My Projects", "app.env"},
			mustContain:    []string{"Check [redacted-path] and [redacted-path] today"},
		},
		{
			name:           "windows_unc_path_raw_and_json_escaped",
			input:          `Sync \\fileserver\finance\payroll.xlsx and "\\\\corp-nas\\My Finance\\q4.csv"`,
			mustNotContain: []string{"fileserver", "payroll.xlsx", "corp-nas", "My Finance", "q4.csv"},
			mustContain:    []string{"Sync [redacted-path] and \"[redacted-path]\""},
		},
		{
			name:           "file_url_with_spaces_preserves_trailing_prose",
			input:          "Approve file:///Users/alice/My Projects/secret.env write",
			mustNotContain: []string{"file://", "/Users/alice", "My Projects", "secret.env"},
			mustContain:    []string{"Approve [redacted-path] write"},
		},
		{
			name:           "preserves_trailing_prose_and_unrelated_urls",
			input:          "Waiting on /Users/alice/secret-repo/deploy.sh review at https://example.com/a~/b",
			mustNotContain: []string{"/Users/alice", "secret-repo", "deploy.sh"},
			mustContain:    []string{"Waiting on [redacted-path] review at https://example.com/a~/b"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := StripHostPaths(tc.input)
			for _, bad := range tc.mustNotContain {
				if strings.Contains(got, bad) {
					t.Errorf("StripHostPaths(%q) = %q, unexpectedly leaked %q", tc.input, got, bad)
				}
			}
			for _, want := range tc.mustContain {
				if !strings.Contains(got, want) {
					t.Errorf("StripHostPaths(%q) = %q, missing %q", tc.input, got, want)
				}
			}
		})
	}
}

func TestRedactRoutineRunTextSecretsPEMAndHostPaths1299(t *testing.T) {
	t.Parallel()

	t.Run("redacts_api_keys_bearer_webhook_teamhub_tokens_and_host_paths", func(t *testing.T) {
		t.Parallel()
		raw := "exit 1: auth failed token=sk-proj-LEAKEDKEY9876543210 " +
			"header=Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload123.sig456 " +
			"hook=whsec_SUPERSECRETWEBHOOK999 " +
			"gh=ghp_1234567890abcdef1234 " +
			"th=th_run_abcdef1234567890 " +
			"basic=Basic dXNlcjpzZWNyZXQ= " +
			"file=/Users/alice/.ssh/id_ed25519"
		got := RedactRoutineRunText(raw)
		for _, leaked := range []string{
			"sk-proj-LEAKEDKEY9876543210",
			"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
			"whsec_SUPERSECRETWEBHOOK999",
			"ghp_1234567890abcdef1234",
			"th_run_abcdef1234567890",
			"dXNlcjpzZWNyZXQ=",
			"/Users/alice/.ssh/id_ed25519",
		} {
			if strings.Contains(got, leaked) {
				t.Errorf("RedactRoutineRunText leaked %q in %q", leaked, got)
			}
		}
		if !strings.Contains(got, "[REDACTED]") || !strings.Contains(got, "[redacted-path]") {
			t.Fatalf("expected redaction placeholders in %q", got)
		}
	})

	t.Run("redacts_full_and_truncated_pem_private_key_bodies", func(t *testing.T) {
		t.Parallel()
		fullPEM := "before -----BEGIN RSA PRIVATE KEY-----\n" +
			"MIIEpAIBAAKCAQEA7V2SECRETPRIVATEKEYBODYLINE1234567890ABCDEF\n" +
			"-----END RSA PRIVATE KEY----- after"
		gotFull := RedactRoutineRunText(fullPEM)
		if strings.Contains(gotFull, "MIIEpAIBAAKCAQEA") || strings.Contains(gotFull, "END RSA PRIVATE KEY") {
			t.Fatalf("full PEM leaked body/footer: %q", gotFull)
		}
		if gotFull != "before [REDACTED] after" {
			t.Fatalf("unexpected full PEM output: %q", gotFull)
		}

		truncPEM := "before -----BEGIN PRIVATE KEY-----\nMIIEpAIBAAKCAQEA7V2TRUNCATEDBODY9999"
		gotTrunc := RedactRoutineRunText(truncPEM)
		if strings.Contains(gotTrunc, "MIIEpAIBAAKCAQEA") || strings.Contains(gotTrunc, "TRUNCATEDBODY") {
			t.Fatalf("truncated PEM leaked body: %q", gotTrunc)
		}
		if gotTrunc != "before [REDACTED]" {
			t.Fatalf("unexpected truncated PEM output: %q", gotTrunc)
		}
	})

	t.Run("preserves_normal_basic_english_prose", func(t *testing.T) {
		t.Parallel()
		prose := "Basic setup completed cleanly with 3 checks"
		if got := RedactRoutineRunText(prose); got != prose {
			t.Fatalf("RedactRoutineRunText altered benign prose: got %q, want %q", got, prose)
		}
	})

	t.Run("public_routine_run_error_from_terminal_redacts_detail", func(t *testing.T) {
		t.Parallel()
		rawTerm := json.RawMessage(`{"public_failure":{"code":"provider_error","detail":"Failed with sk-proj-LEAKEDKEY9876543210 at /Users/alice/.ssh/id_ed25519"}}`)
		got := PublicRoutineRunErrorFromTerminal("failed", rawTerm)
		if strings.Contains(got, "sk-proj-LEAKEDKEY9876543210") || strings.Contains(got, "/Users/alice") {
			t.Fatalf("PublicRoutineRunErrorFromTerminal leaked secret/path: %q", got)
		}
	})

	t.Run("redacts_tail_truncated_pem_slack_google_and_remaining_host_paths_1377", func(t *testing.T) {
		t.Parallel()
		pathCases := []struct {
			name   string
			input  string
			leaked string
		}{
			{"win_mixed_slash_1", `C:\Users/alice/.ssh/id_rsa`, "alice"},
			{"win_mixed_slash_2", `C:/Users\alice\.ssh\id_rsa`, "alice"},
			{"win_extended_unc", `\\?\UNC\fileserver\finance\payroll.xlsx`, "fileserver"},
			{"unix_named_tilde", `cat ~alice/.ssh/id_rsa`, "~alice"},
			{"url_encoded_unix_path", `path=%2FUsers%2Falice%2F.ssh%2Fid_rsa`, "alice"},
			{"deep_spaces_folder", `/Users/alice/My Very Long Folder Name/secret.txt`, "secret.txt"},
		}
		for _, tc := range pathCases {
			got := RedactRoutineRunText(tc.input)
			if strings.Contains(got, tc.leaked) {
				t.Errorf("%s: RedactRoutineRunText(%q) = %q, still contains %q", tc.name, tc.input, got, tc.leaked)
			}
		}

		tailPEM := "MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgw_HEAD_CUT_PEM_BODY_777\n-----END RSA PRIVATE KEY-----"
		if got := RedactRoutineRunText(tailPEM); strings.Contains(got, "HEAD_CUT_PEM_BODY_777") || strings.Contains(got, "END RSA PRIVATE KEY") {
			t.Errorf("tail-truncated PEM leaked: %q", got)
		}

		slack := "SLACK_TOKEN=xoxb-123456789012-123456789012-SuperSecretSlackToken"
		if got := RedactRoutineRunText(slack); strings.Contains(got, "SuperSecretSlackToken") {
			t.Errorf("Slack token leaked: %q", got)
		}

		google := "GEMINI_API_KEY=AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGqeJA"
		if got := RedactRoutineRunText(google); strings.Contains(got, "AIzaSyDaGmWKa4JsXZ") {
			t.Errorf("Google API key leaked: %q", got)
		}
	})
}
