package agentcredential

import (
	"errors"
	"strings"
	"testing"
	"time"
)

func TestSignAndVerifyRunTokenRoundTripAndRejections(t *testing.T) {
	key := []byte("0123456789abcdef0123456789abcdef")
	now := time.Date(2026, 12, 5, 12, 0, 0, 0, time.UTC)

	base := RunTokenClaims{
		JTI:                "rtok_1",
		TenantID:           "tenant_1",
		AgentActorID:       "actor_agent_1",
		AgentID:            "agent_mgmt_1",
		RunID:              "run_1",
		ContextKind:        ContextKindRoom,
		ContextID:          "room_1",
		PolicyMode:         PolicyModeDefault,
		ExternalNonOwner:   true,
		AskerDisplayName:   "External Alice",
		AgentDisplayName:   "Helper Bot",
		AssignmentRevision: 3,
		IssuedAt:           now.Unix(),
		ExpiresAt:          now.Add(DefaultRunTokenTTL).Unix(),
	}

	token, err := SignRunToken(key, base)
	if err != nil {
		t.Fatalf("SignRunToken: %v", err)
	}
	if !IsRunToken(token) {
		t.Fatalf("IsRunToken(%q) = false", token)
	}
	if ValidToken(token) {
		t.Fatalf("ValidToken(%q) must be false for th_run_* tokens", token)
	}

	claims, err := ParseAndVerifyRunToken(key, token, now.Add(time.Minute))
	if err != nil {
		t.Fatalf("ParseAndVerifyRunToken: %v", err)
	}
	if claims.RunID != "run_1" || claims.ContextKind != ContextKindRoom || claims.ContextID != "room_1" ||
		claims.PolicyMode != PolicyModeDefault || !claims.ExternalNonOwner ||
		claims.AskerDisplayName != "External Alice" || claims.AgentDisplayName != "Helper Bot" ||
		claims.AssignmentRevision != 3 {
		t.Fatalf("unexpected verified claims: %+v", claims)
	}

	// Expired token must fail immediately.
	if _, err := ParseAndVerifyRunToken(key, token, now.Add(DefaultRunTokenTTL)); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expired token error = %v, want ErrInvalid", err)
	}
	// Wrong signing key must fail.
	if _, err := ParseAndVerifyRunToken([]byte("different-signing-key-32-bytes!!"), token, now.Add(time.Minute)); !errors.Is(err, ErrInvalid) {
		t.Fatalf("wrong key error = %v, want ErrInvalid", err)
	}
	// Tampered signature must fail.
	tampered := token[:len(token)-1] + "A"
	if tampered == token {
		tampered = token[:len(token)-1] + "B"
	}
	if _, err := ParseAndVerifyRunToken(key, tampered, now.Add(time.Minute)); !errors.Is(err, ErrInvalid) {
		t.Fatalf("tampered signature error = %v, want ErrInvalid", err)
	}
	// Durable th_agent_* token must never verify as th_run_*.
	if _, err := ParseAndVerifyRunToken(key, "th_agent_"+strings.Repeat("a", 43), now); !errors.Is(err, ErrInvalid) {
		t.Fatalf("th_agent token verified as run token: %v", err)
	}
}

func TestSignRunTokenEnforcesClaimInvariants(t *testing.T) {
	key := []byte("0123456789abcdef0123456789abcdef")
	now := time.Date(2026, 12, 5, 12, 0, 0, 0, time.UTC)

	valid := func() RunTokenClaims {
		return RunTokenClaims{
			JTI:                "rtok_1",
			TenantID:           "tenant_1",
			AgentActorID:       "actor_agent_1",
			AgentID:            "agent_mgmt_1",
			RunID:              "run_1",
			ContextKind:        ContextKindTask,
			ContextID:          "task_1",
			ParticipantTaskID:  "task_1",
			PolicyMode:         PolicyModeDefault,
			AssignmentRevision: 1,
			IssuedAt:           now.Unix(),
			ExpiresAt:          now.Add(15 * time.Minute).Unix(),
		}
	}

	if tok, err := SignRunToken(key, valid()); err != nil || !IsRunToken(tok) {
		t.Fatalf("valid task claims rejected: %q, %v", tok, err)
	}

	lookAround := valid()
	lookAround.ContextKind = ContextKindLookAround
	lookAround.ContextID = "lookaround_run_1"
	lookAround.ParticipantTaskID = ""
	lookAround.PolicyMode = PolicyModeReadOnlySweep
	if tok, err := SignRunToken(key, lookAround); err != nil || !IsRunToken(tok) {
		t.Fatalf("valid look_around claims rejected: %q, %v", tok, err)
	}

	cases := map[string]func(*RunTokenClaims){
		"missing jti":          func(c *RunTokenClaims) { c.JTI = "" },
		"missing run_id":       func(c *RunTokenClaims) { c.RunID = "" },
		"invalid context_kind": func(c *RunTokenClaims) { c.ContextKind = "agent" },
		"invalid policy_mode":  func(c *RunTokenClaims) { c.PolicyMode = "admin" },
		"task mismatched pid":  func(c *RunTokenClaims) { c.ParticipantTaskID = "other_task" },
		"room with pid":        func(c *RunTokenClaims) { c.ContextKind = ContextKindRoom; c.ContextID = "room_1" },
		"look_around default": func(c *RunTokenClaims) {
			c.ContextKind = ContextKindLookAround
			c.ParticipantTaskID = ""
			c.PolicyMode = PolicyModeDefault
		},
		"exp before iat":      func(c *RunTokenClaims) { c.ExpiresAt = c.IssuedAt },
		"negative revision":   func(c *RunTokenClaims) { c.AssignmentRevision = -1 },
		"non-positive issued": func(c *RunTokenClaims) { c.IssuedAt = 0 },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			c := valid()
			mutate(&c)
			if _, err := SignRunToken(key, c); !errors.Is(err, ErrInvalid) {
				t.Fatalf("case %s: err = %v, want ErrInvalid", name, err)
			}
		})
	}
}

func TestParseExternalTaintAndAttributionRoundTrip(t *testing.T) {
	if got := ParseExternalTaint(nil); got.Tainted {
		t.Fatalf("nil taint parsed as tainted: %+v", got)
	}
	if got := ParseExternalTaint([]byte(`{"tainted":false}`)); got.Tainted {
		t.Fatalf("false taint parsed as tainted: %+v", got)
	}
	if got := ParseExternalTaint([]byte(`not-json`)); got.Tainted {
		t.Fatalf("invalid json parsed as tainted: %+v", got)
	}

	raw := []byte(`{"tainted":true,"provider":"feishu","link_id":"link_1","asker_external_user_id":"ou_1","asker_display_name":"Bob","agent_display_name":"Bot"}`)
	parsed := ParseExternalTaint(raw)
	if !parsed.Tainted || parsed.Provider != "feishu" || parsed.LinkID != "link_1" || parsed.AskerDisplayName != "Bob" {
		t.Fatalf("unexpected parsed taint: %+v", parsed)
	}
	attr := parsed.Attribution()
	if !attr.ExternalNonOwner || attr.AskerDisplayName != "Bob" || attr.AgentDisplayName != "Bot" {
		t.Fatalf("unexpected attribution: %+v", attr)
	}
	back := attr.ToTaint("parent_run_1")
	if !back.Tainted || back.InheritedFromRunID != "parent_run_1" || back.LinkID != "link_1" {
		t.Fatalf("unexpected round-tripped taint: %+v", back)
	}
}
