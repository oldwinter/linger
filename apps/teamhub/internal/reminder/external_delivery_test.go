package reminder

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
)

func TestParseResultsToShorthandAndNormalize(t *testing.T) {
	t.Parallel()

	t.Run("valid local and external shorthands", func(t *testing.T) {
		cases := []struct {
			raw        string
			wantMode   string
			wantTarget string
		}{
			{"", ResultsToRoom, ""},
			{"room", ResultsToRoom, ""},
			{"thread", ResultsToThread, ""},
			{"none", ResultsToNone, ""},
			{"channel:C01234ABC", ResultsToExternalChannel, "channel:C01234ABC"},
			{"channel:#C01234ABC", ResultsToExternalChannel, "channel:C01234ABC"},
			{"channel:ecb_1:C01234ABC", ResultsToExternalChannel, "channel:ecb_1:C01234ABC"},
			{"linear:eng-42", ResultsToLinearIssue, "linear:ENG-42"},
			{"linear:https://linear.app/acme/issue/eng-99/fix-bug", ResultsToLinearIssue, "linear:ENG-99"},
		}
		for _, tc := range cases {
			mode, target, err := ParseResultsToShorthand(tc.raw)
			if err != nil {
				t.Fatalf("ParseResultsToShorthand(%q) unexpected error: %v", tc.raw, err)
			}
			if mode != tc.wantMode {
				t.Fatalf("ParseResultsToShorthand(%q) mode = %q, want %q", tc.raw, mode, tc.wantMode)
			}
			gotTarget := ""
			if target != nil {
				gotTarget = *target
			}
			if gotTarget != tc.wantTarget {
				t.Fatalf("ParseResultsToShorthand(%q) target = %q, want %q", tc.raw, gotTarget, tc.wantTarget)
			}
		}
	})

	t.Run("rejects invalid targets and mismatched local modes", func(t *testing.T) {
		badTarget := "channel:C123"
		if _, _, err := NormalizeResultsToSpec(ResultsToRoom, &badTarget); !errors.Is(err, ErrExternalDeliveryInvalid) {
			t.Fatalf("room with target = %v, want ErrExternalDeliveryInvalid", err)
		}
		if _, _, err := NormalizeResultsToSpec(ResultsToExternalChannel, nil); !errors.Is(err, ErrExternalDeliveryInvalid) {
			t.Fatalf("external_channel without target = %v, want ErrExternalDeliveryInvalid", err)
		}
		if _, _, err := NormalizeResultsToSpec(ResultsToLinearIssue, nil); !errors.Is(err, ErrExternalDeliveryInvalid) {
			t.Fatalf("linear_issue without target = %v, want ErrExternalDeliveryInvalid", err)
		}
		for _, bad := range []string{
			"channel:",
			"channel:foo/bar",
			"channel:foo bar",
			"linear:",
			"linear:not-an-issue",
			"linear:ENG-0",
			"linear:TEAM_BAD-1",
			"linear:ABCDEFGHIJKLMNOPQ-1",
			"channel:xoxb-1234567890-secret",
			"channel:lin_api_secret123456789",
			"linear:https://evil.example.com/acme/issue/ENG-1",
			"webhook:wh_123",
		} {
			if _, _, err := ParseResultsToShorthand(bad); !errors.Is(err, ErrOrchestrationModeInvalid) {
				t.Fatalf("ParseResultsToShorthand(%q) = %v, want ErrOrchestrationModeInvalid", bad, err)
			}
		}
	})

	t.Run("orchestration combinations require agent mention for external results_to", func(t *testing.T) {
		if err := ValidateOrchestrationCombination(RunsInRoom, ResultsToExternalChannel, false); !errors.Is(err, ErrOrchestrationModeInvalid) {
			t.Fatalf("external_channel without mention = %v, want ErrOrchestrationModeInvalid", err)
		}
		if err := ValidateOrchestrationCombination(RunsInRoom, ResultsToLinearIssue, false); !errors.Is(err, ErrOrchestrationModeInvalid) {
			t.Fatalf("linear_issue without mention = %v, want ErrOrchestrationModeInvalid", err)
		}
		if err := ValidateOrchestrationCombination(RunsInRoom, ResultsToExternalChannel, true); err != nil {
			t.Fatalf("external_channel with mention failed: %v", err)
		}
		if err := ValidateOrchestrationCombination(RunsInFreshSession, ResultsToLinearIssue, true); err != nil {
			t.Fatalf("fresh_session + linear_issue with mention failed: %v", err)
		}
		if err := ValidateOrchestrationCombination(RunsInNewThread, ResultsToExternalChannel, true); !errors.Is(err, ErrOrchestrationModeInvalid) {
			t.Fatalf("new_thread + external_channel = %v, want ErrOrchestrationModeInvalid", err)
		}
	})

	t.Run("secret redaction strips provider tokens before external send", func(t *testing.T) {
		raw := "Report: Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig xoxb-1234567890-abcdefghijkl lin_api_abcdef123456789012345678 ghp_1234567890abcdefghijklmnopqrstuvwxyz wh_0123456789abcdef"
		cleaned := redactRunTextSecrets(raw)
		for _, leaked := range []string{"eyJhbGciOiJIUzI1NiJ9", "xoxb-", "lin_api_", "ghp_", "wh_0123456789abcdef"} {
			if strings.Contains(cleaned, leaked) {
				t.Fatalf("redacted text still contains %q: %q", leaked, cleaned)
			}
		}
	})

	t.Run("sanitizes targets and never leaks raw provider error prose", func(t *testing.T) {
		if got := SanitizeExternalDeliveryTarget("channel:T_ACME:C_OPS"); got != "channel:T_ACME:C_OPS" {
			t.Fatalf("SanitizeExternalDeliveryTarget valid = %q", got)
		}
		for _, unsafe := range []string{
			"channel:xoxb-1234567890-abcdef",
			"channel:https://hooks.slack.com/services/T1/B1/SECRET",
			"linear:lin_api_secret1234567890",
			"channel:bad/path",
		} {
			got := SanitizeExternalDeliveryTarget(unsafe)
			if strings.Contains(got, "xoxb-") || strings.Contains(got, "SECRET") || strings.Contains(got, "lin_api_") || strings.Contains(got, "bad/path") {
				t.Fatalf("SanitizeExternalDeliveryTarget(%q) leaked raw input: %q", unsafe, got)
			}
		}

		// Structured Linear GraphQL permission denial maps to provider_permission_denied without prose.
		code, detail, permanent, definiteNotSent := classifyExternalDeliveryError(&composio.LinearGraphQLError{Code: "FORBIDDEN"})
		if code != "provider_permission_denied" || !permanent || !definiteNotSent {
			t.Fatalf("Linear FORBIDDEN = (%q,%q,perm=%v,notSent=%v)", code, detail, permanent, definiteNotSent)
		}
		// Arbitrary provider prose containing "secret_internal_stack" must never leak into safeDetail.
		rawErr := errors.New("upstream 500: secret_internal_stack token=xoxb-leak")
		code, detail, permanent, definiteNotSent = classifyExternalDeliveryError(rawErr)
		if permanent || definiteNotSent || strings.Contains(detail, "secret_internal_stack") || strings.Contains(detail, "xoxb-leak") {
			t.Fatalf("ambiguous provider error leaked or misclassified: (%q,%q,perm=%v,notSent=%v)", code, detail, permanent, definiteNotSent)
		}
		// Rate limit maps to retryable definiteNotSent.
		code, detail, permanent, definiteNotSent = classifyExternalDeliveryError(&composio.RateLimitError{RetryAfter: 30 * time.Second})
		if code != "provider_rate_limited" || permanent || !definiteNotSent {
			t.Fatalf("rate limit classification = (%q,%q,perm=%v,notSent=%v)", code, detail, permanent, definiteNotSent)
		}
		// R2-P2-9: Unknown Linear GraphQL extension codes must downgrade to linear_provider_error.
		code, detail, permanent, definiteNotSent = classifyExternalDeliveryError(&composio.LinearGraphQLError{Code: "CUSTOM_CUSTOMER_SECRET_999"})
		if code != "linear_provider_error" || permanent || definiteNotSent || strings.Contains(detail, "CUSTOM_CUSTOMER_SECRET_999") {
			t.Fatalf("unknown Linear extension code leaked or misclassified: (%q,%q,perm=%v,notSent=%v)", code, detail, permanent, definiteNotSent)
		}
	})
}
