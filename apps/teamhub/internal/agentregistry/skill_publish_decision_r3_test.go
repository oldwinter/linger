package agentregistry

import (
	"bytes"
	"context"
	"encoding/hex"
	"log/slog"
	"os"
	"regexp"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func stageLegacyBaseSkillObjects(t *testing.T, artifacts artifactstore.ObjectStore) (string, string, []typedcard.StagedSkillFileRef, string) {
	t.Helper()
	pkg := makeTestSkillPackage(t)
	refs := make([]typedcard.StagedSkillFileRef, 0, len(pkg.Files))
	for _, file := range pkg.Files {
		obj, err := artifacts.Put(t.Context(), bytes.NewReader(file.Content))
		if err != nil {
			t.Fatal(err)
		}
		refs = append(refs, typedcard.StagedSkillFileRef{
			Path:      file.Path,
			MediaType: file.MediaType,
			SizeBytes: obj.Size,
			SHA256Hex: hex.EncodeToString(obj.SHA256[:]),
			ObjectKey: obj.Key,
		})
	}
	return refs[0].ObjectKey, refs[1].ObjectKey, refs, hex.EncodeToString(pkg.SHA256[:])
}

func TestSkillPublishDecisionR3RollingUpgradeAndLegacyBaseCompatibility(t *testing.T) {
	t.Parallel()

	activeSponsor := store.Actor{
		ID:          "actor_sponsor",
		TenantID:    "tenant_1",
		Kind:        "human",
		DisplayName: "Alice",
		AccountID:   pgtype.Text{String: "acc_sponsor", Valid: true},
		CreatedAt:   pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true},
	}

	t.Run("R3-P2-1 newly staged keys satisfy unmodified BASE ValidateObjectKey and read cleanly", func(t *testing.T) {
		baseKeyPattern := regexp.MustCompile(`^object_[a-f0-9]{32}$`)
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		decisionID := typedcard.NewDecisionID()
		key1, key2, refs, _ := stageTwoTestSkillObjects(t, local, "tenant_1", decisionID)
		svc := &Service{artifacts: local}
		for _, ref := range refs {
			if len(ref.ObjectKey) != 39 || !baseKeyPattern.MatchString(ref.ObjectKey) {
				t.Fatalf("staged key %q (len=%d) failed unmodified BASE pattern %s", ref.ObjectKey, len(ref.ObjectKey), baseKeyPattern.String())
			}
			if !artifactstore.IsDecisionBoundStagedSkillKey(ref.ObjectKey) {
				t.Fatalf("staged key %q missing Sks1 marker", ref.ObjectKey)
			}
			if err := artifactstore.ValidateDecisionBoundStagedSkillKey("tenant_1", decisionID, ref.ObjectKey); err != nil {
				t.Fatalf("ValidateDecisionBoundStagedSkillKey(%q) = %v", ref.ObjectKey, err)
			}
			digest, err := hex.DecodeString(ref.SHA256Hex)
			if err != nil {
				t.Fatal(err)
			}
			content, err := svc.readSkillPackageObject(t.Context(), ref.ObjectKey, ref.SizeBytes, digest)
			if err != nil || int64(len(content)) != ref.SizeBytes {
				t.Fatalf("readSkillPackageObject(%q) = (len=%d, err=%v)", ref.ObjectKey, len(content), err)
			}
		}
		if countReadableStagedObjects(t, local, key1, key2) != 2 {
			t.Fatal("expected 2 / 2 newly staged objects readable")
		}
	})

	t.Run("R3-P1-1 same-tenant decision B keys cannot be published or deleted by decision A", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		decA := typedcard.NewDecisionID()
		decB := typedcard.NewDecisionID()
		keyB1, keyB2, refsB, canonicalB := stageTwoTestSkillObjects(t, local, "tenant_1", decB)
		svc := &Service{
			queries:   store.New(&skillPublishFakeDB{actor: activeSponsor}),
			artifacts: local,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
		}
		reqSwapped := typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			Action:            "install",
			Source:            "https://github.com/acme/skills/demo-skill",
			PackageSHA256:     canonicalB,
			StagedFiles:       refsB,
		}
		res, err := svc.runSkillPublishDecision(t.Context(), makeApprovedSkillClaim(t, decA, "tenant_1", reqSwapped), reqSwapped)
		if err != nil || res.Status != "failed" || res.Outcome != "staged Skill file metadata is invalid." {
			t.Fatalf("same-tenant decision swap run = (%+v, %v), want terminal metadata failure", res, err)
		}
		if outcome, err := svc.CleanupSkillPublishDecision(t.Context(), "tenant_1", decA, "failed", mustMarshalSkillPublishRequest(t, reqSwapped)); err != nil || outcome != typedcard.DecisionCleanupOutcomeSkipped {
			t.Fatalf("CleanupSkillPublishDecision(swapped) = (%q, %v), want (skipped, nil)", outcome, err)
		}
		if remaining := countReadableStagedObjects(t, local, keyB1, keyB2); remaining != 2 {
			t.Fatalf("decision B blobs deleted by same-tenant decision A: %d / 2 remain, want 2 / 2 INTACT", remaining)
		}
		svc.DeleteStagedSkillPackageFiles(t.Context(), "tenant_1", decA, refsB)
		if remaining := countReadableStagedObjects(t, local, keyB1, keyB2); remaining != 2 {
			t.Fatalf("DeleteStagedSkillPackageFiles deleted decision B blobs under decision A: %d / 2 remain", remaining)
		}
	})

	t.Run("R3-P1-3 legacy BASE untagged keys publish cleanly and clean up on terminal failure", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		decisionID := typedcard.NewDecisionID()
		key1, key2, refs, canonical := stageLegacyBaseSkillObjects(t, local)
		svc := &Service{
			queries:   store.New(&skillPublishFakeDB{actor: activeSponsor}),
			artifacts: local,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
			skillPublishUploader: func(context.Context, skillUploadCaller, string, string, string, skill.Package, []storedSkillPackageFile, SkillPackageUploadOptions) (idempotency.Result, bool, error) {
				return idempotency.Result{
					Status: 201,
					Body:   []byte(`{"binding_version":1,"skill":{"skill_id":"skill_legacy_1","manifest_version":"1.0.0"}}`),
				}, true, nil
			},
		}
		req := typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			Action:            "install",
			Source:            "https://github.com/acme/skills/demo-skill",
			PackageSHA256:     canonical,
			StagedFiles:       refs,
		}
		res, err := svc.runSkillPublishDecision(t.Context(), makeApprovedSkillClaim(t, decisionID, "tenant_1", req), req)
		if err != nil || res.Status != "succeeded" {
			t.Fatalf("legacy BASE decision run = (%+v, %v), want succeeded", res, err)
		}
		if remaining := countReadableStagedObjects(t, local, key1, key2); remaining != 2 {
			t.Fatalf("legacy published blobs = %d / 2, want 2 / 2", remaining)
		}

		// DeleteStagedSkillPackageFiles strictly requires Sks1 keys (never deletes untagged legacy blobs).
		svc.DeleteStagedSkillPackageFiles(t.Context(), "tenant_1", decisionID, refs)
		if remaining := countReadableStagedObjects(t, local, key1, key2); remaining != 2 {
			t.Fatalf("DeleteStagedSkillPackageFiles unexpectedly deleted untagged legacy blobs: %d / 2", remaining)
		}

		// Post-commit CleanupSkillPublishDecision cleans up authentic unreferenced legacy BASE blobs.
		if outcome, err := svc.CleanupSkillPublishDecision(t.Context(), "tenant_1", decisionID, "failed", mustMarshalSkillPublishRequest(t, req)); err != nil || outcome != typedcard.DecisionCleanupOutcomeCleaned {
			t.Fatalf("CleanupSkillPublishDecision(legacy) = (%q, %v), want (cleaned, nil)", outcome, err)
		}
		if remaining := countReadableStagedObjects(t, local, key1, key2); remaining != 0 {
			t.Fatalf("legacy BASE failed cleanup leaked %d / 2 blobs", remaining)
		}
	})

	t.Run("R3-P1-3 committed replay runs BEFORE request completeness and Sponsor checks", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		decisionID := typedcard.NewDecisionID()
		_, _, _, canonical := stageLegacyBaseSkillObjects(t, local)
		svc := &Service{
			queries:   store.New(&skillPublishFakeDB{err: pgx.ErrNoRows}),
			artifacts: local,
			skillPublishReplayLookup: func(_ context.Context, tenantID, agentActorID, gotDecisionID, packageSHA256 string) ([]byte, string, bool, error) {
				if tenantID != "tenant_1" || agentActorID != "actor_agent" || gotDecisionID != decisionID || packageSHA256 != canonical {
					t.Fatalf("unexpected replay lookup args: (%q, %q, %q, %q)", tenantID, agentActorID, gotDecisionID, packageSHA256)
				}
				return []byte(`{"binding_version":3,"skill":{"skill_id":"skill_base_replay","manifest_version":"1.0.0"}}`), "demo-skill", true, nil
			},
		}
		// Omit AgentManagementID and StagedFiles to prove replay lookup runs FIRST.
		res, err := svc.runSkillPublishDecision(t.Context(), typedcard.ClaimedDecision{
			ID:                 decisionID,
			TenantID:           "tenant_1",
			RequestedByActorID: "actor_agent",
			DeciderActorID:     "actor_sponsor",
		}, typedcard.AgentSkillPublishRequest{
			PackageSHA256: canonical,
		})
		if err != nil || res.Status != "succeeded" {
			t.Fatalf("committed replay recovery = (%+v, %v), want succeeded", res, err)
		}
	})
}
