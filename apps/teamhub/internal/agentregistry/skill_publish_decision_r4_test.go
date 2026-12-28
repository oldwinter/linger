package agentregistry

import (
	"context"
	"crypto/sha256"
	"errors"
	"log/slog"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func makeFourFileTestSkillPackage(t *testing.T) skill.Package {
	t.Helper()
	skillMD := []byte("---\nname: four-file-skill\ndescription: Four file demo\n---\n# Demo\n")
	f2 := []byte("file two content")
	f3 := []byte("file three content")
	f4 := []byte("file four content")
	matter, err := skill.ParsePackageFrontmatter(skillMD)
	if err != nil {
		t.Fatal(err)
	}
	files := []skill.PackageFile{
		{Path: "SKILL.md", MediaType: "text/markdown", SizeBytes: int64(len(skillMD)), SHA256: sha256.Sum256(skillMD), Content: skillMD},
		{Path: "a.txt", MediaType: "text/plain", SizeBytes: int64(len(f2)), SHA256: sha256.Sum256(f2), Content: f2},
		{Path: "b.txt", MediaType: "text/plain", SizeBytes: int64(len(f3)), SHA256: sha256.Sum256(f3), Content: f3},
		{Path: "c.txt", MediaType: "text/plain", SizeBytes: int64(len(f4)), SHA256: sha256.Sum256(f4), Content: f4},
	}
	var total int64
	for _, f := range files {
		total += f.SizeBytes
	}
	return skill.Package{
		Frontmatter: matter,
		Name:        matter.Name,
		Description: matter.Description,
		Files:       files,
		SizeBytes:   total,
		SHA256:      skill.CanonicalPackageDigest(files),
	}
}

func TestSkillPublishDecisionR4RollbackDeadlineEmptyAnswerAndCleanupError(t *testing.T) {
	t.Parallel()

	t.Run("R4-P2-3 StageSkillPackageFiles 4th PutIfAbsent failure shares ONE request-detached rollback deadline across all 3 deletes", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		// Give the caller context a finite HTTP deadline shorter than the
		// detached 30s rollback budget, and cancel it deterministically ONLY
		// once the 4th PutIfAbsent starts (after puts 1..3 have completed) so
		// CPU jitter can never fail put #3 early.
		shortHTTPCtx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		httpDeadline, _ := shortHTTPCtx.Deadline()

		putErr := errors.New("storage failure on 4th object")
		hooked := &hookObjectStore{
			ObjectStore: local,
			failPutAt:   4,
			putErr:      putErr,
			onPut: func(call int) {
				if call == 4 {
					cancel()
				}
			},
		}
		svc := &Service{
			artifacts:            hooked,
			stagedCleanupTimeout: 30 * time.Second,
			logger:               slog.New(slog.NewTextHandler(os.Stderr, nil)),
		}

		decisionID := typedcard.NewDecisionID()
		_, err = svc.StageSkillPackageFiles(shortHTTPCtx, "tenant_1", decisionID, makeFourFileTestSkillPackage(t))
		if err == nil {
			t.Fatal("expected StageSkillPackageFiles error on 4th PutIfAbsent")
		}
		if !errors.Is(shortHTTPCtx.Err(), context.Canceled) {
			t.Fatalf("expected caller request context to be canceled at 4th put, got %v", shortHTTPCtx.Err())
		}

		calls := hooked.calls()
		if len(calls) != 3 {
			t.Fatalf("rollback delete calls = %d (%v), want 3", len(calls), calls)
		}
		hooked.mu.Lock()
		deadlines := append([]time.Time(nil), hooked.deleteDeadlines...)
		hooked.mu.Unlock()
		if len(deadlines) != 3 {
			t.Fatalf("captured deadlines = %d, want 3", len(deadlines))
		}
		// All 3 deletes MUST share the EXACT same detached deadline, past the short HTTP deadline!
		if !deadlines[0].After(httpDeadline) {
			t.Fatalf("rollback deadline %v did not detach past short HTTP deadline %v", deadlines[0], httpDeadline)
		}
		for i := 1; i < len(deadlines); i++ {
			if !deadlines[i].Equal(deadlines[0]) {
				t.Fatalf("rollback delete %d deadline = %v, want exact shared deadline %v", i, deadlines[i], deadlines[0])
			}
		}
		if remaining := countReadableStagedObjects(t, local, calls...); remaining != 0 {
			t.Fatalf("rollback leaked %d / 3 staged objects", remaining)
		}
	})

	t.Run("R4-P2-3 shared rollback deadline stops early on slow store without spawning extra per-key deadlines", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		hooked := &hookObjectStore{
			ObjectStore: local,
			failPutAt:   4,
			putErr:      errors.New("4th write failed"),
			deleteDelay: 300 * time.Millisecond,
		}
		svc := &Service{
			artifacts:            hooked,
			stagedCleanupTimeout: 60 * time.Millisecond,
			logger:               slog.New(slog.NewTextHandler(os.Stderr, nil)),
		}
		started := time.Now()
		_, err = svc.StageSkillPackageFiles(t.Context(), "tenant_1", typedcard.NewDecisionID(), makeFourFileTestSkillPackage(t))
		elapsed := time.Since(started)
		if err == nil {
			t.Fatal("expected staging failure")
		}
		if elapsed > 250*time.Millisecond {
			t.Fatalf("rollback exceeded shared 60ms deadline: elapsed=%s", elapsed)
		}
		if calls := hooked.calls(); len(calls) != 1 {
			t.Fatalf("expected 1 delete attempt before shared deadline expired, got %d (%v)", len(calls), calls)
		}
	})

	t.Run("R4-P2-1 runSkillPublishDecision rejects empty {} or non-approve answer fail-closed", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		decisionID := typedcard.NewDecisionID()
		key1, key2, refs, canonical := stageTwoTestSkillObjects(t, local, "tenant_1", decisionID)
		activeSponsor := store.Actor{
			ID:          "actor_sponsor",
			TenantID:    "tenant_1",
			Kind:        "human",
			DisplayName: "Alice",
			AccountID:   pgtype.Text{String: "acc_sponsor", Valid: true},
			CreatedAt:   pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true},
		}
		svc := &Service{
			queries:   store.New(&skillPublishFakeDB{actor: activeSponsor}),
			artifacts: local,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
		}
		req := typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			Action:            "install",
			Source:            "https://github.com/acme/skills/demo-skill",
			PackageSHA256:     canonical,
			StagedFiles:       refs,
		}
		for _, badAnswer := range [][]byte{nil, []byte(`{}`), []byte(`{"decision":"approve"}`), []byte(`{"decision":"deny"}`)} {
			claim := makeApprovedSkillClaim(t, decisionID, "tenant_1", req)
			claim.Answer = badAnswer
			res, err := svc.runSkillPublishDecision(t.Context(), claim, req)
			if err != nil || res.Status != "failed" {
				t.Fatalf("answer=%s: got (%+v, %v), want terminal failed", string(badAnswer), res, err)
			}
		}
		if remaining := countReadableStagedObjects(t, local, key1, key2); remaining != 2 {
			t.Fatalf("staged objects = %d / 2, want 2 / 2 untouched", remaining)
		}
	})

	t.Run("R4-P2-2 CleanupSkillPublishDecision returns retryable error on delete/ref failure and nil on ErrNotFound", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		decisionID := typedcard.NewDecisionID()
		key1, key2, refs, canonical := stageTwoTestSkillObjects(t, local, "tenant_1", decisionID)
		reqBytes := mustMarshalSkillPublishRequest(t, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			PackageSHA256:     canonical,
			StagedFiles:       refs,
		})

		delErr := errors.New("temporary object store outage")
		svcDelErr := &Service{
			artifacts: &hookObjectStore{ObjectStore: local, deleteErrBy: map[string]error{key1: delErr}},
		}
		if _, err := svcDelErr.CleanupSkillPublishDecision(t.Context(), "tenant_1", decisionID, "failed", reqBytes); !errors.Is(err, delErr) {
			t.Fatalf("CleanupSkillPublishDecision(delete err) = %v, want %v", err, delErr)
		}

		refErr := errors.New("lock timeout 55P03")
		svcRefErr := &Service{
			artifacts: local,
			stagedObjectRefChecker: func(context.Context, string, string) (bool, error) {
				return true, refErr
			},
		}
		if _, err := svcRefErr.CleanupSkillPublishDecision(t.Context(), "tenant_1", decisionID, "failed", reqBytes); !errors.Is(err, refErr) {
			t.Fatalf("CleanupSkillPublishDecision(ref err) = %v, want %v", err, refErr)
		}

		svcNotFound := &Service{
			artifacts: &hookObjectStore{
				ObjectStore: local,
				deleteErrBy: map[string]error{key1: artifactstore.ErrNotFound, key2: os.ErrNotExist},
			},
		}
		if outcome, err := svcNotFound.CleanupSkillPublishDecision(t.Context(), "tenant_1", decisionID, "failed", reqBytes); err != nil || outcome != typedcard.DecisionCleanupOutcomeCleaned {
			t.Fatalf("CleanupSkillPublishDecision(benign not found) = (%q, %v), want (cleaned, nil)", outcome, err)
		}
	})
}
