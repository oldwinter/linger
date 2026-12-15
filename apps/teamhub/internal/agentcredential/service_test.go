package agentcredential

import (
	"crypto/sha256"
	"errors"
	"strings"
	"testing"
)

func TestAgentCredentialIsStableOpaqueIdentity(t *testing.T) {
	first, digest, err := newToken()
	if err != nil || !ValidToken(first) || len(digest) != sha256.Size {
		t.Fatalf("invalid credential: valid=%v digest=%d err=%v", ValidToken(first), len(digest), err)
	}
	second, _, err := newToken()
	if err != nil || first == second {
		t.Fatal("credentials must have independent random secrets")
	}
	for _, invalid := range []string{"", "th_agent_", "mcp_ctx_" + first[9:], first + "=", first[:len(first)-1] + "/"} {
		if ValidToken(invalid) {
			t.Fatal("accepted malformed credential")
		}
	}
}

func TestExpectedIdentityConstrainsButNeverGrants(t *testing.T) {
	p := Principal{TenantID: "tenant-a", AgentID: "agent-a"}
	if err := validateExpectedIdentity(WithExpectedIdentity(t.Context(), "tenant-a", "agent-a"), p); err != nil {
		t.Fatal(err)
	}
	if err := validateExpectedIdentity(WithExpectedIdentity(t.Context(), "tenant-a", "agent-b"), p); !errors.Is(err, ErrForbidden) {
		t.Fatalf("cross agent expected=%v", err)
	}
	if err := validateExpectedIdentity(WithExpectedIdentity(t.Context(), "tenant-b", "agent-a"), p); !errors.Is(err, ErrForbidden) {
		t.Fatalf("cross tenant expected=%v", err)
	}
	if err := validateExpectedIdentity(t.Context(), p); err != nil {
		t.Fatal(err)
	}
}

func TestResolvePrincipalSponsorActorID(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name             string
		agentType        string
		represented      string
		artifactOwner    string
		createdBy        string
		wantSponsorActor string
	}{
		{
			name:             "admin provisioned anotherme binds sponsor to represented human not creator",
			agentType:        "anotherme",
			represented:      "actor_bob",
			artifactOwner:    "actor_bob",
			createdBy:        "actor_admin",
			wantSponsorActor: "actor_bob",
		},
		{
			name:             "anotherme falls back to represented human if artifact owner blank",
			agentType:        "anotherme",
			represented:      "actor_bob",
			artifactOwner:    "",
			createdBy:        "actor_admin",
			wantSponsorActor: "actor_bob",
		},
		{
			name:             "anotherme fails closed when both artifact owner and represented human are blank",
			agentType:        "anotherme",
			represented:      "",
			artifactOwner:    "",
			createdBy:        "actor_admin",
			wantSponsorActor: "",
		},
		{
			name:             "general agent keeps created_by sponsor even when unbound",
			agentType:        "general",
			represented:      "",
			artifactOwner:    "",
			createdBy:        "actor_admin",
			wantSponsorActor: "actor_admin",
		},
		{
			name:             "bound general agent keeps created_by sponsor",
			agentType:        "general",
			represented:      "",
			artifactOwner:    "actor_alice",
			createdBy:        "actor_alice",
			wantSponsorActor: "actor_alice",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := ResolvePrincipalSponsorActorID(tc.agentType, tc.represented, tc.artifactOwner, tc.createdBy)
			if got != tc.wantSponsorActor {
				t.Fatalf("ResolvePrincipalSponsorActorID(%q, %q, %q, %q) = %q, want %q",
					tc.agentType, tc.represented, tc.artifactOwner, tc.createdBy, got, tc.wantSponsorActor)
			}
		})
	}
}

func TestActiveEnterpriseMembershipSQLUsesLocalComputerPrimaryKey(t *testing.T) {
	t.Parallel()
	for _, alias := range []string{"registration", "reg"} {
		sql := activeEnterpriseMembershipSQL(alias)
		if !strings.Contains(sql, "lc.computer_id="+alias+".computer_id") {
			t.Fatalf("activeEnterpriseMembershipSQL(%q) must join local_computers via computer_id, got:\n%s", alias, sql)
		}
		if strings.Contains(sql, "lc.id=") || strings.Contains(sql, "lc.id ") {
			t.Fatalf("activeEnterpriseMembershipSQL(%q) must not reference non-existent local_computers.id column:\n%s", alias, sql)
		}
	}
}
