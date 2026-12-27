package app

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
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
