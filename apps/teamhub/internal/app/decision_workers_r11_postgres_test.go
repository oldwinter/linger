package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func (f *r8DelegatedSkillFixture) createApprovedSkillDecisionWithKeyMode(t *testing.T, opID string, legacyKey, delegated bool) (string, []typedcard.StagedSkillFileRef, string) {
	t.Helper()
	ctx := t.Context()
	skillMD := []byte("---\nname: demo-r11-skill\ndescription: R11 test skill\n---\n# Demo\n")
	helper := []byte("#!/bin/sh\necho ok\n")
	matter, err := skill.ParsePackageFrontmatter(skillMD)
	if err != nil {
		t.Fatal(err)
	}
	pkgFiles := []skill.PackageFile{
		{Path: "SKILL.md", MediaType: "text/markdown", SizeBytes: int64(len(skillMD)), SHA256: sha256.Sum256(skillMD), Content: skillMD},
		{Path: "helper.sh", MediaType: "text/plain", SizeBytes: int64(len(helper)), SHA256: sha256.Sum256(helper), Content: helper},
	}
	pkg := skill.Package{
		Frontmatter: matter,
		Name:        matter.Name,
		Description: matter.Description,
		Files:       pkgFiles,
		SizeBytes:   int64(len(skillMD) + len(helper)),
		SHA256:      skill.CanonicalPackageDigest(pkgFiles),
	}
	pkgSHA := hex.EncodeToString(pkg.SHA256[:])
	decisionID := typedcard.NewDecisionID()

	var refs []typedcard.StagedSkillFileRef
	if !legacyKey {
		refs, err = f.app.agents.StageSkillPackageFiles(ctx, f.tenantID, decisionID, pkg)
		if err != nil {
			t.Fatalf("StageSkillPackageFiles: %v", err)
		}
	} else {
		refs = make([]typedcard.StagedSkillFileRef, 0, len(pkg.Files))
		for _, file := range pkg.Files {
			obj, putErr := f.artifacts.Put(ctx, bytes.NewReader(file.Content))
			if putErr != nil {
				t.Fatalf("Put legacy object %s: %v", file.Path, putErr)
			}
			refs = append(refs, typedcard.StagedSkillFileRef{
				Path:      file.Path,
				MediaType: file.MediaType,
				SizeBytes: obj.Size,
				SHA256Hex: hex.EncodeToString(obj.SHA256[:]),
				ObjectKey: obj.Key,
			})
		}
	}

	reqHash := sha256.Sum256([]byte(opID))
	alterEgoTaskID := ""
	if delegated {
		alterEgoTaskID = f.taskID
	}
	createdDec, err := f.app.typedCards.CreateDecision(ctx, f.roomID, f.agentMgmtID, opID, reqHash[:], typedcard.DecisionCommand{
		DecisionID:     decisionID,
		DeciderActorID: f.sponsorActorID,
		AlterEgoTaskID: alterEgoTaskID,
		AgentChange: &typedcard.AgentChangeDecision{
			View: typedcard.AgentChangeView{
				Action:    typedcard.AgentChangeActionSkillInstall,
				AgentName: "Nova",
				Changes:   []typedcard.AgentChange{},
				SkillReview: &typedcard.AgentSkillReviewView{
					Action:             "install",
					SkillName:          pkg.Name,
					Description:        pkg.Description,
					ManifestVersion:    "1.0.0",
					Source:             "https://github.com/acme/skills/demo",
					AllowedTools:       []string{},
					AllowedToolsStatus: "none",
					PackageSHA256:      pkgSHA,
					FileCount:          len(refs),
				},
			},
			Request: typedcard.AgentChangeRequest{
				SkillPublish: &typedcard.AgentSkillPublishRequest{
					AgentManagementID: f.agentMgmtID,
					OperationID:       opID,
					Action:            "install",
					Source:            "https://github.com/acme/skills/demo",
					PackageSHA256:     pkgSHA,
					StagedFiles:       refs,
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateDecision: %v", err)
	}
	if _, err := f.app.typedCards.DecideDecision(ctx, f.sponsorAccountID, createdDec.DecisionID, typedcard.DecisionAnswerCommand{
		ExpectedVersion: 1,
		Decision:        "approve",
	}); err != nil {
		t.Fatalf("DecideDecision(approve): %v", err)
	}
	return decisionID, refs, pkgSHA
}

func TestDecisionRunWorkerPostgresR11LostOwnershipAndUnverifiedFailedBlocked(t *testing.T) {
	ctx := t.Context()

	for _, legacyKey := range []bool{false, true} {
		for _, delegated := range []bool{false, true} {
			keyLabel := "sks1_39char"
			if legacyKey {
				keyLabel = "legacy_base_key"
			}
			modeLabel := "room"
			if delegated {
				modeLabel = "delegated"
			}
			t.Run("R10-P1-1_"+keyLabel+"_"+modeLabel, func(t *testing.T) {
				pool := setupRestartResumeHandlerPool(t)
				f := newR8DelegatedSkillFixture(t, pool, 0)
				decisionID, refs, _ := f.createApprovedSkillDecisionWithKeyMode(t, "op_r11_p11_"+keyLabel+"_"+modeLabel, legacyKey, delegated)
				baseEffects := f.countSubmitEffects(t)

				// Intercept executor right AFTER real upload commits 1 completed + 1 manifest + 2/2 readable
				// and right BEFORE finishDecision runs: unbind Sponsor, simulate unmodified BASE writing an
				// unverified failed row (no fence_status) without notifying, and acquire policy lock!
				lockTx, err := pool.Begin(ctx)
				if err != nil {
					t.Fatal(err)
				}
				defer func() { _ = lockTx.Rollback(ctx) }()

				f.app.typedCards.RegisterDecisionExecutor(typedcard.DecisionKindAgentChange, typedcard.DecisionExecutor{
					Rerun: true,
					Run: func(runCtx context.Context, claim typedcard.ClaimedDecision) (typedcard.DecisionResult, error) {
						res, runErr := f.app.agents.RunAgentChangeDecision(runCtx, claim)
						if runErr != nil || res.Status != "succeeded" {
							t.Fatalf("expected real upload to commit succeeded, got (%+v, %v)", res, runErr)
						}
						if _, execErr := pool.Exec(ctx, `UPDATE actors SET account_id = NULL WHERE id = $1`, f.sponsorActorID); execErr != nil {
							t.Fatal(execErr)
						}
						// Unmodified BASE overwrites decisions with unverified failed (no fence_status) and exits.
						if _, execErr := pool.Exec(ctx, `UPDATE decisions
SET status = 'failed',
    finished_at = clock_timestamp(),
    result = '{"outcome":"the Sponsor no longer has an account."}'::jsonb
WHERE id = $1`, decisionID); execErr != nil {
							t.Fatal(execErr)
						}
						// Hold policy exclusive lock so any cleanup/replay verification hits 55P03.
						if lockErr := store.New(lockTx).AcquireUnifiedSkillPolicyExclusiveLock(ctx); lockErr != nil {
							t.Fatal(lockErr)
						}
						return res, nil
					},
				})

				// Step 1: RunDecision commits upload, loses finishDecision ownership (0 rows affected).
				// Must NOT deliver "not applied" on lost ownership!
				notice, runErr := f.app.typedCards.RunDecision(ctx, decisionID)
				if runErr != nil {
					t.Fatalf("RunDecision after lost ownership err = %v, want nil", runErr)
				}
				if notice.Text != "" {
					t.Fatalf("lost-ownership RunDecision returned notice %+v, want empty", notice)
				}

				// Step 2: Defense in depth -- direct HandOffDecision, direct SendDecisionSystemInput("failed"),
				// and SweepPendingSkillPublishCleanups under policy lock (55P03 -> Deferred=1) MUST ALL emit
				// ZERO "not applied" notices while unverified!
				directNotice, handOffErr := f.app.typedCards.HandOffDecision(ctx, decisionID)
				if handOffErr != nil || directNotice.Text != "" {
					t.Fatalf("direct HandOffDecision on unverified failed = (%+v, %v), want empty", directNotice, handOffErr)
				}
				if delegated {
					forcedBody := fmt.Sprintf("Skill confirmation %s (Install Skill): the sponsor approved it, but it was not applied: unverified", decisionID)
					res, sendErr := f.app.taskDelegation.SendDecisionSystemInput(ctx, decisionID, "failed", f.agentMgmtID, f.taskID, forcedBody)
					if sendErr != nil || !res.Replay || res.Delivery != "stale_skipped" {
						t.Fatalf("direct SendDecisionSystemInput on unverified failed = (%+v, %v), want (stale_skipped, Replay=true, nil)", res, sendErr)
					}
				}

				timeoutApp := newLockTimeoutApp(t, pool, f, "80ms")
				statsLocked, errLocked := timeoutApp.typedCards.SweepPendingSkillPublishCleanups(ctx)
				var pgErr *pgconn.PgError
				if !errors.As(errLocked, &pgErr) || pgErr.Code != "55P03" || statsLocked.Deferred != 1 {
					t.Fatalf("sweep under policy lock = (%+v, %v), want (Deferred=1, 55P03)", statsLocked, errLocked)
				}

				if delegated {
					if inputs := f.listSystemInputs(t); len(inputs) != 0 || f.countSubmitEffects(t) != baseEffects {
						t.Fatalf("delegated notices emitted while unverified/locked: inputs=%v effectsDelta=%d", inputs, f.countSubmitEffects(t)-baseEffects)
					}
				} else {
					if bodies := f.listRoomHandoffBodies(t); len(bodies) != 0 {
						t.Fatalf("Room notices emitted while unverified/locked: bodies=%v", bodies)
					}
				}
				if rem := f.countReadableBlobs(t, refs); rem != 2 {
					t.Fatalf("blobs under lock = %d / 2, want 2 / 2 INTACT", rem)
				}

				// Step 3: Release policy lock -> sweep promotes failed->succeeded and delivers strictly 1 succeeded notice!
				if err := lockTx.Rollback(ctx); err != nil {
					t.Fatal(err)
				}
				stats2, err2 := f.app.typedCards.SweepPendingSkillPublishCleanups(ctx)
				if err2 != nil || stats2 != (typedcard.SkillPublishCleanupSweepStats{Reconciled: 1}) {
					t.Fatalf("sweep after unlock = (%+v, %v), want ({Reconciled:1}, nil)", stats2, err2)
				}

				var dbStatus string
				if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id = $1`, decisionID).Scan(&dbStatus); err != nil {
					t.Fatal(err)
				}
				if dbStatus != "succeeded" {
					t.Fatalf("status after reconciliation = %q, want succeeded", dbStatus)
				}
				if rem := f.countReadableBlobs(t, refs); rem != 2 {
					t.Fatalf("blobs after reconciliation = %d / 2, want 2 / 2 INTACT", rem)
				}
				if delegated {
					inputs := f.listSystemInputs(t)
					if len(inputs) != 1 || !strings.Contains(inputs[0], "installed the Skill") || strings.Contains(inputs[0], "not applied") || f.countSubmitEffects(t) != baseEffects+1 {
						t.Fatalf("delegated notices after unlock = %v (effectsDelta=%d), want strictly 1 succeeded notice",
							inputs, f.countSubmitEffects(t)-baseEffects)
					}
				} else {
					bodies := f.listRoomHandoffBodies(t)
					if len(bodies) != 1 || !strings.Contains(bodies[0], "installed the Skill") || strings.Contains(bodies[0], "not applied") {
						t.Fatalf("Room notices after unlock = %v, want strictly 1 succeeded notice", bodies)
					}
				}

				// Subsequent sweep is strictly 0/0/0/0 with 0 additional notices.
				if st3, err3 := f.app.typedCards.SweepPendingSkillPublishCleanups(ctx); err3 != nil || st3 != (typedcard.SkillPublishCleanupSweepStats{}) {
					t.Fatalf("repeat sweep = (%+v, %v), want (zero, nil)", st3, err3)
				}
				if delegated {
					if len(f.listSystemInputs(t)) != 1 {
						t.Fatalf("delegated inputs after repeat = %d, want 1", len(f.listSystemInputs(t)))
					}
				} else {
					if len(f.listRoomHandoffBodies(t)) != 1 {
						t.Fatalf("Room messages after repeat = %d, want 1", len(f.listRoomHandoffBodies(t)))
					}
				}
			})
		}
	}
}
