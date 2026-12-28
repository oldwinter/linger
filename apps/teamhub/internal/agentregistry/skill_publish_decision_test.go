package agentregistry

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

type skillPublishActorFakeRow struct {
	actor store.Actor
	err   error
}

func (r skillPublishActorFakeRow) Scan(dest ...any) error {
	if r.err != nil {
		return r.err
	}
	*(dest[0].(*string)) = r.actor.ID
	*(dest[1].(*string)) = r.actor.TenantID
	*(dest[2].(*string)) = r.actor.Kind
	*(dest[3].(*string)) = r.actor.DisplayName
	*(dest[4].(*pgtype.Text)) = r.actor.AccountID
	*(dest[5].(*pgtype.Text)) = r.actor.Handle
	*(dest[6].(*pgtype.Timestamptz)) = r.actor.CreatedAt
	return nil
}

type skillPublishFakeDB struct {
	actor store.Actor
	err   error
}

func (db *skillPublishFakeDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errors.New("unexpected Exec")
}

func (db *skillPublishFakeDB) Query(context.Context, string, ...any) (pgx.Rows, error) {
	return nil, errors.New("unexpected Query")
}

func (db *skillPublishFakeDB) QueryRow(_ context.Context, sql string, _ ...any) pgx.Row {
	if strings.Contains(sql, "-- name: GetActor ") {
		return skillPublishActorFakeRow{actor: db.actor, err: db.err}
	}
	return skillPublishActorFakeRow{err: errors.New("unexpected QueryRow: " + sql)}
}

type failingDeleteObjectStore struct {
	artifactstore.ObjectStore
	failKeys map[string]error
}

func (s *failingDeleteObjectStore) Delete(ctx context.Context, key string) error {
	if err, ok := s.failKeys[key]; ok {
		return err
	}
	return s.ObjectStore.Delete(ctx, key)
}

func stageTwoTestSkillObjects(t *testing.T, artifacts artifactstore.ObjectStore) (artifactstore.Object, artifactstore.Object, []typedcard.StagedSkillFileRef, string) {
	t.Helper()
	skillMD := []byte("---\nname: demo-skill\ndescription: Demo skill\n---\n# Demo\n")
	helper := []byte("#!/bin/sh\necho ok\n")
	obj1, err := artifacts.Put(t.Context(), bytes.NewReader(skillMD))
	if err != nil {
		t.Fatal(err)
	}
	obj2, err := artifacts.Put(t.Context(), bytes.NewReader(helper))
	if err != nil {
		t.Fatal(err)
	}
	refs := []typedcard.StagedSkillFileRef{
		{Path: "SKILL.md", MediaType: "text/markdown", SizeBytes: obj1.Size, SHA256Hex: hex.EncodeToString(obj1.SHA256[:]), ObjectKey: obj1.Key},
		{Path: "helper.sh", MediaType: "text/plain", SizeBytes: obj2.Size, SHA256Hex: hex.EncodeToString(obj2.SHA256[:]), ObjectKey: obj2.Key},
	}
	canonical := skill.CanonicalPackageDigest([]skill.PackageFile{
		{Path: "SKILL.md", MediaType: "text/markdown", SizeBytes: obj1.Size, SHA256: obj1.SHA256, Content: skillMD},
		{Path: "helper.sh", MediaType: "text/plain", SizeBytes: obj2.Size, SHA256: obj2.SHA256, Content: helper},
	})
	return obj1, obj2, refs, hex.EncodeToString(canonical[:])
}

func countReadableStagedObjects(t *testing.T, artifacts artifactstore.ObjectStore, keys ...string) int {
	t.Helper()
	present := 0
	for _, key := range keys {
		rc, err := artifacts.Open(t.Context(), key)
		if err == nil {
			_ = rc.Close()
			present++
		}
	}
	return present
}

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

func TestRunSkillPublishDecisionCleansUpStagedObjectsOnTerminalFailure(t *testing.T) {
	t.Parallel()

	activeSponsor := store.Actor{
		ID:          "actor_sponsor",
		TenantID:    "tenant_1",
		Kind:        "human",
		DisplayName: "Alice",
		AccountID:   pgtype.Text{String: "acc_sponsor", Valid: true},
		CreatedAt:   pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true},
	}

	t.Run("incomplete staged request cleans up staged objects", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		obj1, obj2, refs, _ := stageTwoTestSkillObjects(t, artifacts)
		svc := &Service{
			artifacts: artifacts,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
		}

		res, err := svc.runSkillPublishDecision(t.Context(), typedcard.ClaimedDecision{
			ID:                 "dec_incomplete",
			TenantID:           "tenant_1",
			RequestedByActorID: "actor_agent",
			DeciderActorID:     "actor_sponsor",
		}, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "",
			PackageSHA256:     strings.Repeat("a", 64),
			StagedFiles:       refs,
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if res.Status != "failed" || res.Outcome != "the staged Skill package request is incomplete." {
			t.Fatalf("unexpected decision result: %+v", res)
		}
		if remaining := countReadableStagedObjects(t, artifacts, obj1.Key, obj2.Key); remaining != 0 {
			t.Fatalf("ORPHANED_STAGED_OBJECTS: %d / 2 still readable after terminal failed result (%q)", remaining, res.Outcome)
		}
	})

	t.Run("sponsor inactive cleans up staged objects", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		obj1, obj2, refs, _ := stageTwoTestSkillObjects(t, artifacts)
		svc := &Service{
			queries:   store.New(&skillPublishFakeDB{err: pgx.ErrNoRows}),
			artifacts: artifacts,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
		}

		res, err := svc.runSkillPublishDecision(t.Context(), typedcard.ClaimedDecision{
			ID:                 "dec_sponsor_gone",
			TenantID:           "tenant_1",
			RequestedByActorID: "actor_agent",
			DeciderActorID:     "actor_sponsor",
		}, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			PackageSHA256:     strings.Repeat("a", 64),
			StagedFiles:       refs,
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if res.Status != "failed" || res.Outcome != "the Sponsor is no longer active." {
			t.Fatalf("unexpected decision result: %+v", res)
		}
		if remaining := countReadableStagedObjects(t, artifacts, obj1.Key, obj2.Key); remaining != 0 {
			t.Fatalf("ORPHANED_STAGED_OBJECTS: %d / 2 still readable after sponsor inactive failure", remaining)
		}
	})

	t.Run("sponsor without account cleans up staged objects", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		obj1, obj2, refs, _ := stageTwoTestSkillObjects(t, artifacts)
		noAccountSponsor := activeSponsor
		noAccountSponsor.AccountID = pgtype.Text{}
		svc := &Service{
			queries:   store.New(&skillPublishFakeDB{actor: noAccountSponsor}),
			artifacts: artifacts,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
		}

		res, err := svc.runSkillPublishDecision(t.Context(), typedcard.ClaimedDecision{
			ID:                 "dec_sponsor_no_acct",
			TenantID:           "tenant_1",
			RequestedByActorID: "actor_agent",
			DeciderActorID:     "actor_sponsor",
		}, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			PackageSHA256:     strings.Repeat("a", 64),
			StagedFiles:       refs,
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if res.Status != "failed" || res.Outcome != "the Sponsor no longer has an account." {
			t.Fatalf("unexpected decision result: %+v", res)
		}
		if remaining := countReadableStagedObjects(t, artifacts, obj1.Key, obj2.Key); remaining != 0 {
			t.Fatalf("ORPHANED_STAGED_OBJECTS: %d / 2 still readable after sponsor account missing failure", remaining)
		}
	})

	t.Run("staged package digest mismatch cleans up staged objects", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		obj1, obj2, refs, _ := stageTwoTestSkillObjects(t, artifacts)
		svc := &Service{
			queries:   store.New(&skillPublishFakeDB{actor: activeSponsor}),
			artifacts: artifacts,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
		}

		res, err := svc.runSkillPublishDecision(t.Context(), typedcard.ClaimedDecision{
			ID:                 "dec_bad_digest",
			TenantID:           "tenant_1",
			RequestedByActorID: "actor_agent",
			DeciderActorID:     "actor_sponsor",
		}, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			PackageSHA256:     strings.Repeat("f", 64),
			StagedFiles:       refs,
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if res.Status != "failed" || !strings.Contains(res.Outcome, "digest does not match") {
			t.Fatalf("unexpected decision result: %+v", res)
		}
		if remaining := countReadableStagedObjects(t, artifacts, obj1.Key, obj2.Key); remaining != 0 {
			t.Fatalf("ORPHANED_STAGED_OBJECTS: %d / 2 still readable after digest mismatch failure", remaining)
		}
	})

	t.Run("canceled request context still cleans up staged objects", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		obj1, obj2, refs, _ := stageTwoTestSkillObjects(t, artifacts)
		svc := &Service{
			artifacts: artifacts,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
		}
		canceledCtx, cancel := context.WithCancel(t.Context())
		cancel()

		res, err := svc.runSkillPublishDecision(canceledCtx, typedcard.ClaimedDecision{
			ID:                 "dec_canceled_ctx",
			TenantID:           "tenant_1",
			RequestedByActorID: "actor_agent",
			DeciderActorID:     "actor_sponsor",
		}, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "",
			PackageSHA256:     strings.Repeat("a", 64),
			StagedFiles:       refs,
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if res.Status != "failed" {
			t.Fatalf("unexpected decision result: %+v", res)
		}
		if remaining := countReadableStagedObjects(t, artifacts, obj1.Key, obj2.Key); remaining != 0 {
			t.Fatalf("ORPHANED_STAGED_OBJECTS: %d / 2 still readable when parent context is canceled", remaining)
		}
	})
}

func TestRunSkillPublishDecisionCleanupErrorResilienceAndTransientPreservation(t *testing.T) {
	t.Parallel()

	t.Run("transient GetActor error preserves staged objects for retry", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		obj1, obj2, refs, _ := stageTwoTestSkillObjects(t, artifacts)
		transientErr := errors.New("connection reset by peer")
		svc := &Service{
			queries:   store.New(&skillPublishFakeDB{err: transientErr}),
			artifacts: artifacts,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
		}

		_, err = svc.runSkillPublishDecision(t.Context(), typedcard.ClaimedDecision{
			ID:                 "dec_transient",
			TenantID:           "tenant_1",
			RequestedByActorID: "actor_agent",
			DeciderActorID:     "actor_sponsor",
		}, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			PackageSHA256:     strings.Repeat("a", 64),
			StagedFiles:       refs,
		})
		if !errors.Is(err, transientErr) {
			t.Fatalf("err = %v, want %v", err, transientErr)
		}
		if remaining := countReadableStagedObjects(t, artifacts, obj1.Key, obj2.Key); remaining != 2 {
			t.Fatalf("expected 2 / 2 staged objects preserved on transient error, got %d / 2", remaining)
		}
	})

	t.Run("delete error preserves terminal failed outcome and deletes remaining objects without panic", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		obj1, obj2, refs, _ := stageTwoTestSkillObjects(t, local)
		storeWithErr := &failingDeleteObjectStore{
			ObjectStore: local,
			failKeys:    map[string]error{obj1.Key: errors.New("simulated storage delete failure")},
		}
		svc := &Service{
			artifacts: storeWithErr,
			logger:    nil, // verify nil logger never panics on cleanup errors
		}

		res, err := svc.runSkillPublishDecision(t.Context(), typedcard.ClaimedDecision{
			ID:                 "dec_delete_err",
			TenantID:           "tenant_1",
			RequestedByActorID: "actor_agent",
			DeciderActorID:     "actor_sponsor",
		}, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "",
			PackageSHA256:     strings.Repeat("a", 64),
			StagedFiles:       refs,
		})
		if err != nil {
			t.Fatalf("delete error must not mask terminal failed return, got err=%v", err)
		}
		if res.Status != "failed" || res.Outcome != "the staged Skill package request is incomplete." {
			t.Fatalf("unexpected decision result: %+v", res)
		}
		// obj1 failed delete intentionally; obj2 must still be deleted.
		if countReadableStagedObjects(t, local, obj1.Key) != 1 {
			t.Fatal("expected obj1 to remain when delete was forced to fail")
		}
		if countReadableStagedObjects(t, local, obj2.Key) != 0 {
			t.Fatal("expected obj2 to still be deleted after obj1 delete error")
		}
	})

	t.Run("double cleanup across runSkillPublishDecision and CleanupSkillPublishDecision is idempotent", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		obj1, obj2, refs, canonicalDigest := stageTwoTestSkillObjects(t, artifacts)
		var logBuf bytes.Buffer
		svc := &Service{
			artifacts: artifacts,
			logger:    slog.New(slog.NewTextHandler(&logBuf, nil)),
		}
		publishReq := typedcard.AgentSkillPublishRequest{
			AgentManagementID: "",
			OperationID:       "op-double-cleanup",
			Action:            "install",
			Source:            "https://github.com/acme/skills/demo-skill",
			PackageSHA256:     canonicalDigest,
			StagedFiles:       refs,
		}
		res, err := svc.runSkillPublishDecision(t.Context(), typedcard.ClaimedDecision{
			ID:                 "dec_double_cleanup",
			TenantID:           "tenant_1",
			RequestedByActorID: "actor_agent",
			DeciderActorID:     "actor_sponsor",
		}, publishReq)
		if err != nil || res.Status != "failed" {
			t.Fatalf("runSkillPublishDecision = (%+v, %v), want failed with nil err", res, err)
		}

		reqBytes, err := json.Marshal(typedcard.AgentChangeRequest{SkillPublish: &publishReq})
		if err != nil {
			t.Fatal(err)
		}
		svc.CleanupSkillPublishDecision(t.Context(), "dec_double_cleanup", "failed", reqBytes)

		if remaining := countReadableStagedObjects(t, artifacts, obj1.Key, obj2.Key); remaining != 0 {
			t.Fatalf("ORPHANED_STAGED_OBJECTS: %d / 2 still readable after double cleanup", remaining)
		}
		if logBuf.Len() != 0 {
			t.Fatalf("expected zero cleanup error logs on idempotent second cleanup, got: %s", logBuf.String())
		}
	})
}

func TestRunSkillPublishDecisionUploadOutcomes(t *testing.T) {
	t.Parallel()

	activeSponsor := store.Actor{
		ID:          "actor_sponsor",
		TenantID:    "tenant_1",
		Kind:        "human",
		DisplayName: "Alice",
		AccountID:   pgtype.Text{String: "acc_sponsor", Valid: true},
		CreatedAt:   pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true},
	}

	terminalCases := []struct {
		name string
		err  error
	}{
		{name: "default name conflict", err: ErrSkillDefaultNameConflict},
		{name: "effective set invalid", err: ErrAgentSkillEffectiveSetInvalid},
		{name: "immutable package", err: ErrSkillPackageImmutable},
		{name: "identity conflict", err: ErrSkillIdentityConflict},
		{name: "invalid skill", err: ErrSkillInvalid},
		{name: "manifest inactive", err: ErrSkillManifestInactive},
		{name: "agent no longer active", err: pgx.ErrNoRows},
	}
	for _, tc := range terminalCases {
		t.Run("terminal upload failure/"+tc.name, func(t *testing.T) {
			artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
			if err != nil {
				t.Fatal(err)
			}
			obj1, obj2, refs, canonicalDigest := stageTwoTestSkillObjects(t, artifacts)
			svc := &Service{
				queries:   store.New(&skillPublishFakeDB{actor: activeSponsor}),
				artifacts: artifacts,
				logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
				skillPublishUploader: func(context.Context, skillUploadCaller, string, string, string, skill.Package, []storedSkillPackageFile, SkillPackageUploadOptions) (idempotency.Result, bool, error) {
					return idempotency.Result{}, false, tc.err
				},
			}

			res, err := svc.runSkillPublishDecision(t.Context(), typedcard.ClaimedDecision{
				ID:                 "dec_upload_fail",
				TenantID:           "tenant_1",
				RequestedByActorID: "actor_agent",
				DeciderActorID:     "actor_sponsor",
			}, typedcard.AgentSkillPublishRequest{
				AgentManagementID: "agent_mgmt_1",
				OperationID:       "op-upload-fail",
				Action:            "publish",
				Source:            "workspace",
				PackageSHA256:     canonicalDigest,
				StagedFiles:       refs,
			})
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if res.Status != "failed" || res.Outcome == "" {
				t.Fatalf("unexpected decision result: %+v", res)
			}
			if remaining := countReadableStagedObjects(t, artifacts, obj1.Key, obj2.Key); remaining != 0 {
				t.Fatalf("ORPHANED_STAGED_OBJECTS: %d / 2 still readable after terminal upload error %v", remaining, tc.err)
			}
		})
	}

	t.Run("transient upload error preserves staged objects", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		obj1, obj2, refs, canonicalDigest := stageTwoTestSkillObjects(t, artifacts)
		transientErr := errors.New("serialization failure")
		svc := &Service{
			queries:   store.New(&skillPublishFakeDB{actor: activeSponsor}),
			artifacts: artifacts,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
			skillPublishUploader: func(context.Context, skillUploadCaller, string, string, string, skill.Package, []storedSkillPackageFile, SkillPackageUploadOptions) (idempotency.Result, bool, error) {
				return idempotency.Result{}, false, transientErr
			},
		}

		_, err = svc.runSkillPublishDecision(t.Context(), typedcard.ClaimedDecision{
			ID:                 "dec_upload_transient",
			TenantID:           "tenant_1",
			RequestedByActorID: "actor_agent",
			DeciderActorID:     "actor_sponsor",
		}, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			OperationID:       "op-upload-transient",
			Action:            "publish",
			Source:            "workspace",
			PackageSHA256:     canonicalDigest,
			StagedFiles:       refs,
		})
		if !errors.Is(err, transientErr) {
			t.Fatalf("err = %v, want %v", err, transientErr)
		}
		if remaining := countReadableStagedObjects(t, artifacts, obj1.Key, obj2.Key); remaining != 2 {
			t.Fatalf("expected 2 / 2 staged objects preserved on transient upload error, got %d / 2", remaining)
		}
	})

	t.Run("unknown commit outcome preserves staged objects", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		obj1, obj2, refs, canonicalDigest := stageTwoTestSkillObjects(t, artifacts)
		unknownCommitErr := errors.Join(errSkillCommitOutcomeUnknown, errors.New("eof on commit"))
		svc := &Service{
			queries:   store.New(&skillPublishFakeDB{actor: activeSponsor}),
			artifacts: artifacts,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
			skillPublishUploader: func(context.Context, skillUploadCaller, string, string, string, skill.Package, []storedSkillPackageFile, SkillPackageUploadOptions) (idempotency.Result, bool, error) {
				return idempotency.Result{}, true, unknownCommitErr
			},
		}

		_, err = svc.runSkillPublishDecision(t.Context(), typedcard.ClaimedDecision{
			ID:                 "dec_unknown_commit",
			TenantID:           "tenant_1",
			RequestedByActorID: "actor_agent",
			DeciderActorID:     "actor_sponsor",
		}, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			OperationID:       "op-unknown-commit",
			Action:            "publish",
			Source:            "workspace",
			PackageSHA256:     canonicalDigest,
			StagedFiles:       refs,
		})
		if !errors.Is(err, errSkillCommitOutcomeUnknown) {
			t.Fatalf("err = %v, want errSkillCommitOutcomeUnknown", err)
		}
		if remaining := countReadableStagedObjects(t, artifacts, obj1.Key, obj2.Key); remaining != 2 {
			t.Fatalf("expected 2 / 2 staged objects preserved on unknown commit outcome, got %d / 2", remaining)
		}
	})

	t.Run("succeeded publish preserves published Skill artifacts intact", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		obj1, obj2, refs, canonicalDigest := stageTwoTestSkillObjects(t, artifacts)
		svc := &Service{
			queries:   store.New(&skillPublishFakeDB{actor: activeSponsor}),
			artifacts: artifacts,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
			skillPublishUploader: func(context.Context, skillUploadCaller, string, string, string, skill.Package, []storedSkillPackageFile, SkillPackageUploadOptions) (idempotency.Result, bool, error) {
				return idempotency.Result{
					Status: 201,
					Body:   []byte(`{"binding_version":4,"skill":{"skill_id":"skill_live_1","manifest_version":"1.0.0"}}`),
				}, true, nil
			},
		}

		res, err := svc.runSkillPublishDecision(t.Context(), typedcard.ClaimedDecision{
			ID:                 "dec_success",
			TenantID:           "tenant_1",
			RequestedByActorID: "actor_agent",
			DeciderActorID:     "actor_sponsor",
		}, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			OperationID:       "op-success",
			Action:            "install",
			Source:            "https://github.com/acme/skills/demo-skill",
			PackageSHA256:     canonicalDigest,
			StagedFiles:       refs,
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if res.Status != "succeeded" {
			t.Fatalf("status = %q, want succeeded", res.Status)
		}
		data, _ := res.Data.(map[string]any)
		if data["skill_id"] != "skill_live_1" || data["manifest_version"] != "1.0.0" {
			t.Fatalf("unexpected result data: %+v", res.Data)
		}
		if remaining := countReadableStagedObjects(t, artifacts, obj1.Key, obj2.Key); remaining != 2 {
			t.Fatalf("expected 2 / 2 published Skill artifacts intact on success, got %d / 2", remaining)
		}
		// Verify published bytes are still intact and match the staged SHA-256 digests.
		for _, ref := range refs {
			expectedHash, decodeErr := hex.DecodeString(ref.SHA256Hex)
			if decodeErr != nil {
				t.Fatal(decodeErr)
			}
			if _, readErr := svc.readSkillPackageObject(t.Context(), ref.ObjectKey, ref.SizeBytes, expectedHash); readErr != nil {
				t.Fatalf("published object %q failed verification after success: %v", ref.ObjectKey, readErr)
			}
		}
	})
}
