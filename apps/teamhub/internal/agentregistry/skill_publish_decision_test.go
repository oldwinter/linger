package agentregistry

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os"
	"strings"
	"sync"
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

type hookObjectStore struct {
	artifactstore.ObjectStore
	mu          sync.Mutex
	openErrBy   map[string]error
	deleteErrBy map[string]error
	deleteDelay time.Duration
	deleteCalls []string
}

func (s *hookObjectStore) Open(ctx context.Context, key string) (io.ReadCloser, error) {
	if err, ok := s.openErrBy[key]; ok {
		return nil, err
	}
	return s.ObjectStore.Open(ctx, key)
}

func (s *hookObjectStore) Delete(ctx context.Context, key string) error {
	s.mu.Lock()
	s.deleteCalls = append(s.deleteCalls, key)
	delay := s.deleteDelay
	err, hasErr := s.deleteErrBy[key]
	s.mu.Unlock()
	if delay > 0 {
		timer := time.NewTimer(delay)
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-timer.C:
		}
	}
	if hasErr {
		return err
	}
	return s.ObjectStore.Delete(ctx, key)
}

func (s *hookObjectStore) calls() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.deleteCalls...)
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

func mustMarshalSkillPublishRequest(t *testing.T, req typedcard.AgentSkillPublishRequest) json.RawMessage {
	t.Helper()
	raw, err := json.Marshal(typedcard.AgentChangeRequest{SkillPublish: &req})
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestCleanupSkillPublishDecisionDeletesStagedObjectsOnDenialExpiryAndFailure(t *testing.T) {
	t.Parallel()

	for _, status := range []string{"denied", "expired", "failed"} {
		t.Run(status, func(t *testing.T) {
			artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
			if err != nil {
				t.Fatal(err)
			}
			svc := &Service{
				artifacts: artifacts,
				logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
			}
			obj1, obj2, refs, canonical := stageTwoTestSkillObjects(t, artifacts)
			reqBytes := mustMarshalSkillPublishRequest(t, typedcard.AgentSkillPublishRequest{
				AgentManagementID: "agent_mgmt_1",
				OperationID:       "op-" + status,
				Action:            "install",
				Source:            "https://github.com/acme/skills/demo",
				PackageSHA256:     canonical,
				StagedFiles:       refs,
			})

			svc.CleanupSkillPublishDecision(t.Context(), "dec_"+status, status, reqBytes)

			if remaining := countReadableStagedObjects(t, artifacts, obj1.Key, obj2.Key); remaining != 0 {
				t.Fatalf("ORPHANED_STAGED_OBJECTS: %d / 2 still exist after %s cleanup", remaining, status)
			}
		})
	}
}

func TestRunSkillPublishDecisionNeverDeletesPreCommitAndPostCommitCleanupReclaims(t *testing.T) {
	t.Parallel()

	activeSponsor := store.Actor{
		ID:          "actor_sponsor",
		TenantID:    "tenant_1",
		Kind:        "human",
		DisplayName: "Alice",
		AccountID:   pgtype.Text{String: "acc_sponsor", Valid: true},
		CreatedAt:   pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true},
	}

	cases := []struct {
		name        string
		setup       func(t *testing.T, artifacts artifactstore.ObjectStore, refs []typedcard.StagedSkillFileRef, canonical string) (*Service, typedcard.AgentSkillPublishRequest)
		wantOutcome string
	}{
		{
			name: "incomplete staged request",
			setup: func(_ *testing.T, artifacts artifactstore.ObjectStore, refs []typedcard.StagedSkillFileRef, canonical string) (*Service, typedcard.AgentSkillPublishRequest) {
				return &Service{artifacts: artifacts, logger: slog.New(slog.NewTextHandler(os.Stderr, nil))},
					typedcard.AgentSkillPublishRequest{AgentManagementID: "", PackageSHA256: canonical, StagedFiles: refs}
			},
			wantOutcome: "the staged Skill package request is incomplete.",
		},
		{
			name: "sponsor inactive",
			setup: func(_ *testing.T, artifacts artifactstore.ObjectStore, refs []typedcard.StagedSkillFileRef, canonical string) (*Service, typedcard.AgentSkillPublishRequest) {
				return &Service{queries: store.New(&skillPublishFakeDB{err: pgx.ErrNoRows}), artifacts: artifacts, logger: slog.New(slog.NewTextHandler(os.Stderr, nil))},
					typedcard.AgentSkillPublishRequest{AgentManagementID: "agent_mgmt_1", PackageSHA256: canonical, StagedFiles: refs}
			},
			wantOutcome: "the Sponsor is no longer active.",
		},
		{
			name: "sponsor without account",
			setup: func(_ *testing.T, artifacts artifactstore.ObjectStore, refs []typedcard.StagedSkillFileRef, canonical string) (*Service, typedcard.AgentSkillPublishRequest) {
				noAcct := activeSponsor
				noAcct.AccountID = pgtype.Text{}
				return &Service{queries: store.New(&skillPublishFakeDB{actor: noAcct}), artifacts: artifacts, logger: slog.New(slog.NewTextHandler(os.Stderr, nil))},
					typedcard.AgentSkillPublishRequest{AgentManagementID: "agent_mgmt_1", PackageSHA256: canonical, StagedFiles: refs}
			},
			wantOutcome: "the Sponsor no longer has an account.",
		},
		{
			name: "package digest mismatch",
			setup: func(_ *testing.T, artifacts artifactstore.ObjectStore, refs []typedcard.StagedSkillFileRef, _ string) (*Service, typedcard.AgentSkillPublishRequest) {
				return &Service{queries: store.New(&skillPublishFakeDB{actor: activeSponsor}), artifacts: artifacts, logger: slog.New(slog.NewTextHandler(os.Stderr, nil))},
					typedcard.AgentSkillPublishRequest{AgentManagementID: "agent_mgmt_1", PackageSHA256: strings.Repeat("f", 64), StagedFiles: refs}
			},
			wantOutcome: "staged Skill package digest does not match the approved package.",
		},
		{
			name: "terminal upload default name conflict",
			setup: func(_ *testing.T, artifacts artifactstore.ObjectStore, refs []typedcard.StagedSkillFileRef, canonical string) (*Service, typedcard.AgentSkillPublishRequest) {
				return &Service{
					queries:   store.New(&skillPublishFakeDB{actor: activeSponsor}),
					artifacts: artifacts,
					logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
					skillPublishUploader: func(context.Context, skillUploadCaller, string, string, string, skill.Package, []storedSkillPackageFile, SkillPackageUploadOptions) (idempotency.Result, bool, error) {
						return idempotency.Result{}, false, ErrSkillDefaultNameConflict
					},
				}, typedcard.AgentSkillPublishRequest{AgentManagementID: "agent_mgmt_1", PackageSHA256: canonical, StagedFiles: refs}
			},
			wantOutcome: "the Skill conflicts with an existing managed default or effective Skill policy.",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
			if err != nil {
				t.Fatal(err)
			}
			obj1, obj2, refs, canonical := stageTwoTestSkillObjects(t, artifacts)
			svc, req := tc.setup(t, artifacts, refs, canonical)

			res, err := svc.runSkillPublishDecision(t.Context(), typedcard.ClaimedDecision{
				ID:                 "dec_fail",
				TenantID:           "tenant_1",
				RequestedByActorID: "actor_agent",
				DeciderActorID:     "actor_sponsor",
			}, req)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if res.Status != "failed" || res.Outcome != tc.wantOutcome {
				t.Fatalf("result = %+v, want status=failed outcome=%q", res, tc.wantOutcome)
			}
			// R1-P1-1: executor must NEVER delete staged blobs before finishDecision commits.
			if remaining := countReadableStagedObjects(t, artifacts, obj1.Key, obj2.Key); remaining != 2 {
				t.Fatalf("pre-commit staged objects = %d / 2, want 2 / 2 preserved until finishDecision commits", remaining)
			}

			// Once finishDecision commits failed, post-commit cleanup deletes all staged blobs.
			svc.CleanupSkillPublishDecision(t.Context(), "dec_fail", "failed", mustMarshalSkillPublishRequest(t, req))
			if remaining := countReadableStagedObjects(t, artifacts, obj1.Key, obj2.Key); remaining != 0 {
				t.Fatalf("ORPHANED_STAGED_OBJECTS: %d / 2 still readable after post-commit failed cleanup", remaining)
			}
		})
	}
}

func TestSkillPublishDecisionProtectsCommittedBlobs(t *testing.T) {
	t.Parallel()

	activeSponsor := store.Actor{
		ID:          "actor_sponsor",
		TenantID:    "tenant_1",
		Kind:        "human",
		DisplayName: "Alice",
		AccountID:   pgtype.Text{String: "acc_sponsor", Valid: true},
		CreatedAt:   pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true},
	}

	t.Run("Layer 1 replays committed publication on retry even after Sponsor loses permission", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		obj1, obj2, refs, canonical := stageTwoTestSkillObjects(t, artifacts)
		viewJSON, err := json.Marshal(typedcard.AgentChangeView{
			Action:      typedcard.AgentChangeActionSkillInstall,
			AgentName:   "Nova",
			SkillReview: &typedcard.AgentSkillReviewView{SkillName: "demo-skill"},
		})
		if err != nil {
			t.Fatal(err)
		}

		svc := &Service{
			// Sponsor actor is gone on retry (simulating permission loss after commit + finishDecision rollback).
			queries:   store.New(&skillPublishFakeDB{err: pgx.ErrNoRows}),
			artifacts: artifacts,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
			skillPublishReplayLookup: func(_ context.Context, tenantID, agentActorID, decisionID, packageSHA256 string) ([]byte, string, bool, error) {
				if tenantID != "tenant_1" || agentActorID != "actor_agent" || decisionID != "dec_committed" || packageSHA256 != canonical {
					t.Fatalf("unexpected replay lookup args: (%q, %q, %q, %q)", tenantID, agentActorID, decisionID, packageSHA256)
				}
				return []byte(`{"binding_version":7,"skill":{"skill_id":"skill_live_7","manifest_version":"1.2.0"}}`), "", true, nil
			},
		}

		res, err := svc.runSkillPublishDecision(t.Context(), typedcard.ClaimedDecision{
			ID:                 "dec_committed",
			TenantID:           "tenant_1",
			RequestedByActorID: "actor_agent",
			DeciderActorID:     "actor_sponsor",
			View:               viewJSON,
		}, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			Action:            "install",
			Source:            "https://github.com/acme/skills/demo-skill",
			PackageSHA256:     canonical,
			StagedFiles:       refs,
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if res.Status != "succeeded" {
			t.Fatalf("status = %q, want succeeded (committed publication must replay)", res.Status)
		}
		data, _ := res.Data.(map[string]any)
		if data["skill_id"] != "skill_live_7" || data["name"] != "demo-skill" || data["replayed"] != true {
			t.Fatalf("unexpected replay result data: %+v", res.Data)
		}
		if remaining := countReadableStagedObjects(t, artifacts, obj1.Key, obj2.Key); remaining != 2 {
			t.Fatalf("published blobs corrupted: %d / 2 readable, want 2 / 2", remaining)
		}
	})

	t.Run("Layer 1 re-checks committed replay when upload loses auth mid-flight", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		obj1, obj2, refs, canonical := stageTwoTestSkillObjects(t, artifacts)
		lookupCount := 0
		svc := &Service{
			queries:   store.New(&skillPublishFakeDB{actor: activeSponsor}),
			artifacts: artifacts,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
			skillPublishReplayLookup: func(context.Context, string, string, string, string) ([]byte, string, bool, error) {
				lookupCount++
				if lookupCount == 1 {
					return nil, "", false, nil
				}
				return []byte(`{"binding_version":2,"skill":{"skill_id":"skill_race_2","manifest_version":"1.0.0"}}`), "demo-skill", true, nil
			},
			skillPublishUploader: func(context.Context, skillUploadCaller, string, string, string, skill.Package, []storedSkillPackageFile, SkillPackageUploadOptions) (idempotency.Result, bool, error) {
				return idempotency.Result{}, false, pgx.ErrNoRows
			},
		}

		res, err := svc.runSkillPublishDecision(t.Context(), typedcard.ClaimedDecision{
			ID:                 "dec_race",
			TenantID:           "tenant_1",
			RequestedByActorID: "actor_agent",
			DeciderActorID:     "actor_sponsor",
		}, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			Action:            "publish",
			Source:            "workspace",
			PackageSHA256:     canonical,
			StagedFiles:       refs,
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if res.Status != "succeeded" || lookupCount != 2 {
			t.Fatalf("got status=%q lookupCount=%d, want succeeded and 2", res.Status, lookupCount)
		}
		if remaining := countReadableStagedObjects(t, artifacts, obj1.Key, obj2.Key); remaining != 2 {
			t.Fatalf("published blobs corrupted: %d / 2 readable, want 2 / 2", remaining)
		}
	})

	t.Run("Layer 2 skips deleting live referenced published Skill blobs", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		obj1, obj2, refs, canonical := stageTwoTestSkillObjects(t, artifacts)
		var logBuf bytes.Buffer
		svc := &Service{
			artifacts: artifacts,
			logger:    slog.New(slog.NewTextHandler(&logBuf, nil)),
			stagedObjectRefChecker: func(_ context.Context, decisionID, key string) (bool, error) {
				if decisionID != "dec_live" {
					t.Fatalf("decisionID = %q, want dec_live", decisionID)
				}
				return key == obj1.Key || key == obj2.Key, nil
			},
		}

		reqBytes := mustMarshalSkillPublishRequest(t, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			PackageSHA256:     canonical,
			StagedFiles:       refs,
		})
		svc.CleanupSkillPublishDecision(t.Context(), "dec_live", "failed", reqBytes)

		if remaining := countReadableStagedObjects(t, artifacts, obj1.Key, obj2.Key); remaining != 2 {
			t.Fatalf("live published Skill blobs deleted: %d / 2 readable, want 2 / 2 INTACT", remaining)
		}
		if !strings.Contains(logBuf.String(), "still-referenced") {
			t.Fatalf("expected warning log for still-referenced blobs, got: %s", logBuf.String())
		}
	})

	t.Run("Layer 2 fails closed when reference check errors", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		obj1, obj2, refs, canonical := stageTwoTestSkillObjects(t, artifacts)
		svc := &Service{
			artifacts: artifacts,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
			stagedObjectRefChecker: func(context.Context, string, string) (bool, error) {
				return true, errors.New("db unavailable during reference check")
			},
		}
		reqBytes := mustMarshalSkillPublishRequest(t, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			PackageSHA256:     canonical,
			StagedFiles:       refs,
		})
		svc.CleanupSkillPublishDecision(t.Context(), "dec_ref_err", "failed", reqBytes)

		if remaining := countReadableStagedObjects(t, artifacts, obj1.Key, obj2.Key); remaining != 2 {
			t.Fatalf("cleanup must fail closed on reference check error: %d / 2 readable, want 2 / 2", remaining)
		}
	})

	t.Run("Layer 2 rejects foreign or malformed object keys before Delete", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		obj1, _, _, canonical := stageTwoTestSkillObjects(t, local)
		hooked := &hookObjectStore{ObjectStore: local}
		var logBuf bytes.Buffer
		svc := &Service{
			artifacts: hooked,
			logger:    slog.New(slog.NewTextHandler(&logBuf, nil)),
		}
		reqBytes := mustMarshalSkillPublishRequest(t, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			PackageSHA256:     canonical,
			StagedFiles: []typedcard.StagedSkillFileRef{
				{Path: "escape.txt", ObjectKey: "../etc/passwd"},
				{Path: "foreign.txt", ObjectKey: "tenant_other/skill/blob-1"},
				{Path: "SKILL.md", ObjectKey: obj1.Key},
			},
		})
		svc.CleanupSkillPublishDecision(t.Context(), "dec_foreign", "failed", reqBytes)

		calls := hooked.calls()
		if len(calls) != 1 || calls[0] != obj1.Key {
			t.Fatalf("Delete calls = %v, want only valid staged key [%q]", calls, obj1.Key)
		}
		if countReadableStagedObjects(t, local, obj1.Key) != 0 {
			t.Fatal("expected valid unreferenced staged object to be deleted")
		}
	})
}

func TestRunSkillPublishDecisionObjectReadErrorClassification(t *testing.T) {
	t.Parallel()

	activeSponsor := store.Actor{
		ID:          "actor_sponsor",
		TenantID:    "tenant_1",
		Kind:        "human",
		DisplayName: "Alice",
		AccountID:   pgtype.Text{String: "acc_sponsor", Valid: true},
		CreatedAt:   pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true},
	}

	t.Run("transient artifacts.Open error returns retryable Go error and preserves staged blobs", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		obj1, obj2, refs, canonical := stageTwoTestSkillObjects(t, local)
		transientIO := errors.New("temporary storage i/o timeout")
		hooked := &hookObjectStore{
			ObjectStore: local,
			openErrBy:   map[string]error{obj1.Key: transientIO},
		}
		svc := &Service{
			queries:   store.New(&skillPublishFakeDB{actor: activeSponsor}),
			artifacts: hooked,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
		}

		res, err := svc.runSkillPublishDecision(t.Context(), typedcard.ClaimedDecision{
			ID:                 "dec_transient_open",
			TenantID:           "tenant_1",
			RequestedByActorID: "actor_agent",
			DeciderActorID:     "actor_sponsor",
		}, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			PackageSHA256:     canonical,
			StagedFiles:       refs,
		})
		if !errors.Is(err, transientIO) {
			t.Fatalf("err = %v, want transient error %v", err, transientIO)
		}
		if res.Status != "" {
			t.Fatalf("expected empty DecisionResult on transient error, got %+v", res)
		}
		if remaining := countReadableStagedObjects(t, local, obj1.Key, obj2.Key); remaining != 2 {
			t.Fatalf("staged objects = %d / 2, want 2 / 2 preserved on transient Open error", remaining)
		}
	})

	t.Run("permanent ErrNotFound returns terminal failed and post-commit cleanup deletes remaining staged blobs", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		obj1, obj2, refs, canonical := stageTwoTestSkillObjects(t, local)
		// Remove obj1 so Open hits real os.ErrNotExist / artifactstore.ErrNotFound while obj2 still exists.
		if err := local.Delete(t.Context(), obj1.Key); err != nil {
			t.Fatal(err)
		}
		svc := &Service{
			queries:   store.New(&skillPublishFakeDB{actor: activeSponsor}),
			artifacts: local,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
		}
		req := typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			PackageSHA256:     canonical,
			StagedFiles:       refs,
		}

		res, err := svc.runSkillPublishDecision(t.Context(), typedcard.ClaimedDecision{
			ID:                 "dec_missing_obj",
			TenantID:           "tenant_1",
			RequestedByActorID: "actor_agent",
			DeciderActorID:     "actor_sponsor",
		}, req)
		if err != nil {
			t.Fatalf("unexpected retryable err for permanent missing object: %v", err)
		}
		if res.Status != "failed" {
			t.Fatalf("status = %q, want failed", res.Status)
		}
		// Post-commit cleanup removes the remaining staged object (obj2).
		svc.CleanupSkillPublishDecision(t.Context(), "dec_missing_obj", "failed", mustMarshalSkillPublishRequest(t, req))
		if remaining := countReadableStagedObjects(t, local, obj1.Key, obj2.Key); remaining != 0 {
			t.Fatalf("ORPHANED_STAGED_OBJECTS: %d / 2 still readable after post-commit cleanup", remaining)
		}
	})

	t.Run("content mismatch returns terminal failed", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		_, _, refs, canonical := stageTwoTestSkillObjects(t, local)
		// Corrupt declared hash of file 1 while leaving valid hex length.
		refs[0].SHA256Hex = strings.Repeat("0", 64)
		svc := &Service{
			queries:   store.New(&skillPublishFakeDB{actor: activeSponsor}),
			artifacts: local,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
		}

		res, err := svc.runSkillPublishDecision(t.Context(), typedcard.ClaimedDecision{
			ID:                 "dec_corrupt_obj",
			TenantID:           "tenant_1",
			RequestedByActorID: "actor_agent",
			DeciderActorID:     "actor_sponsor",
		}, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			PackageSHA256:     canonical,
			StagedFiles:       refs,
		})
		if err != nil || res.Status != "failed" {
			t.Fatalf("got (%+v, %v), want terminal failed with nil err", res, err)
		}
	})
}

func TestDeleteStagedSkillPackageFilesBatchDeadlineDedupAndBenignNotFound(t *testing.T) {
	t.Parallel()

	t.Run("deduplicates keys and shares one tight outer batch deadline", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		obj1, obj2, _, _ := stageTwoTestSkillObjects(t, local)
		obj3, err := local.Put(t.Context(), bytes.NewReader([]byte("third file")))
		if err != nil {
			t.Fatal(err)
		}
		hooked := &hookObjectStore{
			ObjectStore: local,
			deleteDelay: 500 * time.Millisecond,
		}
		svc := &Service{
			artifacts: hooked,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
		}

		ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
		defer cancel()
		started := time.Now()
		svc.DeleteStagedSkillPackageFiles(ctx, []typedcard.StagedSkillFileRef{
			{Path: "SKILL.md", ObjectKey: obj1.Key},
			{Path: "SKILL-dup.md", ObjectKey: obj1.Key},
			{Path: "helper.sh", ObjectKey: obj2.Key},
			{Path: "SKILL-dup2.md", ObjectKey: obj1.Key},
			{Path: "extra.txt", ObjectKey: obj3.Key},
		})
		elapsed := time.Since(started)

		if elapsed > 400*time.Millisecond {
			t.Fatalf("batch cleanup exceeded shared 50ms deadline: elapsed=%s", elapsed)
		}
		// Only obj1 should have been attempted before the shared 50ms deadline stopped the batch.
		calls := hooked.calls()
		if len(calls) != 1 || calls[0] != obj1.Key {
			t.Fatalf("Delete calls = %v, want single shared-deadline attempt [%q]", calls, obj1.Key)
		}
	})

	t.Run("deduplicates repeated keys when deletes succeed", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		obj1, obj2, _, _ := stageTwoTestSkillObjects(t, local)
		hooked := &hookObjectStore{ObjectStore: local}
		svc := &Service{
			artifacts: hooked,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
		}

		svc.DeleteStagedSkillPackageFiles(t.Context(), []typedcard.StagedSkillFileRef{
			{Path: "SKILL.md", ObjectKey: obj1.Key},
			{Path: "SKILL-dup.md", ObjectKey: obj1.Key},
			{Path: "helper.sh", ObjectKey: obj2.Key},
			{Path: "helper-dup.sh", ObjectKey: obj2.Key},
		})

		calls := hooked.calls()
		if len(calls) != 2 || calls[0] != obj1.Key || calls[1] != obj2.Key {
			t.Fatalf("Delete calls = %v, want deduplicated [%q, %q]", calls, obj1.Key, obj2.Key)
		}
		if remaining := countReadableStagedObjects(t, local, obj1.Key, obj2.Key); remaining != 0 {
			t.Fatalf("ORPHANED_STAGED_OBJECTS: %d / 2 remain", remaining)
		}
	})

	t.Run("benign ErrNotFound from non-LocalStore logs zero errors", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		obj1, obj2, refs, canonical := stageTwoTestSkillObjects(t, local)
		hooked := &hookObjectStore{
			ObjectStore: local,
			deleteErrBy: map[string]error{
				obj1.Key: artifactstore.ErrNotFound,
				obj2.Key: os.ErrNotExist,
			},
		}
		var logBuf bytes.Buffer
		svc := &Service{
			artifacts: hooked,
			logger:    slog.New(slog.NewTextHandler(&logBuf, nil)),
		}

		svc.CleanupSkillPublishDecision(t.Context(), "dec_notfound", "failed", mustMarshalSkillPublishRequest(t, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			PackageSHA256:     canonical,
			StagedFiles:       refs,
		}))

		if logBuf.Len() != 0 {
			t.Fatalf("expected 0 error logs for benign ErrNotFound/os.ErrNotExist, got: %s", logBuf.String())
		}
	})

	t.Run("canceled parent context still cleans up and delete error does not stop sibling deletes", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		obj1, obj2, refs, canonical := stageTwoTestSkillObjects(t, local)
		hooked := &hookObjectStore{
			ObjectStore: local,
			deleteErrBy: map[string]error{obj1.Key: errors.New("simulated delete failure")},
		}
		svc := &Service{
			artifacts: hooked,
			logger:    nil, // verify nil logger never panics on cleanup errors
		}
		canceledCtx, cancel := context.WithCancel(t.Context())
		cancel()

		svc.CleanupSkillPublishDecision(canceledCtx, "dec_canceled_err", "failed", mustMarshalSkillPublishRequest(t, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			PackageSHA256:     canonical,
			StagedFiles:       refs,
		}))

		if countReadableStagedObjects(t, local, obj1.Key) != 1 {
			t.Fatal("expected obj1 to remain when delete was forced to fail")
		}
		if countReadableStagedObjects(t, local, obj2.Key) != 0 {
			t.Fatal("expected obj2 to still be deleted after obj1 delete error under canceled parent ctx")
		}
	})
}

func TestRunSkillPublishDecisionSuccessAndTransientUploadPreservation(t *testing.T) {
	t.Parallel()

	activeSponsor := store.Actor{
		ID:          "actor_sponsor",
		TenantID:    "tenant_1",
		Kind:        "human",
		DisplayName: "Alice",
		AccountID:   pgtype.Text{String: "acc_sponsor", Valid: true},
		CreatedAt:   pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true},
	}

	t.Run("succeeded publish preserves published Skill artifacts intact", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		obj1, obj2, refs, canonical := stageTwoTestSkillObjects(t, artifacts)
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
			Action:            "install",
			Source:            "https://github.com/acme/skills/demo-skill",
			PackageSHA256:     canonical,
			StagedFiles:       refs,
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if res.Status != "succeeded" {
			t.Fatalf("status = %q, want succeeded", res.Status)
		}
		if remaining := countReadableStagedObjects(t, artifacts, obj1.Key, obj2.Key); remaining != 2 {
			t.Fatalf("expected 2 / 2 published Skill artifacts intact on success, got %d / 2", remaining)
		}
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

	t.Run("unknown commit outcome and transient upload error preserve staged objects", func(t *testing.T) {
		for name, uploadErr := range map[string]error{
			"transient upload error": errors.New("serialization failure"),
			"unknown commit outcome": errors.Join(errSkillCommitOutcomeUnknown, errors.New("eof on commit")),
		} {
			t.Run(name, func(t *testing.T) {
				artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
				if err != nil {
					t.Fatal(err)
				}
				obj1, obj2, refs, canonical := stageTwoTestSkillObjects(t, artifacts)
				referenced := errors.Is(uploadErr, errSkillCommitOutcomeUnknown)
				svc := &Service{
					queries:   store.New(&skillPublishFakeDB{actor: activeSponsor}),
					artifacts: artifacts,
					logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
					skillPublishUploader: func(context.Context, skillUploadCaller, string, string, string, skill.Package, []storedSkillPackageFile, SkillPackageUploadOptions) (idempotency.Result, bool, error) {
						return idempotency.Result{}, referenced, uploadErr
					},
				}
				_, err = svc.runSkillPublishDecision(t.Context(), typedcard.ClaimedDecision{
					ID:                 "dec_retryable",
					TenantID:           "tenant_1",
					RequestedByActorID: "actor_agent",
					DeciderActorID:     "actor_sponsor",
				}, typedcard.AgentSkillPublishRequest{
					AgentManagementID: "agent_mgmt_1",
					PackageSHA256:     canonical,
					StagedFiles:       refs,
				})
				if !errors.Is(err, uploadErr) {
					t.Fatalf("err = %v, want %v", err, uploadErr)
				}
				if remaining := countReadableStagedObjects(t, artifacts, obj1.Key, obj2.Key); remaining != 2 {
					t.Fatalf("expected 2 / 2 staged objects preserved, got %d / 2", remaining)
				}
			})
		}
	})
}
