package service

import (
	"context"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
)

func TestValidateSecurityPolicyNoNULBytes(t *testing.T) {
	t.Parallel()

	clean := SecurityPolicy{
		AllowedModelProviders: []string{"openai"},
		AllowedEgressCIDRs:    []string{"10.0.0.0/8"},
		AllowedMCPServers:     []string{"github"},
		LockedFields:          []string{"privacy_mode"},
		CustomRules: map[string]any{
			"privacy_org_regex_rules": []any{
				map[string]any{"id": "r1", "name": "Corp", "pattern": `ACME-\d{4}`, "category": "CORP_ID"},
			},
		},
	}
	if err := validateSecurityPolicyNoNULBytes(clean); err != nil {
		t.Fatalf("clean policy rejected: %v", err)
	}

	badNested := clean
	badNested.CustomRules = map[string]any{
		"nested": map[string]any{
			"note": "bad\x00value",
		},
	}
	if err := validateSecurityPolicyNoNULBytes(badNested); err == nil {
		t.Fatal("expected error for nested NUL string in custom_rules")
	}

	badKey := clean
	badKey.CustomRules = map[string]any{"bad\x00key": "ok"}
	if err := validateSecurityPolicyNoNULBytes(badKey); err == nil {
		t.Fatal("expected error for NUL key in custom_rules")
	}

	badProvider := clean
	badProvider.AllowedModelProviders = []string{"open\x00ai"}
	if err := validateSecurityPolicyNoNULBytes(badProvider); err == nil {
		t.Fatal("expected error for NUL in allowed_model_providers")
	}
}

func TestSanitizePostLoginPathRejectsControlsAndOpenRedirects(t *testing.T) {
	t.Parallel()

	badCases := []string{
		"",
		"/",
		"//evil.example/phish",
		"/\t/evil.example/phish",
		"/\x09/evil.example/phish",
		"/\x00evil",
		"/foo\x7fbar",
		"/foo\r\nLocation: https://evil.example",
		`/foo\evil.example`,
		"https://evil.example/phish",
	}
	for _, raw := range badCases {
		if got := sanitizePostLoginPath(raw); got != "/" {
			t.Fatalf("sanitizePostLoginPath(%q) = %q, want \"/\"", raw, got)
		}
	}
	if got := sanitizePostLoginPath("/rooms/room_1?tab=chat#top"); got != "/rooms/room_1?tab=chat#top" {
		t.Fatalf("valid post-login path altered: %q", got)
	}
}

func TestEnterpriseNULByteValidationAndPG22021Mapping(t *testing.T) {
	t.Parallel()

	pg22021 := &pgconn.PgError{Code: "22021", Message: `invalid byte sequence for encoding "UTF8": 0x00`}
	if mapped := mapPGError(pg22021); !errors.Is(mapped, ErrInvalidInput) {
		t.Fatalf("mapPGError(22021) = %v, want ErrInvalidInput", mapped)
	}
	pg22P05 := &pgconn.PgError{Code: "22P05", Message: `unsupported Unicode escape sequence`}
	if mapped := mapPGError(pg22P05); !errors.Is(mapped, ErrInvalidInput) {
		t.Fatalf("mapPGError(22P05) = %v, want ErrInvalidInput", mapped)
	}

	svc := &Service{}
	ctx := context.Background()

	if _, err := svc.StartOIDCLogin(ctx, StartOIDCLoginInput{ProviderSlugOrID: "corp\x00nul"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("StartOIDCLogin NUL slug err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.StartOIDCLogin(ctx, StartOIDCLoginInput{ProviderSlugOrID: "corp", PostLoginPath: "/\x00evil"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("StartOIDCLogin NUL post_login_path err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.AcceptInvitation(ctx, AcceptInvitationInput{InviteToken: "inv_1", DisplayName: "Bad\x00Name"}, AuditActor{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("AcceptInvitation NUL display_name err=%v want ErrInvalidInput", err)
	}
	nulDept := "eng\x00nul"
	if _, err := svc.UpdateMember(ctx, "ten_1", "mem_1", UpdateMemberInput{Department: &nulDept}, AuditActor{Role: RoleOwner}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("UpdateMember NUL department err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.OffboardMember(ctx, "ten_1", "mem_1", "bye\x00nul", AuditActor{Role: RoleOwner}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("OffboardMember NUL reason err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.ListAuditEvents(ctx, "ten_1", AuditListFilter{Action: "a\x00b"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ListAuditEvents NUL action err=%v want ErrInvalidInput", err)
	}
}
