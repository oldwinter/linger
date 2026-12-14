package reminder

import (
	"strings"
	"testing"
)

func TestRoutineRunAndFireDetailSecretRedaction1299(t *testing.T) {
	t.Parallel()

	t.Run("formatFireDetail_and_precheck_sanitizers_redact_secrets_and_host_paths", func(t *testing.T) {
		t.Parallel()
		raw := "exit 1: auth failed token=sk-proj-LEAKEDKEY9876543210 " +
			"header=Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload123.sig456 " +
			"hook=whsec_SUPERSECRETWEBHOOK999 " +
			"file=/Users/alice/.ssh/id_ed25519"

		for label, got := range map[string]string{
			"formatFireDetail":       formatFireDetail(raw),
			"sanitizePrecheckDetail": sanitizePrecheckDetail([]byte(raw), false),
			"formatPrecheckDetail":   formatPrecheckDetail("exit 1", []byte(raw), false),
			"sanitizePrecheckOutput": sanitizePrecheckOutput(raw, false),
		} {
			for _, leaked := range []string{
				"sk-proj-LEAKEDKEY9876543210",
				"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
				"whsec_SUPERSECRETWEBHOOK999",
				"/Users/alice/.ssh/id_ed25519",
			} {
				if strings.Contains(got, leaked) {
					t.Errorf("%s leaked %q in %q", label, leaked, got)
				}
			}
			if !strings.Contains(got, "[REDACTED]") || !strings.Contains(got, "[redacted-path]") {
				t.Errorf("%s missing redaction placeholders: %q", label, got)
			}
		}
	})

	t.Run("SanitizeTriggerPayloadSummary_redacts_full_and_truncated_PEM_bodies", func(t *testing.T) {
		t.Parallel()
		fullPEM := "before -----BEGIN RSA PRIVATE KEY-----\n" +
			"MIIEpAIBAAKCAQEA7V2SECRETPRIVATEKEYBODYLINE1234567890ABCDEF\n" +
			"-----END RSA PRIVATE KEY----- after"
		gotFull := SanitizeTriggerPayloadSummary(fullPEM)
		if strings.Contains(gotFull, "MIIEpAIBAAKCAQEA") || strings.Contains(gotFull, "END RSA PRIVATE KEY") {
			t.Fatalf("SanitizeTriggerPayloadSummary(full PEM) leaked body/footer: %q", gotFull)
		}
		if gotFull != "before [REDACTED] after" {
			t.Fatalf("SanitizeTriggerPayloadSummary(full PEM) = %q, want %q", gotFull, "before [REDACTED] after")
		}

		truncPEM := "before -----BEGIN PRIVATE KEY-----\nMIIEpAIBAAKCAQEA7V2TRUNCATEDBODY123456"
		gotTrunc := SanitizeTriggerPayloadSummary(truncPEM)
		if strings.Contains(gotTrunc, "MIIEpAIBAAKCAQEA") || strings.Contains(gotTrunc, "TRUNCATEDBODY") {
			t.Fatalf("SanitizeTriggerPayloadSummary(truncated PEM) leaked body: %q", gotTrunc)
		}
		if gotTrunc != "before [REDACTED]" {
			t.Fatalf("SanitizeTriggerPayloadSummary(truncated PEM) = %q, want %q", gotTrunc, "before [REDACTED]")
		}

		jsonPayload := `{"note":"-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEILEAKEDKEYBODY9999\n-----END EC PRIVATE KEY-----","path":"/Users/alice/.ssh/id_rsa"}`
		gotJSON := SanitizeTriggerPayloadSummary(jsonPayload)
		if strings.Contains(gotJSON, "MHcCAQEEILEAKEDKEYBODY9999") || strings.Contains(gotJSON, "/Users/alice") {
			t.Fatalf("SanitizeTriggerPayloadSummary(JSON PEM+path) leaked secret: %q", gotJSON)
		}
	})
}
