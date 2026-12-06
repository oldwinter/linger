package agentcredential

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

func validTestRunTokenClaims(now time.Time) RunTokenClaims {
	return RunTokenClaims{
		JTI:                "run_token_0123456789abcdef0123456789abcdef",
		TenantID:           "tenant_acme",
		AgentActorID:       "actor_agent_1",
		AgentID:            "agent_mgmt_1",
		RunID:              "run_123",
		ContextKind:        ContextKindRoom,
		ContextID:          "room_1",
		PolicyMode:         PolicyModeDefault,
		ExternalNonOwner:   true,
		AskerDisplayName:   "External Bob",
		AgentDisplayName:   "CodeBot",
		AssignmentRevision: 4,
		IAT:                now.Unix(),
		EXP:                now.Add(15 * time.Minute).Unix(),
	}
}

func TestRunTokenSignVerifyAndTamperRejection(t *testing.T) {
	signingKey := []byte("0123456789abcdef0123456789abcdef")
	otherKey := []byte("fedcba9876543210fedcba9876543210")
	now := time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)

	claims := validTestRunTokenClaims(now)
	token, err := SignRunToken(signingKey, claims)
	if err != nil {
		t.Fatalf("SignRunToken() error = %v", err)
	}
	if !ValidRunTokenFormat(token) {
		t.Fatalf("ValidRunTokenFormat(%q) = false", token)
	}
	if ValidToken(token) {
		t.Fatalf("ValidToken(%q) = true; th_run_* must never be treated as th_agent_*", token)
	}

	parsed, err := ParseAndVerifyRunToken(token, signingKey, now.Add(time.Minute))
	if err != nil {
		t.Fatalf("ParseAndVerifyRunToken() error = %v", err)
	}
	if parsed != claims {
		t.Fatalf("parsed claims = %+v, want %+v", parsed, claims)
	}

	// Tampered payload or signature, wrong signing key, expired token, future iat.
	parts := strings.SplitN(strings.TrimPrefix(token, RunTokenPrefix), ".", 2)
	tamperedPayload := RunTokenPrefix + "A" + parts[0][1:] + "." + parts[1]
	tamperedSig := RunTokenPrefix + parts[0] + ".A" + parts[1][1:]

	for name, check := range map[string]func() error{
		"wrong signing key": func() error {
			_, err := ParseAndVerifyRunToken(token, otherKey, now)
			return err
		},
		"empty signing key": func() error {
			_, err := ParseAndVerifyRunToken(token, nil, now)
			return err
		},
		"tampered payload": func() error {
			_, err := ParseAndVerifyRunToken(tamperedPayload, signingKey, now)
			return err
		},
		"tampered signature": func() error {
			_, err := ParseAndVerifyRunToken(tamperedSig, signingKey, now)
			return err
		},
		"expired at exp boundary": func() error {
			_, err := ParseAndVerifyRunToken(token, signingKey, time.Unix(claims.EXP, 0).UTC())
			return err
		},
		"expired past exp": func() error {
			_, err := ParseAndVerifyRunToken(token, signingKey, now.Add(16*time.Minute))
			return err
		},
		"issued far in future": func() error {
			_, err := ParseAndVerifyRunToken(token, signingKey, now.Add(-2*time.Minute))
			return err
		},
		"legacy th_agent prefix": func() error {
			_, err := ParseAndVerifyRunToken("th_agent_"+strings.Repeat("a", 43), signingKey, now)
			return err
		},
	} {
		if err := check(); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: err = %v, want ErrInvalid", name, err)
		}
	}
}

func TestRunTokenClaimInvariants(t *testing.T) {
	signingKey := []byte("0123456789abcdef0123456789abcdef")
	now := time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)

	t.Run("task context requires matching participant_task_id", func(t *testing.T) {
		c := validTestRunTokenClaims(now)
		c.ContextKind = ContextKindTask
		c.ContextID = "workitem_1"
		c.ParticipantTaskID = "workitem_1"
		if _, err := SignRunToken(signingKey, c); err != nil {
			t.Fatalf("valid task claims rejected: %v", err)
		}
		c.ParticipantTaskID = ""
		if _, err := SignRunToken(signingKey, c); !errors.Is(err, ErrInvalid) {
			t.Fatalf("missing participant_task_id err = %v, want ErrInvalid", err)
		}
		c.ParticipantTaskID = "workitem_other"
		if _, err := SignRunToken(signingKey, c); !errors.Is(err, ErrInvalid) {
			t.Fatalf("mismatched participant_task_id err = %v, want ErrInvalid", err)
		}
	})

	t.Run("look_around context requires read_only_sweep policy_mode", func(t *testing.T) {
		c := validTestRunTokenClaims(now)
		c.ContextKind = ContextKindLookAround
		c.ContextID = "la_run_1"
		c.PolicyMode = PolicyModeReadOnlySweep
		if _, err := SignRunToken(signingKey, c); err != nil {
			t.Fatalf("valid look_around claims rejected: %v", err)
		}
		c.PolicyMode = PolicyModeDefault
		if _, err := SignRunToken(signingKey, c); !errors.Is(err, ErrInvalid) {
			t.Fatalf("look_around with default policy err = %v, want ErrInvalid", err)
		}
	})

	t.Run("room context rejects participant_task_id and unsupported policy_mode", func(t *testing.T) {
		c := validTestRunTokenClaims(now)
		c.ParticipantTaskID = "workitem_1"
		if _, err := SignRunToken(signingKey, c); !errors.Is(err, ErrInvalid) {
			t.Fatalf("room with participant_task_id err = %v, want ErrInvalid", err)
		}
		c.ParticipantTaskID = ""
		c.PolicyMode = "admin"
		if _, err := SignRunToken(signingKey, c); !errors.Is(err, ErrInvalid) {
			t.Fatalf("unsupported policy_mode err = %v, want ErrInvalid", err)
		}
	})

	t.Run("overlong display names are deterministically truncated", func(t *testing.T) {
		c := validTestRunTokenClaims(now)
		c.AskerDisplayName = strings.Repeat("a", 300)
		c.AgentDisplayName = strings.Repeat("b", 300)
		token, err := SignRunToken(signingKey, c)
		if err != nil {
			t.Fatalf("SignRunToken() with long names error = %v", err)
		}
		parsed, err := ParseAndVerifyRunToken(token, signingKey, now)
		if err != nil {
			t.Fatalf("ParseAndVerifyRunToken() error = %v", err)
		}
		if len([]rune(parsed.AskerDisplayName)) != maxRunTokenDisplayRunes || len([]rune(parsed.AgentDisplayName)) != maxRunTokenDisplayRunes {
			t.Fatalf("truncated rune lengths = (%d, %d), want %d", len([]rune(parsed.AskerDisplayName)), len([]rune(parsed.AgentDisplayName)), maxRunTokenDisplayRunes)
		}
	})
}

func TestExchangeBootstrapRejectsRunToken(t *testing.T) {
	signingKey := []byte("0123456789abcdef0123456789abcdef")
	now := time.Now().UTC()
	runToken, err := SignRunToken(signingKey, validTestRunTokenClaims(now))
	if err != nil {
		t.Fatal(err)
	}
	svc := NewWithSigningKey(nil, signingKey)
	if _, err := svc.ExchangeBootstrapForRunToken(context.Background(), runToken, IssueRunTokenInput{RunID: "run_next"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("ExchangeBootstrapForRunToken(th_run_*) = %v, want ErrInvalid", err)
	}
}
