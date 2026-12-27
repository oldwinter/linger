package agentregistry

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"os"
	"testing"

	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func TestCleanupSkillPublishDecisionDeletesStagedObjectsOnDenialAndExpiry(t *testing.T) {
	t.Parallel()

	for _, status := range []string{"denied", "expired"} {
		t.Run(status, func(t *testing.T) {
			storeDir := t.TempDir()
			artifacts, err := artifactstore.NewLocalStore(storeDir, 1024*1024)
			if err != nil {
				t.Fatal(err)
			}
			svc := &Service{
				artifacts: artifacts,
				logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
			}

			obj1, err := artifacts.Put(t.Context(), bytes.NewReader([]byte("---\nname: demo\ndescription: demo\n---\n")))
			if err != nil {
				t.Fatal(err)
			}
			obj2, err := artifacts.Put(t.Context(), bytes.NewReader([]byte("helper script")))
			if err != nil {
				t.Fatal(err)
			}

			reqBytes, err := json.Marshal(typedcard.AgentChangeRequest{
				SkillPublish: &typedcard.AgentSkillPublishRequest{
					AgentManagementID: "agent_mgmt_1",
					OperationID:       "op-" + status,
					Action:            "install",
					Source:            "https://github.com/acme/skills/demo",
					PackageSHA256:     hex.EncodeToString(obj1.SHA256[:]),
					StagedFiles: []typedcard.StagedSkillFileRef{
						{Path: "SKILL.md", MediaType: "text/markdown", SizeBytes: obj1.Size, SHA256Hex: hex.EncodeToString(obj1.SHA256[:]), ObjectKey: obj1.Key},
						{Path: "helper.sh", MediaType: "text/plain", SizeBytes: obj2.Size, SHA256Hex: hex.EncodeToString(obj2.SHA256[:]), ObjectKey: obj2.Key},
					},
				},
			})
			if err != nil {
				t.Fatal(err)
			}

			svc.CleanupSkillPublishDecision(t.Context(), "dec_"+status, status, reqBytes)

			for _, key := range []string{obj1.Key, obj2.Key} {
				if rc, openErr := artifacts.Open(t.Context(), key); openErr == nil {
					_ = rc.Close()
					t.Fatalf("staged object %q still exists after %s cleanup", key, status)
				}
			}
		})
	}
}
