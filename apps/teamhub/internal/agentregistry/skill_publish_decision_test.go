package agentregistry

import (
	"bytes"
	"context"
	"crypto/sha256"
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
	mu              sync.Mutex
	openErrBy       map[string]error
	onOpen          func(key string)
	deleteErrBy     map[string]error
	onPut           func(call int)
	putCalls        int
	failPutAt       int
	putErr          error
	deleteDelay     time.Duration
	deleteCalls     []string
	deleteDeadlines []time.Time
}

func (s *hookObjectStore) Put(ctx context.Context, source io.Reader) (artifactstore.Object, error) {
	s.mu.Lock()
	s.putCalls++
	shouldFail := s.failPutAt > 0 && s.putCalls == s.failPutAt
	err := s.putErr
	s.mu.Unlock()
	if shouldFail {
		return artifactstore.Object{}, err
	}
	return s.ObjectStore.Put(ctx, source)
}

func (s *hookObjectStore) PutIfAbsent(ctx context.Context, key string, source io.Reader, expectedSize int64, expectedSHA256 [sha256.Size]byte) (artifactstore.Object, bool, error) {
	s.mu.Lock()
	s.putCalls++
	call := s.putCalls
	onPut := s.onPut
	shouldFail := s.failPutAt > 0 && call == s.failPutAt
	err := s.putErr
	s.mu.Unlock()
	if onPut != nil {
		onPut(call)
	}
	if shouldFail {
		return artifactstore.Object{}, false, err
	}
	return s.ObjectStore.PutIfAbsent(ctx, key, source, expectedSize, expectedSHA256)
}

func (s *hookObjectStore) Open(ctx context.Context, key string) (io.ReadCloser, error) {
	if s.onOpen != nil {
		s.onOpen(key)
	}
	if err, ok := s.openErrBy[key]; ok {
		return nil, err
	}
	return s.ObjectStore.Open(ctx, key)
}

func (s *hookObjectStore) Delete(ctx context.Context, key string) error {
	s.mu.Lock()
	s.deleteCalls = append(s.deleteCalls, key)
	if dl, ok := ctx.Deadline(); ok {
		s.deleteDeadlines = append(s.deleteDeadlines, dl)
	}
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

func makeTestSkillPackage(t *testing.T) skill.Package {
	t.Helper()
	skillMD := []byte("---\nname: demo-skill\ndescription: Demo skill\n---\n# Demo\n")
	helper := []byte("#!/bin/sh\necho ok\n")
	matter, err := skill.ParsePackageFrontmatter(skillMD)
	if err != nil {
		t.Fatal(err)
	}
	files := []skill.PackageFile{
		{Path: "SKILL.md", MediaType: "text/markdown", SizeBytes: int64(len(skillMD)), SHA256: sha256.Sum256(skillMD), Content: skillMD},
		{Path: "helper.sh", MediaType: "text/plain", SizeBytes: int64(len(helper)), SHA256: sha256.Sum256(helper), Content: helper},
	}
	return skill.Package{
		Frontmatter: matter,
		Name:        matter.Name,
		Description: matter.Description,
		Files:       files,
		SizeBytes:   int64(len(skillMD) + len(helper)),
		SHA256:      skill.CanonicalPackageDigest(files),
	}
}

func stageTwoTestSkillObjects(t *testing.T, artifacts artifactstore.ObjectStore, tenantID, decisionID string) (string, string, []typedcard.StagedSkillFileRef, string) {
	t.Helper()
	pkg := makeTestSkillPackage(t)
	stager := &Service{
		artifacts: artifacts,
		logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
	}
	refs, err := stager.StageSkillPackageFiles(t.Context(), tenantID, decisionID, pkg)
	if err != nil {
		t.Fatal(err)
	}
	return refs[0].ObjectKey, refs[1].ObjectKey, refs, hex.EncodeToString(pkg.SHA256[:])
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

func makeApprovedSkillClaim(t *testing.T, decisionID, tenantID string, req typedcard.AgentSkillPublishRequest) typedcard.ClaimedDecision {
	t.Helper()
	viewJSON, err := json.Marshal(typedcard.AgentChangeView{
		Action:      typedcard.AgentChangeActionSkillInstall,
		AgentName:   "Nova",
		SkillReview: &typedcard.AgentSkillReviewView{SkillName: "demo-skill"},
	})
	if err != nil {
		t.Fatal(err)
	}
	rawReq := mustMarshalSkillPublishRequest(t, req)
	digest, err := typedcard.ComputeDecisionPayloadDigest(typedcard.DecisionKindAgentChange, viewJSON, rawReq)
	if err != nil {
		t.Fatal(err)
	}
	var reqObj map[string]any
	if err := json.Unmarshal(rawReq, &reqObj); err != nil {
		t.Fatal(err)
	}
	reqObj["payload_digest"] = digest
	sealedReq, err := json.Marshal(reqObj)
	if err != nil {
		t.Fatal(err)
	}
	answerJSON, err := json.Marshal(map[string]any{
		"decision":                "approve",
		"approved_payload_digest": digest,
	})
	if err != nil {
		t.Fatal(err)
	}
	return typedcard.ClaimedDecision{
		ID:                 decisionID,
		Kind:               typedcard.DecisionKindAgentChange,
		TenantID:           tenantID,
		RequestedByActorID: "actor_agent",
		DeciderActorID:     "actor_sponsor",
		View:               viewJSON,
		Request:            sealedReq,
		Answer:             answerJSON,
	}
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
			decisionID := typedcard.NewDecisionID()
			key1, key2, refs, canonical := stageTwoTestSkillObjects(t, artifacts, "tenant_1", decisionID)
			reqBytes := mustMarshalSkillPublishRequest(t, typedcard.AgentSkillPublishRequest{
				AgentManagementID: "agent_mgmt_1",
				OperationID:       "op-" + status,
				Action:            "install",
				Source:            "https://github.com/acme/skills/demo",
				PackageSHA256:     canonical,
				StagedFiles:       refs,
			})

			if outcome, err := svc.CleanupSkillPublishDecision(t.Context(), "tenant_1", decisionID, status, reqBytes); err != nil || outcome != typedcard.DecisionCleanupOutcomeCleaned {
				t.Fatalf("CleanupSkillPublishDecision(%s) = (%q, %v), want (cleaned, nil)", status, outcome, err)
			}

			if remaining := countReadableStagedObjects(t, artifacts, key1, key2); remaining != 0 {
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
		setup       func(t *testing.T, artifacts artifactstore.ObjectStore, decisionID string, refs []typedcard.StagedSkillFileRef, canonical string) (*Service, typedcard.AgentSkillPublishRequest)
		wantOutcome string
	}{
		{
			name: "incomplete staged request",
			setup: func(_ *testing.T, artifacts artifactstore.ObjectStore, _ string, refs []typedcard.StagedSkillFileRef, canonical string) (*Service, typedcard.AgentSkillPublishRequest) {
				return &Service{artifacts: artifacts, logger: slog.New(slog.NewTextHandler(os.Stderr, nil))},
					typedcard.AgentSkillPublishRequest{AgentManagementID: "", PackageSHA256: canonical, StagedFiles: refs}
			},
			wantOutcome: "the staged Skill package request is incomplete.",
		},
		{
			name: "sponsor inactive",
			setup: func(_ *testing.T, artifacts artifactstore.ObjectStore, _ string, refs []typedcard.StagedSkillFileRef, canonical string) (*Service, typedcard.AgentSkillPublishRequest) {
				return &Service{queries: store.New(&skillPublishFakeDB{err: pgx.ErrNoRows}), artifacts: artifacts, logger: slog.New(slog.NewTextHandler(os.Stderr, nil))},
					typedcard.AgentSkillPublishRequest{AgentManagementID: "agent_mgmt_1", PackageSHA256: canonical, StagedFiles: refs}
			},
			wantOutcome: "the Sponsor is no longer active.",
		},
		{
			name: "sponsor without account",
			setup: func(_ *testing.T, artifacts artifactstore.ObjectStore, _ string, refs []typedcard.StagedSkillFileRef, canonical string) (*Service, typedcard.AgentSkillPublishRequest) {
				noAcct := activeSponsor
				noAcct.AccountID = pgtype.Text{}
				return &Service{queries: store.New(&skillPublishFakeDB{actor: noAcct}), artifacts: artifacts, logger: slog.New(slog.NewTextHandler(os.Stderr, nil))},
					typedcard.AgentSkillPublishRequest{AgentManagementID: "agent_mgmt_1", PackageSHA256: canonical, StagedFiles: refs}
			},
			wantOutcome: "the Sponsor no longer has an account.",
		},
		{
			name: "package digest mismatch",
			setup: func(_ *testing.T, artifacts artifactstore.ObjectStore, _ string, refs []typedcard.StagedSkillFileRef, _ string) (*Service, typedcard.AgentSkillPublishRequest) {
				return &Service{queries: store.New(&skillPublishFakeDB{actor: activeSponsor}), artifacts: artifacts, logger: slog.New(slog.NewTextHandler(os.Stderr, nil))},
					typedcard.AgentSkillPublishRequest{AgentManagementID: "agent_mgmt_1", PackageSHA256: strings.Repeat("f", 64), StagedFiles: refs}
			},
			wantOutcome: "staged Skill package digest does not match the approved package.",
		},
		{
			name: "terminal upload default name conflict",
			setup: func(t *testing.T, artifacts artifactstore.ObjectStore, decisionID string, refs []typedcard.StagedSkillFileRef, canonical string) (*Service, typedcard.AgentSkillPublishRequest) {
				return &Service{
					queries:   store.New(&skillPublishFakeDB{actor: activeSponsor}),
					artifacts: artifacts,
					logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
					skillPublishUploader: func(_ context.Context, _ skillUploadCaller, _, _, _ string, _ skill.Package, _ []storedSkillPackageFile, opts SkillPackageUploadOptions) (idempotency.Result, bool, error) {
						if opts.ConfirmDecisionID != decisionID {
							t.Fatalf("ConfirmDecisionID = %q, want %s", opts.ConfirmDecisionID, decisionID)
						}
						return idempotency.Result{}, false, ErrSkillDefaultNameConflict
					},
				}, typedcard.AgentSkillPublishRequest{AgentManagementID: "agent_mgmt_1", PackageSHA256: canonical, StagedFiles: refs}
			},
			wantOutcome: "the Skill conflicts with an existing managed default or effective Skill policy.",
		},
		{
			name: "stale executor aborted when decision left executing status",
			setup: func(_ *testing.T, artifacts artifactstore.ObjectStore, _ string, refs []typedcard.StagedSkillFileRef, canonical string) (*Service, typedcard.AgentSkillPublishRequest) {
				return &Service{
					queries:   store.New(&skillPublishFakeDB{actor: activeSponsor}),
					artifacts: artifacts,
					logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
					skillPublishUploader: func(context.Context, skillUploadCaller, string, string, string, skill.Package, []storedSkillPackageFile, SkillPackageUploadOptions) (idempotency.Result, bool, error) {
						return idempotency.Result{}, false, errSkillPublishDecisionNotExecuting
					},
				}, typedcard.AgentSkillPublishRequest{AgentManagementID: "agent_mgmt_1", PackageSHA256: canonical, StagedFiles: refs}
			},
			wantOutcome: "the Skill confirmation decision is no longer executing.",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
			if err != nil {
				t.Fatal(err)
			}
			decisionID := typedcard.NewDecisionID()
			key1, key2, refs, canonical := stageTwoTestSkillObjects(t, artifacts, "tenant_1", decisionID)
			svc, req := tc.setup(t, artifacts, decisionID, refs, canonical)

			res, err := svc.runSkillPublishDecision(t.Context(), makeApprovedSkillClaim(t, decisionID, "tenant_1", req), req)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if res.Status != "failed" || res.Outcome != tc.wantOutcome {
				t.Fatalf("result = %+v, want status=failed outcome=%q", res, tc.wantOutcome)
			}
			// R1-P1-1: executor must NEVER delete staged blobs before finishDecision commits.
			if remaining := countReadableStagedObjects(t, artifacts, key1, key2); remaining != 2 {
				t.Fatalf("pre-commit staged objects = %d / 2, want 2 / 2 preserved until finishDecision commits", remaining)
			}

			// Once finishDecision commits failed, post-commit cleanup deletes all staged blobs.
			if outcome, err := svc.CleanupSkillPublishDecision(t.Context(), "tenant_1", decisionID, "failed", mustMarshalSkillPublishRequest(t, req)); err != nil || outcome != typedcard.DecisionCleanupOutcomeCleaned {
				t.Fatalf("CleanupSkillPublishDecision(failed) = (%q, %v), want (cleaned, nil)", outcome, err)
			}
			if remaining := countReadableStagedObjects(t, artifacts, key1, key2); remaining != 0 {
				t.Fatalf("ORPHANED_STAGED_OBJECTS: %d / 2 still readable after post-commit failed cleanup", remaining)
			}
		})
	}
}

func TestSkillPublishDecisionProtectsCommittedAndCrossTenantBlobs(t *testing.T) {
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
		decisionID := typedcard.NewDecisionID()
		key1, key2, refs, canonical := stageTwoTestSkillObjects(t, artifacts, "tenant_1", decisionID)
		viewJSON, err := json.Marshal(typedcard.AgentChangeView{
			Action:      typedcard.AgentChangeActionSkillInstall,
			AgentName:   "Nova",
			SkillReview: &typedcard.AgentSkillReviewView{SkillName: "demo-skill"},
		})
		if err != nil {
			t.Fatal(err)
		}

		svc := &Service{
			queries:   store.New(&skillPublishFakeDB{err: pgx.ErrNoRows}),
			artifacts: artifacts,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
			skillPublishReplayLookup: func(_ context.Context, tenantID, agentActorID, gotDecisionID, packageSHA256 string) ([]byte, string, bool, error) {
				if tenantID != "tenant_1" || agentActorID != "actor_agent" || gotDecisionID != decisionID || packageSHA256 != canonical {
					t.Fatalf("unexpected replay lookup args: (%q, %q, %q, %q)", tenantID, agentActorID, gotDecisionID, packageSHA256)
				}
				return []byte(`{"binding_version":7,"skill":{"skill_id":"skill_live_7","manifest_version":"1.2.0"}}`), "", true, nil
			},
		}

		res, err := svc.runSkillPublishDecision(t.Context(), typedcard.ClaimedDecision{
			ID:                 decisionID,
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
			t.Fatalf("status = %q, want succeeded", res.Status)
		}
		if remaining := countReadableStagedObjects(t, artifacts, key1, key2); remaining != 2 {
			t.Fatalf("published blobs corrupted: %d / 2 readable, want 2 / 2", remaining)
		}
	})

	t.Run("Layer 1 re-checks committed replay when upload aborts on non-executing decision", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		decisionID := typedcard.NewDecisionID()
		key1, key2, refs, canonical := stageTwoTestSkillObjects(t, artifacts, "tenant_1", decisionID)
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
				return idempotency.Result{}, false, errSkillPublishDecisionNotExecuting
			},
		}

		req := typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			Action:            "publish",
			Source:            "workspace",
			PackageSHA256:     canonical,
			StagedFiles:       refs,
		}
		res, err := svc.runSkillPublishDecision(t.Context(), makeApprovedSkillClaim(t, decisionID, "tenant_1", req), req)
		if err != nil || res.Status != "succeeded" || lookupCount != 2 {
			t.Fatalf("got (%+v, %v, lookupCount=%d), want succeeded with lookupCount=2", res, err, lookupCount)
		}
		if remaining := countReadableStagedObjects(t, artifacts, key1, key2); remaining != 2 {
			t.Fatalf("published blobs corrupted: %d / 2 readable, want 2 / 2", remaining)
		}
	})

	t.Run("Layer 2 skips deleting live referenced published Skill blobs and fails closed on DB error", func(t *testing.T) {
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		decisionID := typedcard.NewDecisionID()
		key1, key2, refs, canonical := stageTwoTestSkillObjects(t, artifacts, "tenant_1", decisionID)
		reqBytes := mustMarshalSkillPublishRequest(t, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			PackageSHA256:     canonical,
			StagedFiles:       refs,
		})

		svcLive := &Service{
			artifacts: artifacts,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
			stagedObjectRefChecker: func(_ context.Context, _ string, key string) (bool, error) {
				return key == key1 || key == key2, nil
			},
		}
		if outcome, err := svcLive.CleanupSkillPublishDecision(t.Context(), "tenant_1", decisionID, "failed", reqBytes); err != nil || outcome != typedcard.DecisionCleanupOutcomeSkipped {
			t.Fatalf("CleanupSkillPublishDecision(live) = (%q, %v), want (skipped, nil)", outcome, err)
		}
		if remaining := countReadableStagedObjects(t, artifacts, key1, key2); remaining != 2 {
			t.Fatalf("live blobs deleted: %d / 2 readable, want 2 / 2", remaining)
		}

		svcErr := &Service{
			artifacts: artifacts,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
			stagedObjectRefChecker: func(context.Context, string, string) (bool, error) {
				return true, errors.New("db unavailable")
			},
		}
		if _, err := svcErr.CleanupSkillPublishDecision(t.Context(), "tenant_1", decisionID, "failed", reqBytes); err == nil {
			t.Fatal("expected retryable error on reference check failure")
		}
		if remaining := countReadableStagedObjects(t, artifacts, key1, key2); remaining != 2 {
			t.Fatalf("reference check error must fail closed: %d / 2 readable, want 2 / 2", remaining)
		}
	})

	t.Run("R2-P1-2 rejects foreign tenant, mismatched decision, and mixed generic keys in BOTH cleanup and run", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		decA1 := typedcard.NewDecisionID()
		decA2 := typedcard.NewDecisionID()
		decB := typedcard.NewDecisionID()
		keyA1, _, _, canonical := stageTwoTestSkillObjects(t, local, "tenant_A", decA1)
		keyA2OtherDec, _, _, _ := stageTwoTestSkillObjects(t, local, "tenant_A", decA2)
		keyTenantB, _, refsTenantB, _ := stageTwoTestSkillObjects(t, local, "tenant_B", decB)
		genericDocBlob, err := local.Put(t.Context(), bytes.NewReader([]byte("unrelated document bytes")))
		if err != nil {
			t.Fatal(err)
		}

		hooked := &hookObjectStore{ObjectStore: local}
		svc := &Service{
			queries:   store.New(&skillPublishFakeDB{actor: activeSponsor}),
			artifacts: hooked,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
		}

		// 1. runSkillPublishDecision must refuse opening Tenant B's staged key under Tenant A!
		crossReq := typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			PackageSHA256:     canonical,
			StagedFiles:       refsTenantB,
		}
		res, err := svc.runSkillPublishDecision(t.Context(), makeApprovedSkillClaim(t, decA1, "tenant_A", crossReq), crossReq)
		if err != nil || res.Status != "failed" || res.Outcome != "staged Skill file metadata is invalid." {
			t.Fatalf("cross-tenant run = (%+v, %v), want terminal metadata failure", res, err)
		}

		// 2. CleanupSkillPublishDecision under Tenant A / decA1 must delete ONLY keyA1,
		// leaving Tenant B, Tenant A's other decision, and generic document blobs 100% intact!
		reqBytes := mustMarshalSkillPublishRequest(t, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			PackageSHA256:     canonical,
			StagedFiles: []typedcard.StagedSkillFileRef{
				{Path: "escape.txt", ObjectKey: "../etc/passwd"},
				{Path: "tenant_b.md", ObjectKey: keyTenantB},
				{Path: "other_decision.md", ObjectKey: keyA2OtherDec},
				{Path: "generic_doc.bin", ObjectKey: genericDocBlob.Key},
				{Path: "SKILL.md", ObjectKey: keyA1},
			},
		})
		if outcome, err := svc.CleanupSkillPublishDecision(t.Context(), "tenant_A", decA1, "failed", reqBytes); err != nil || outcome != typedcard.DecisionCleanupOutcomeCleaned {
			t.Fatalf("CleanupSkillPublishDecision(cross-tenant) = (%q, %v), want (cleaned, nil)", outcome, err)
		}

		calls := hooked.calls()
		if len(calls) != 1 || calls[0] != keyA1 {
			t.Fatalf("Delete calls = %v, want ONLY Tenant A decA1 key [%q]", calls, keyA1)
		}
		if countReadableStagedObjects(t, local, keyA1) != 0 {
			t.Fatal("expected Tenant A's own valid staged key to be deleted")
		}
		if remaining := countReadableStagedObjects(t, local, keyTenantB, keyA2OtherDec, genericDocBlob.Key); remaining != 3 {
			t.Fatalf("protected foreign/other-decision/non-staged blobs = %d / 3, want 3 / 3 INTACT", remaining)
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
		decisionID := typedcard.NewDecisionID()
		key1, key2, refs, canonical := stageTwoTestSkillObjects(t, local, "tenant_1", decisionID)
		transientIO := errors.New("temporary storage i/o timeout")
		hooked := &hookObjectStore{
			ObjectStore: local,
			openErrBy:   map[string]error{key1: transientIO},
		}
		svc := &Service{
			queries:   store.New(&skillPublishFakeDB{actor: activeSponsor}),
			artifacts: hooked,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
		}

		req := typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			PackageSHA256:     canonical,
			StagedFiles:       refs,
		}
		res, err := svc.runSkillPublishDecision(t.Context(), makeApprovedSkillClaim(t, decisionID, "tenant_1", req), req)
		if !errors.Is(err, transientIO) || res.Status != "" {
			t.Fatalf("got (%+v, %v), want empty result with transient error", res, err)
		}
		if remaining := countReadableStagedObjects(t, local, key1, key2); remaining != 2 {
			t.Fatalf("staged objects = %d / 2, want 2 / 2 preserved on transient Open error", remaining)
		}
	})

	t.Run("permanent ErrNotFound returns terminal failed and post-commit cleanup deletes remaining staged blobs", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		decisionID := typedcard.NewDecisionID()
		key1, key2, refs, canonical := stageTwoTestSkillObjects(t, local, "tenant_1", decisionID)
		if err := local.Delete(t.Context(), key1); err != nil {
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

		res, err := svc.runSkillPublishDecision(t.Context(), makeApprovedSkillClaim(t, decisionID, "tenant_1", req), req)
		if err != nil || res.Status != "failed" {
			t.Fatalf("got (%+v, %v), want terminal failed with nil err", res, err)
		}
		if outcome, err := svc.CleanupSkillPublishDecision(t.Context(), "tenant_1", decisionID, "failed", mustMarshalSkillPublishRequest(t, req)); err != nil || outcome != typedcard.DecisionCleanupOutcomeCleaned {
			t.Fatalf("CleanupSkillPublishDecision(missing) = (%q, %v), want (cleaned, nil)", outcome, err)
		}
		if remaining := countReadableStagedObjects(t, local, key1, key2); remaining != 0 {
			t.Fatalf("ORPHANED_STAGED_OBJECTS: %d / 2 still readable after post-commit cleanup", remaining)
		}
	})

	t.Run("content mismatch returns terminal failed", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		decisionID := typedcard.NewDecisionID()
		_, _, refs, canonical := stageTwoTestSkillObjects(t, local, "tenant_1", decisionID)
		refs[0].SHA256Hex = strings.Repeat("0", 64)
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
		res, err := svc.runSkillPublishDecision(t.Context(), makeApprovedSkillClaim(t, decisionID, "tenant_1", req), req)
		if err != nil || res.Status != "failed" {
			t.Fatalf("got (%+v, %v), want terminal failed with nil err", res, err)
		}
	})
}

func TestSkillCleanupBatchDeadlineDedupAndNonBatchRollbackDetachment(t *testing.T) {
	t.Parallel()

	t.Run("R2-P2-1 skill_package 2nd-write rollback finishes past short HTTP request deadline", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		pkg := makeTestSkillPackage(t)
		putErr := errors.New("disk busy on second file")
		hooked := &hookObjectStore{
			ObjectStore: local,
			failPutAt:   2,
			putErr:      putErr,
			deleteDelay: 180 * time.Millisecond,
		}
		svc := &Service{
			artifacts: hooked,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
		}

		shortReqCtx, cancel := context.WithTimeout(t.Context(), 60*time.Millisecond)
		defer cancel()
		if _, err := svc.storeSkillPackageFiles(shortReqCtx, pkg); !errors.Is(err, putErr) {
			t.Fatalf("storeSkillPackageFiles err = %v, want %v", err, putErr)
		}
		calls := hooked.calls()
		if len(calls) != 1 {
			t.Fatalf("expected 1 rollback delete call, got %v", calls)
		}
		if remaining := countReadableStagedObjects(t, local, calls[0]); remaining != 0 {
			t.Fatalf("rollback leaked %d / 1 blob when parent HTTP request had short deadline", remaining)
		}
	})

	t.Run("R2-P2-1 DeleteStagedSkillPackageFiles detaches from short HTTP request deadline", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		decisionID := typedcard.NewDecisionID()
		key1, key2, refs, _ := stageTwoTestSkillObjects(t, local, "tenant_1", decisionID)
		hooked := &hookObjectStore{
			ObjectStore: local,
			deleteDelay: 100 * time.Millisecond,
		}
		svc := &Service{
			artifacts: hooked,
			logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
		}

		shortHTTPCtx, cancel := context.WithTimeout(t.Context(), 40*time.Millisecond)
		defer cancel()
		svc.DeleteStagedSkillPackageFiles(shortHTTPCtx, "tenant_1", decisionID, refs)

		if remaining := countReadableStagedObjects(t, local, key1, key2); remaining != 0 {
			t.Fatalf("DeleteStagedSkillPackageFiles truncated by short HTTP deadline: %d / 2 remain", remaining)
		}
	})

	t.Run("R1-P2-2 CleanupSkillPublishDecision deduplicates keys and shares one tight batch deadline", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		decisionID := typedcard.NewDecisionID()
		key1, key2, _, canonical := stageTwoTestSkillObjects(t, local, "tenant_1", decisionID)
		key3, err := artifactstore.NewDecisionBoundStagedSkillKey("tenant_1", decisionID)
		if err != nil {
			t.Fatal(err)
		}
		third := []byte("third file")
		if _, _, err := local.PutIfAbsent(t.Context(), key3, bytes.NewReader(third), int64(len(third)), sha256.Sum256(third)); err != nil {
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

		batchCtx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
		defer cancel()
		started := time.Now()
		if _, err := svc.CleanupSkillPublishDecision(batchCtx, "tenant_1", decisionID, "failed", mustMarshalSkillPublishRequest(t, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			PackageSHA256:     canonical,
			StagedFiles: []typedcard.StagedSkillFileRef{
				{Path: "SKILL.md", ObjectKey: key1},
				{Path: "SKILL-dup.md", ObjectKey: key1},
				{Path: "helper.sh", ObjectKey: key2},
				{Path: "SKILL-dup2.md", ObjectKey: key1},
				{Path: "extra.txt", ObjectKey: key3},
			},
		})); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("CleanupSkillPublishDecision(tight batch) err = %v, want context.DeadlineExceeded", err)
		}
		elapsed := time.Since(started)

		if elapsed > 400*time.Millisecond {
			t.Fatalf("batch cleanup exceeded shared 50ms deadline: elapsed=%s", elapsed)
		}
		calls := hooked.calls()
		if len(calls) != 1 || calls[0] != key1 {
			t.Fatalf("Delete calls = %v, want single shared-deadline attempt [%q]", calls, key1)
		}
	})

	t.Run("deduplicates repeated keys and treats benign ErrNotFound as zero errors", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		decisionID := typedcard.NewDecisionID()
		key1, key2, _, canonical := stageTwoTestSkillObjects(t, local, "tenant_1", decisionID)
		hooked := &hookObjectStore{
			ObjectStore: local,
			deleteErrBy: map[string]error{
				key1: artifactstore.ErrNotFound,
				key2: os.ErrNotExist,
			},
		}
		var logBuf bytes.Buffer
		svc := &Service{
			artifacts: hooked,
			logger:    slog.New(slog.NewTextHandler(&logBuf, nil)),
		}

		if outcome, err := svc.CleanupSkillPublishDecision(t.Context(), "tenant_1", decisionID, "failed", mustMarshalSkillPublishRequest(t, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			PackageSHA256:     canonical,
			StagedFiles: []typedcard.StagedSkillFileRef{
				{Path: "SKILL.md", ObjectKey: key1},
				{Path: "SKILL-dup.md", ObjectKey: key1},
				{Path: "helper.sh", ObjectKey: key2},
				{Path: "helper-dup.sh", ObjectKey: key2},
			},
		})); err != nil || outcome != typedcard.DecisionCleanupOutcomeCleaned {
			t.Fatalf("CleanupSkillPublishDecision(notfound) = (%q, %v), want (cleaned, nil)", outcome, err)
		}

		calls := hooked.calls()
		if len(calls) != 2 || calls[0] != key1 || calls[1] != key2 {
			t.Fatalf("Delete calls = %v, want deduplicated [%q, %q]", calls, key1, key2)
		}
		if logBuf.Len() != 0 {
			t.Fatalf("expected 0 error logs for benign ErrNotFound/os.ErrNotExist, got: %s", logBuf.String())
		}
	})

	t.Run("canceled parent context still cleans up and delete error does not stop sibling deletes", func(t *testing.T) {
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		decisionID := typedcard.NewDecisionID()
		key1, key2, refs, canonical := stageTwoTestSkillObjects(t, local, "tenant_1", decisionID)
		hooked := &hookObjectStore{
			ObjectStore: local,
			deleteErrBy: map[string]error{key1: errors.New("simulated delete failure")},
		}
		svc := &Service{
			artifacts: hooked,
			logger:    nil,
		}
		canceledCtx, cancel := context.WithCancel(t.Context())
		cancel()

		if _, err := svc.CleanupSkillPublishDecision(canceledCtx, "tenant_1", decisionID, "failed", mustMarshalSkillPublishRequest(t, typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			PackageSHA256:     canonical,
			StagedFiles:       refs,
		})); err == nil {
			t.Fatal("expected delete failure error to be returned")
		}

		if countReadableStagedObjects(t, local, key1) != 1 || countReadableStagedObjects(t, local, key2) != 0 {
			t.Fatal("expected obj1 to stay on forced delete error and obj2 to be deleted")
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
		decisionID := typedcard.NewDecisionID()
		key1, key2, refs, canonical := stageTwoTestSkillObjects(t, artifacts, "tenant_1", decisionID)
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

		req := typedcard.AgentSkillPublishRequest{
			AgentManagementID: "agent_mgmt_1",
			Action:            "install",
			Source:            "https://github.com/acme/skills/demo-skill",
			PackageSHA256:     canonical,
			StagedFiles:       refs,
		}
		res, err := svc.runSkillPublishDecision(t.Context(), makeApprovedSkillClaim(t, decisionID, "tenant_1", req), req)
		if err != nil || res.Status != "succeeded" {
			t.Fatalf("got (%+v, %v), want succeeded", res, err)
		}
		if remaining := countReadableStagedObjects(t, artifacts, key1, key2); remaining != 2 {
			t.Fatalf("expected 2 / 2 published Skill artifacts intact on success, got %d / 2", remaining)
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
				decisionID := typedcard.NewDecisionID()
				key1, key2, refs, canonical := stageTwoTestSkillObjects(t, artifacts, "tenant_1", decisionID)
				referenced := errors.Is(uploadErr, errSkillCommitOutcomeUnknown)
				svc := &Service{
					queries:   store.New(&skillPublishFakeDB{actor: activeSponsor}),
					artifacts: artifacts,
					logger:    slog.New(slog.NewTextHandler(os.Stderr, nil)),
					skillPublishUploader: func(context.Context, skillUploadCaller, string, string, string, skill.Package, []storedSkillPackageFile, SkillPackageUploadOptions) (idempotency.Result, bool, error) {
						return idempotency.Result{}, referenced, uploadErr
					},
				}
				req := typedcard.AgentSkillPublishRequest{
					AgentManagementID: "agent_mgmt_1",
					PackageSHA256:     canonical,
					StagedFiles:       refs,
				}
				_, err = svc.runSkillPublishDecision(t.Context(), makeApprovedSkillClaim(t, decisionID, "tenant_1", req), req)
				if !errors.Is(err, uploadErr) {
					t.Fatalf("err = %v, want %v", err, uploadErr)
				}
				if remaining := countReadableStagedObjects(t, artifacts, key1, key2); remaining != 2 {
					t.Fatalf("expected 2 / 2 staged objects preserved, got %d / 2", remaining)
				}
			})
		}
	})
}
