package directgoogle

import (
	"errors"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
)

func TestFourTierGuardrailsNeverDowngradeSecurity(t *testing.T) {
	// Every outbound/mutating Google action must be TierConfirmStrict with
	// CanRemember=false even when write_policy is "always_allow".
	strictSlugs := []string{
		"GMAIL_SEND_EMAIL",
		"GMAIL_SEND_DRAFT",
		"GMAIL_REPLY_TO_THREAD",
		"GMAIL_BATCH_MODIFY_MESSAGES",
		"GOOGLECALENDAR_CREATE_EVENT",
		"GOOGLECALENDAR_PATCH_EVENT",
		"GOOGLECALENDAR_UPDATE_EVENT",
		"GOOGLECALENDAR_DELETE_EVENT",
		"GOOGLEDRIVE_SHARE_FILE",
		"GOOGLEDRIVE_CREATE_PERMISSION",
		"GOOGLEDRIVE_DELETE_FILE",
		"GOOGLEDRIVE_RESUMABLE_UPLOAD",
		// Unknown / unreviewed Google slug must also fail closed.
		"GOOGLEDRIVE_UNKNOWN_MUTATION",
	}
	for _, slug := range strictSlugs {
		for _, policy := range []string{"", externalsource.WritePolicyAuto, externalsource.WritePolicyAlwaysAllow, externalsource.WritePolicyAlwaysAsk} {
			decision := EvaluateGuardrail(slug, policy)
			if decision.Tier != TierConfirmStrict {
				t.Fatalf("%s (policy=%q): tier = %q, want %q", slug, policy, decision.Tier, TierConfirmStrict)
			}
			if !decision.Hold {
				t.Fatalf("%s (policy=%q): Hold = false, want true", slug, policy)
			}
			if decision.CanRemember {
				t.Fatalf("%s (policy=%q): CanRemember = true, want false", slug, policy)
			}
			if decision.AuthMode != AuthModeDirectOAuth {
				t.Fatalf("%s: auth_mode = %q, want %q", slug, decision.AuthMode, AuthModeDirectOAuth)
			}
		}
	}

	// Read-only operations execute immediately.
	for _, slug := range []string{"GMAIL_FETCH_EMAILS", "GOOGLECALENDAR_EVENTS_LIST", "GOOGLEDRIVE_FIND_FILE"} {
		decision := EvaluateGuardrail(slug, externalsource.WritePolicyAlwaysAsk)
		if decision.Tier != TierReadOnly || decision.Hold {
			t.Fatalf("%s: got %+v, want read_only without hold", slug, decision)
		}
	}

	// Safe preparatory draft creation respects always_ask and runs directly on auto.
	autoDraft := EvaluateGuardrail("GMAIL_CREATE_EMAIL_DRAFT", externalsource.WritePolicyAuto)
	if autoDraft.Tier != TierDirectWrite || autoDraft.Hold {
		t.Fatalf("GMAIL_CREATE_EMAIL_DRAFT on auto = %+v, want direct_write without hold", autoDraft)
	}
	askDraft := EvaluateGuardrail("GMAIL_CREATE_EMAIL_DRAFT", externalsource.WritePolicyAlwaysAsk)
	if askDraft.Tier != TierDirectWrite || !askDraft.Hold {
		t.Fatalf("GMAIL_CREATE_EMAIL_DRAFT on always_ask = %+v, want held direct_write", askDraft)
	}
}

func TestSHA256DraftLockingRejectsTampering(t *testing.T) {
	original := DraftSnapshot{
		DraftID:  "draft-42",
		To:       []string{"bob@example.test", "alice@example.test"},
		Subject:  "Q4 Budget",
		BodyText: "Approved for $10,000.",
	}
	confirmed, decision, err := PrepareConfirmation(
		"conn_direct_1",
		"GMAIL_SEND_DRAFT",
		externalsource.WritePolicyAlwaysAllow,
		map[string]any{"draft_id": "draft-42"},
		&original,
	)
	if err != nil {
		t.Fatalf("PrepareConfirmation: %v", err)
	}
	if !decision.Hold || decision.CanRemember || !decision.RequiresDraftLock {
		t.Fatalf("unexpected guardrail decision: %+v", decision)
	}
	if !strings.HasPrefix(confirmed.DraftDigest, "sha256:") || !strings.HasPrefix(confirmed.ActionDigest, "sha256:") {
		t.Fatalf("expected sha256 digests, got %+v", confirmed)
	}

	// Equivalent draft (even with reordered recipients) passes verification.
	reordered := original
	reordered.To = []string{"alice@example.test", "bob@example.test"}
	if err := VerifyConfirmedExecution(confirmed, &reordered); err != nil {
		t.Fatalf("VerifyConfirmedExecution valid draft failed: %v", err)
	}

	// Mutating the draft body after confirmation card posting MUST fail with ErrDraftChanged.
	tampered := original
	tampered.BodyText = "Approved for $999,000."
	if err := VerifyConfirmedExecution(confirmed, &tampered); !errors.Is(err, ErrDraftChanged) {
		t.Fatalf("tampered draft error = %v, want ErrDraftChanged", err)
	}

	// Mutating confirmation arguments must fail with ErrDigestMismatch.
	mutatedConfirmed := confirmed
	mutatedConfirmed.Arguments = map[string]any{"draft_id": "draft-99"}
	if err := VerifyConfirmedExecution(mutatedConfirmed, &original); !errors.Is(err, ErrDigestMismatch) {
		t.Fatalf("tampered action error = %v, want ErrDigestMismatch", err)
	}

	// Attempting to prepare GMAIL_SEND_DRAFT without a draft snapshot must fail.
	if _, _, err := PrepareConfirmation("conn_direct_1", "GMAIL_SEND_DRAFT", externalsource.WritePolicyAuto, map[string]any{}, nil); !errors.Is(err, ErrInvalid) {
		t.Fatalf("missing draft snapshot error = %v, want ErrInvalid", err)
	}
}
