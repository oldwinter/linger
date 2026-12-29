package agentregistry

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func (f *pgSkillPublishFixture) createApprovedSkillDecisionWithKeyMode(t *testing.T, opID string, legacyKey bool) (string, []typedcard.StagedSkillFileRef, typedcard.AgentSkillPublishRequest) {
	t.Helper()
	if !legacyKey {
		return f.createApprovedSkillDecision(t, opID)
	}
	ctx := t.Context()
	skillMD := []byte("---\nname: demo-skill\ndescription: Test skill\n---\n# Demo\n")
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

	refs := make([]typedcard.StagedSkillFileRef, 0, len(pkg.Files))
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
	publishReq := typedcard.AgentSkillPublishRequest{
		AgentManagementID: f.agentMgmtID,
		OperationID:       opID,
		Action:            "install",
		Source:            "https://github.com/acme/skills/demo",
		PackageSHA256:     pkgSHA,
		StagedFiles:       refs,
	}
	reqHash := sha256.Sum256([]byte(opID))
	created, err := f.cards.CreateDecision(ctx, f.roomID, f.agentMgmtID, opID, reqHash[:], typedcard.DecisionCommand{
		DecisionID:     decisionID,
		DeciderActorID: f.sponsorActorID,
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
			Request: typedcard.AgentChangeRequest{SkillPublish: &publishReq},
		},
	})
	if err != nil {
		t.Fatalf("CreateDecision: %v", err)
	}
	if _, err := f.cards.DecideDecision(ctx, f.accountID, created.DecisionID, typedcard.DecisionAnswerCommand{
		ExpectedVersion: 1,
		Decision:        "approve",
	}); err != nil {
		t.Fatalf("DecideDecision(approve): %v", err)
	}
	return decisionID, refs, publishReq
}

func TestSkillPublishDecisionPostgresR11PendingOccupiesBaseOriginalHandoffID(t *testing.T) {
	ctx := t.Context()

	listRoomMessages := func(t *testing.T, pool *pgxpool.Pool, roomID string) ([]string, []string) {
		t.Helper()
		rows, err := pool.Query(ctx, `SELECT id, body
FROM messages
WHERE room_id = $1
  AND card_context_message_id IS NOT NULL
ORDER BY created_at ASC, id ASC`, roomID)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		var ids, bodies []string
		for rows.Next() {
			var id, body string
			if err := rows.Scan(&id, &body); err != nil {
				t.Fatal(err)
			}
			ids = append(ids, id)
			bodies = append(bodies, body)
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		return ids, bodies
	}

	for _, legacyKey := range []bool{false, true} {
		for _, baseHandOffBeforeSweep := range []bool{true, false} {
			keyLabel := "sks1_39char"
			if legacyKey {
				keyLabel = "legacy_base_key"
			}
			orderLabel := "base_handoff_before_sweep"
			if !baseHandOffBeforeSweep {
				orderLabel = "base_handoff_after_sweep"
			}
			t.Run("R10-P1-2_"+keyLabel+"_"+orderLabel, func(t *testing.T) {
				pool := setupIsolatedSkillPublishPool(t)
				artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
				if err != nil {
					t.Fatal(err)
				}
				f := newPGSkillPublishFixture(t, pool, artifacts, "r11_p12")
				for i := range defaultMaxSkillCleanupFenceAccounts {
					if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'hash')`,
						fmt.Sprintf("acc_r11p12_%03d", i), fmt.Sprintf("r11p12-%03d@example.test", i)); err != nil {
						t.Fatal(err)
					}
				}

				decID, refs, publishReq := f.createApprovedSkillDecisionWithKeyMode(t, "op_r11_p12_"+keyLabel+"_"+orderLabel, legacyKey)
				// Unmodified BASE reads staged files and pauses.
				pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decID, publishReq)
				if err != nil {
					t.Fatal(err)
				}

				// Unbind Sponsor -> R11 commits failed (fence_status=pending) and occupies BASE originalID!
				if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = NULL WHERE id = $1`, f.sponsorActorID); err != nil {
					t.Fatal(err)
				}
				if _, err := f.cards.RunDecision(ctx, decID); !errors.Is(err, typedcard.ErrDecisionCleanupDeferred) {
					t.Fatalf("initial RunDecision err = %v, want ErrDecisionCleanupDeferred", err)
				}
				ids1, bodies1 := listRoomMessages(t, pool, f.roomID)
				if len(ids1) != 1 || ids1[0] != baseDecisionHandoffMessageID(decID) || !strings.Contains(bodies1[0], "final confirmation is pending") {
					t.Fatalf("after pending failure Room messages = (ids=%v bodies=%v), want 1 pending at BASE originalID %q",
						ids1, bodies1, baseDecisionHandoffMessageID(decID))
				}

				// Restore Sponsor -> paused unmodified BASE finishes upload (1 completed + 1 manifest).
				if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = $2 WHERE id = $1`, f.sponsorActorID, f.accountID); err != nil {
					t.Fatal(err)
				}
				if err := runUnmodifiedBaseUploadTx(ctx, f.agents, f.accountID, f.tenantID, f.agentActorID, decID, pkg, storedFiles, nil); err != nil {
					t.Fatalf("BASE upload commit: %v", err)
				}

				fresh := typedcard.New(pool)
				fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)

				if baseHandOffBeforeSweep {
					// BASE runs its Room handoff BEFORE sweep reconciles -> MUST be blocked by occupied originalID!
					published, err := simulateUnmodifiedBaseRoomHandOff(ctx, pool, decID, "BASE wrong not applied")
					if err != nil || published {
						t.Fatalf("BASE handoff before sweep = (published=%v, err=%v), want (false, nil)", published, err)
					}
					if stats, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil || stats != (typedcard.SkillPublishCleanupSweepStats{Reconciled: 1}) {
						t.Fatalf("sweep reconcile = (%+v, %v), want ({Reconciled:1}, nil)", stats, err)
					}
				} else {
					// Sweep reconciles FIRST -> then paused BASE resumes Room handoff -> MUST be blocked by occupied originalID!
					if stats, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil || stats != (typedcard.SkillPublishCleanupSweepStats{Reconciled: 1}) {
						t.Fatalf("sweep reconcile = (%+v, %v), want ({Reconciled:1}, nil)", stats, err)
					}
					published, err := simulateUnmodifiedBaseRoomHandOff(ctx, pool, decID, "BASE duplicate succeeded")
					if err != nil || published {
						t.Fatalf("BASE handoff after sweep = (published=%v, err=%v), want (false, nil)", published, err)
					}
				}

				// Clear room_notified_status and retry -> strictly 2 Room messages (pending -> succeeded), 0 duplicates!
				if _, err := pool.Exec(ctx, `UPDATE decisions
SET result = result - 'room_notified_status' - 'room_notified_at' - 'reconciled_notice_delivered_at'
WHERE id = $1`, decID); err != nil {
					t.Fatal(err)
				}
				if _, err := f.cards.HandOffDecision(ctx, decID); err != nil {
					t.Fatalf("retry HandOffDecision: %v", err)
				}
				if _, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil {
					t.Fatalf("retry sweep: %v", err)
				}

				idsFinal, bodiesFinal := listRoomMessages(t, pool, f.roomID)
				if len(idsFinal) != 2 ||
					idsFinal[0] != baseDecisionHandoffMessageID(decID) ||
					!strings.Contains(bodiesFinal[0], "final confirmation is pending") ||
					!strings.Contains(bodiesFinal[1], "installed the Skill") ||
					strings.Contains(bodiesFinal[1], "not applied") {
					t.Fatalf("final Room messages = (ids=%v bodies=%v), want strictly [pending at originalID, reconciled succeeded]", idsFinal, bodiesFinal)
				}
				if rem := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); rem != 2 {
					t.Fatalf("live blobs = %d / 2, want 2 / 2 INTACT", rem)
				}
			})
		}
	}

	t.Run("R10-P1-2_129_to_128_pending_at_originalID_then_confirmed_failed_idempotent_across_cleared_retry", func(t *testing.T) {
		pool := setupIsolatedSkillPublishPool(t)
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "r11_p12_cf")
		for i := range defaultMaxSkillCleanupFenceAccounts {
			if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'hash')`,
				fmt.Sprintf("acc_r11cf_%03d", i), fmt.Sprintf("r11cf-%03d@example.test", i)); err != nil {
				t.Fatal(err)
			}
		}
		decID, refs, _ := f.createApprovedSkillDecision(t, "op_r11_p12_cf")
		if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = NULL WHERE id = $1`, f.sponsorActorID); err != nil {
			t.Fatal(err)
		}

		// Step 1: 129 accounts -> pending occupies BASE originalID.
		if _, err := f.cards.RunDecision(ctx, decID); !errors.Is(err, typedcard.ErrDecisionCleanupDeferred) {
			t.Fatalf("initial RunDecision err = %v, want ErrDecisionCleanupDeferred", err)
		}

		// Step 2: 129 -> 128 accounts with no late publish -> sweep cleans 0/2 and delivers confirmed_failed.
		if _, err := pool.Exec(ctx, `DELETE FROM accounts WHERE id = 'acc_r11cf_000'`); err != nil {
			t.Fatal(err)
		}
		fresh := typedcard.New(pool)
		fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		if stats, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil || stats != (typedcard.SkillPublishCleanupSweepStats{Cleaned: 1}) {
			t.Fatalf("129->128 sweep = (%+v, %v), want ({Cleaned:1}, nil)", stats, err)
		}

		// Step 3: Clear room_notified_status and retry -> confirmed_failed deterministic ID deduplicates cleanly!
		if _, err := pool.Exec(ctx, `UPDATE decisions SET result = result - 'room_notified_status' - 'room_notified_at' WHERE id = $1`, decID); err != nil {
			t.Fatal(err)
		}
		if _, err := f.cards.HandOffDecision(ctx, decID); err != nil {
			t.Fatalf("retry HandOffDecision: %v", err)
		}
		if _, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil {
			t.Fatalf("retry sweep: %v", err)
		}

		ids, bodies := listRoomMessages(t, pool, f.roomID)
		if len(ids) != 2 ||
			ids[0] != baseDecisionHandoffMessageID(decID) ||
			ids[1] == baseDecisionHandoffMessageID(decID) ||
			!strings.Contains(bodies[0], "final confirmation is pending") ||
			!strings.Contains(bodies[1], "but it was not applied:") {
			t.Fatalf("final Room messages = (ids=%v bodies=%v), want [pending at originalID, confirmed not-applied at confirmed_failed ID]", ids, bodies)
		}
		if rem := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); rem != 0 {
			t.Fatalf("blobs after cleanup = %d / 2, want 0 / 2", rem)
		}
	})
}
