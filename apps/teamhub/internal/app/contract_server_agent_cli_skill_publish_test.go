package app

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func TestPublishAgentSkillPackageRejectsMissingAuthFailClosed(t *testing.T) {
	t.Parallel()

	application := &App{}
	router := gin.New()
	router.POST("/api/agent/v1/skills/packages", application.publishAgentSkillPackage)

	req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/skills/packages", bytes.NewReader([]byte("not-a-zip")))
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("missing bearer status = %d body=%s, want %d", rec.Code, rec.Body.String(), http.StatusUnauthorized)
	}
}

func TestPublishAgentSkillPackageRejectsExternalNonOwnerBeforeConfirmation(t *testing.T) {
	t.Parallel()

	validDigest := strings.Repeat("a", 64)
	cases := []struct {
		name      string
		authorize func(context.Context, string, string) (agentauth.Authorization, error)
	}{
		{
			name: "authorizer returns ErrExternalNonOwnerForbidden",
			authorize: func(_ context.Context, _ string, action string) (agentauth.Authorization, error) {
				if action != "publish_agent_skill_package" {
					t.Errorf("authorized action = %q, want %q", action, "publish_agent_skill_package")
				}
				return agentauth.Authorization{}, agentauth.ErrExternalNonOwnerForbidden
			},
		},
		{
			name: "defense-in-depth rejects tainted ExternalNonOwner authorization before staging or confirmation",
			authorize: func(_ context.Context, _ string, action string) (agentauth.Authorization, error) {
				if action != "publish_agent_skill_package" {
					t.Errorf("authorized action = %q, want %q", action, "publish_agent_skill_package")
				}
				return agentauth.Authorization{
					Principal: &agentcredential.Principal{
						TenantID:       "tenant_1",
						AgentID:        "agent_1",
						AgentType:      "anotherme",
						SponsorActorID: "actor_sponsor_1",
					},
					RoomID:              "room_1",
					ExternalAttribution: agentauth.ExternalAttribution{ExternalNonOwner: true},
				}, nil
			},
		},
		{
			name: "rejects disallowed agent type before staging or confirmation",
			authorize: func(_ context.Context, _ string, _ string) (agentauth.Authorization, error) {
				return agentauth.Authorization{
					Principal: &agentcredential.Principal{
						TenantID:       "tenant_1",
						AgentID:        "agent_1",
						AgentType:      "external_guest",
						SponsorActorID: "actor_sponsor_1",
					},
					RoomID: "room_1",
				}, nil
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			// Leave agents and typedCards nil to prove rejection occurs before
			// package staging or Sponsor confirmation decision creation.
			application := &App{
				agentAuth: &fakeMcpContextService{authorize: tc.authorize},
			}
			router := gin.New()
			router.POST("/api/agent/v1/skills/packages", application.publishAgentSkillPackage)

			req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/skills/packages", bytes.NewReader([]byte("zip-bytes")))
			req.Header.Set("Authorization", "Bearer th_run_tainted")
			req.Header.Set("X-TeamHub-Operation-Id", "op-external-1370")
			req.Header.Set("X-Package-SHA256", validDigest)
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)

			if rec.Code != http.StatusForbidden {
				t.Fatalf("status = %d body=%s, want %d", rec.Code, rec.Body.String(), http.StatusForbidden)
			}
		})
	}
}

func TestSkillPublishConfirmationHashBindsAllSecurityFields(t *testing.T) {
	t.Parallel()

	pkgDigest := strings.Repeat("a", 64)
	toolsDigest := strings.Repeat("b", 64)
	base := skillPublishConfirmationHash("room_1", "op-1", pkgDigest, "install", "https://github.com/acme/skills/demo", toolsDigest)

	// Changing ANY single security-relevant field must produce a distinct digest
	// so replaying the same operation ID with swapped headers conflicts (409).
	variants := []struct {
		name   string
		digest [32]byte
	}{
		{"swapped action", skillPublishConfirmationHash("room_1", "op-1", pkgDigest, "publish", "https://github.com/acme/skills/demo", toolsDigest)},
		{"swapped source", skillPublishConfirmationHash("room_1", "op-1", pkgDigest, "install", "https://github.com/evil/skills/demo", toolsDigest)},
		{"swapped package digest", skillPublishConfirmationHash("room_1", "op-1", strings.Repeat("c", 64), "install", "https://github.com/acme/skills/demo", toolsDigest)},
		{"swapped allowed-tools digest", skillPublishConfirmationHash("room_1", "op-1", pkgDigest, "install", "https://github.com/acme/skills/demo", strings.Repeat("d", 64))},
		{"swapped room", skillPublishConfirmationHash("room_2", "op-1", pkgDigest, "install", "https://github.com/acme/skills/demo", toolsDigest)},
		{"swapped operation", skillPublishConfirmationHash("room_1", "op-2", pkgDigest, "install", "https://github.com/acme/skills/demo", toolsDigest)},
	}
	for _, tc := range variants {
		if tc.digest == base {
			t.Fatalf("%s produced identical confirmation idempotency hash", tc.name)
		}
	}

	// Replay response builder always projects stored review metadata verbatim.
	stored := typedcard.AgentSkillReviewView{
		Action:             "install",
		SkillName:          "demo",
		ManifestVersion:    "1.0.0",
		Source:             "https://github.com/acme/skills/demo",
		AllowedTools:       []string{"Read", "Foo*"},
		AllowedToolsStatus: "elevated",
		ElevatedTools:      []string{"Foo*"},
		PackageSHA256:      pkgDigest,
	}
	resp := skillPublishConfirmationResponse("room_1", "msg_1", "dec_1", true, stored)
	if !resp.Replayed || resp.Action != "install" || resp.Source != stored.Source || resp.AllowedToolsStatus != "elevated" {
		t.Fatalf("unexpected replay response: %+v", resp)
	}
}

func TestSkillPublishConfirmationHashDetectsAllowedToolsOverflowAndUnbalancedMutation(t *testing.T) {
	t.Parallel()

	hundredBenign := make([]string, 100)
	for i := range 100 {
		hundredBenign[i] = fmt.Sprintf("ReadTool%03d", i+1)
	}
	baseRaw := strings.Join(hundredBenign, " ")

	_, status100, _, digest100 := skill.ParseAndClassifyAllowedTools(baseRaw)
	_, status101Benign, _, digest101Benign := skill.ParseAndClassifyAllowedTools(baseRaw + " ReadTool101")
	_, status101Elevated, _, digest101Elevated := skill.ParseAndClassifyAllowedTools(baseRaw + " Bash(*) Computer Write")
	_, statusUnbalanced, _, digestUnbalanced := skill.ParseAndClassifyAllowedTools("Read(foo Bash Write Edit Computer")

	if status100 != skill.AllowedToolsStatusDeclared {
		t.Fatalf("100 benign status = %q, want %q", status100, skill.AllowedToolsStatusDeclared)
	}
	for name, st := range map[string]string{
		"101 benign":   status101Benign,
		"101 elevated": status101Elevated,
		"unbalanced":   statusUnbalanced,
	} {
		if st != skill.AllowedToolsStatusElevated {
			t.Fatalf("%s status = %q, want %q", name, st, skill.AllowedToolsStatusElevated)
		}
	}

	pkgDigest := strings.Repeat("a", 64)
	hash100 := skillPublishConfirmationHash("room_1", "op-1", pkgDigest, "install", "https://github.com/acme/skills/demo", digest100)
	hash101Benign := skillPublishConfirmationHash("room_1", "op-1", pkgDigest, "install", "https://github.com/acme/skills/demo", digest101Benign)
	hash101Elevated := skillPublishConfirmationHash("room_1", "op-1", pkgDigest, "install", "https://github.com/acme/skills/demo", digest101Elevated)
	hashUnbalanced := skillPublishConfirmationHash("room_1", "op-1", pkgDigest, "install", "https://github.com/acme/skills/demo", digestUnbalanced)

	if hash100 == hash101Benign || hash100 == hash101Elevated || hash101Benign == hash101Elevated || hash100 == hashUnbalanced {
		t.Fatalf("confirmation hash failed to distinguish mutated allowed-tools past limit or unbalanced expression")
	}
}
