package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/vaultmirror"
)

type stubVaultMirrorService struct {
	status         vaultmirror.MirrorStatus
	statusErr      error
	applyRes       vaultmirror.ApplyResult
	applyErr       error
	archiveBytes   []byte
	archiveName    string
	snapshotDetail vaultmirror.SnapshotDetail
	restoreRes     vaultmirror.RestoreResult
	restoreErr     error
	deleteErr      error
	syncRes        vaultmirror.SyncResult
}

func (s *stubVaultMirrorService) GetStatus(_ context.Context, _, _ string) (vaultmirror.MirrorStatus, error) {
	return s.status, s.statusErr
}

func (s *stubVaultMirrorService) UpdateSettings(_ context.Context, _, _ string, patch vaultmirror.PolicyPatch) (vaultmirror.MirrorStatus, error) {
	st := s.status
	if patch.AutoSync != nil {
		st.AutoSync = *patch.AutoSync
		st.Policy.AutoSync = *patch.AutoSync
	}
	return st, nil
}

func (s *stubVaultMirrorService) SyncNow(_ context.Context, _, _ string) (vaultmirror.SyncResult, error) {
	return s.syncRes, nil
}

func (s *stubVaultMirrorService) GetTree(_ context.Context, _, _, _ string) (vaultmirror.MirrorStatus, []vaultmirror.TreeEntry, error) {
	return s.status, []vaultmirror.TreeEntry{}, nil
}

func (s *stubVaultMirrorService) GetFileDetail(_ context.Context, _, _, _ string) (vaultmirror.FileDetail, error) {
	return vaultmirror.FileDetail{}, vaultmirror.ErrNotFound
}

func (s *stubVaultMirrorService) ApplyExternalEdits(_ context.Context, _, _ string, _ []string, _ bool) (vaultmirror.ApplyResult, error) {
	return s.applyRes, s.applyErr
}

func (s *stubVaultMirrorService) DiscardLocalEdits(_ context.Context, _, _ string, _ []string) (vaultmirror.DiscardResult, error) {
	return vaultmirror.DiscardResult{RestoredPaths: []string{"profile/RULES.md"}, Status: s.status}, nil
}

func (s *stubVaultMirrorService) ExportArchiveZIP(_ context.Context, _, _ string) ([]byte, string, error) {
	return s.archiveBytes, s.archiveName, nil
}

func (s *stubVaultMirrorService) ListSnapshots(_ context.Context, _, _ string, _ vaultmirror.SnapshotListFilter) (vaultmirror.SnapshotListPage, error) {
	return vaultmirror.SnapshotListPage{Items: []vaultmirror.SnapshotSummary{}}, nil
}

func (s *stubVaultMirrorService) CreateManualSnapshot(_ context.Context, _, _, note, _ string) (vaultmirror.SnapshotDetail, error) {
	d := s.snapshotDetail
	d.Summary.Note = note
	return d, nil
}

func (s *stubVaultMirrorService) GetSnapshotDetail(_ context.Context, _, _, _ string) (vaultmirror.SnapshotDetail, error) {
	return s.snapshotDetail, nil
}

func (s *stubVaultMirrorService) UpdateSnapshot(_ context.Context, _, _, _ string, _ *string, _ *bool) (vaultmirror.SnapshotDetail, error) {
	return s.snapshotDetail, nil
}

func (s *stubVaultMirrorService) DeleteSnapshot(_ context.Context, _, _, _ string) error {
	return s.deleteErr
}

func (s *stubVaultMirrorService) DiffSnapshot(_ context.Context, _, _, snapshotID, compareTo, _ string) (vaultmirror.SnapshotDiffResult, error) {
	return vaultmirror.SnapshotDiffResult{SnapshotID: snapshotID, CompareTo: compareTo, Files: []vaultmirror.FileDiff{}}, nil
}

func (s *stubVaultMirrorService) RestoreSnapshot(_ context.Context, _, _, _ string, _ []string, _ string) (vaultmirror.RestoreResult, error) {
	return s.restoreRes, s.restoreErr
}

func (s *stubVaultMirrorService) GetStyleProfile(_ context.Context, _, _ string) (vaultmirror.StyleProfileRecord, error) {
	return vaultmirror.StyleProfileRecord{
		Exists:     true,
		Markdown:   "# Personal Writing Style Profile\n\n## Opening Habits\n- Lead directly with the ask.\n",
		MirrorPath: vaultmirror.StyleProfileRelativePath,
	}, nil
}

func (s *stubVaultMirrorService) PutStyleProfile(_ context.Context, _, _, markdown string) (vaultmirror.StyleProfileRecord, error) {
	return vaultmirror.StyleProfileRecord{
		Exists:     strings.TrimSpace(markdown) != "",
		Markdown:   strings.TrimSpace(markdown),
		MirrorPath: vaultmirror.StyleProfileRelativePath,
	}, nil
}

func (s *stubVaultMirrorService) CapturePreMutationSnapshot(_ context.Context, _, _ string, _ vaultmirror.SnapshotTrigger, _, _ string) {
}

func (s *stubVaultMirrorService) CapturePreMutationSnapshotByRoutineID(_ context.Context, _, _ string, _ vaultmirror.SnapshotTrigger, _ string) {
}

func (s *stubVaultMirrorService) CapturePreMutationForAgentManagementID(_ context.Context, _ string, _ vaultmirror.SnapshotTrigger, _ string) {
}

func (s *stubVaultMirrorService) ScheduleSync(_ context.Context, _, _ string) {}

func (s *stubVaultMirrorService) ScheduleSyncForAgentManagementID(_ context.Context, _ string) {}

func (s *stubVaultMirrorService) Close() {}

func newVaultMirrorTestContext(method, path, body, tenantID string) (*gin.Context, *httptest.ResponseRecorder) {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	c.Request = req
	c.Set("request_id", "req_vault_test")
	c.Set(principalKey, principal{
		Session: store.GetActiveSessionRow{
			AccountID:     "acc_owner",
			HumanTenantID: "ten_demo",
			HumanActorID:  "act_owner",
		},
	})
	c.Params = gin.Params{{Key: "tenantId", Value: tenantID}}
	return c, rec
}

func TestVaultMirrorHandlers_StatusApplyConflictSecretBlockedAndArchive(t *testing.T) {
	t.Parallel()

	stub := &stubVaultMirrorService{
		status: vaultmirror.MirrorStatus{
			TenantID:            "ten_demo",
			OwnerActorID:        "act_owner",
			IsLocalInstallation: true,
			LocalMirrorPath:     "/tmp/vault-mirror/ten_demo/act_owner",
			AutoSync:            true,
			Policy:              vaultmirror.DefaultPolicy(),
		},
		archiveBytes: []byte("PK\x03\x04fakezip"),
		archiveName:  "linger-vault-mirror-20261213.zip",
	}
	application := &App{vaultMirror: stub}

	// 1. Cross-tenant access must return 404.
	c, rec := newVaultMirrorTestContext(http.MethodGet, "/v0/tenants/ten_other/vault-mirror/status", "", "ten_other")
	application.getVaultMirrorStatus(c)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for foreign tenant, got %d", rec.Code)
	}

	// 2. Owner status returns 200 with Cache-Control: no-store.
	c, rec = newVaultMirrorTestContext(http.MethodGet, "/v0/tenants/ten_demo/vault-mirror/status", "", "ten_demo")
	application.getVaultMirrorStatus(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for owner status, got %d body=%s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("expected Cache-Control: no-store, got %q", rec.Header().Get("Cache-Control"))
	}

	// 3. Apply returning ErrSecretBlocked responds 422 with structured findings.
	stub.applyErr = vaultmirror.ErrSecretBlocked
	stub.applyRes = vaultmirror.ApplyResult{
		AppliedPaths:   []string{},
		Conflicts:      []vaultmirror.ApplyConflict{},
		BlockedSecrets: []vaultmirror.RedactionFinding{{File: "SOUL.md", Line: 5, Column: 1, Rule: "anthropic_api_key", Severity: "critical", MaskedLocation: "SOUL.md:5:1"}},
		Status:         stub.status,
	}
	c, rec = newVaultMirrorTestContext(http.MethodPost, "/v0/tenants/ten_demo/vault-mirror/apply", `{"paths":["agents/writer--1/SOUL.md"]}`, "ten_demo")
	application.applyVaultMirrorEdits(c)
	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 for secret-blocked apply, got %d", rec.Code)
	}

	// 4. Apply returning ErrConflict responds 409 with structured conflicts.
	stub.applyErr = vaultmirror.ErrConflict
	stub.applyRes = vaultmirror.ApplyResult{
		AppliedPaths:   []string{},
		Conflicts:      []vaultmirror.ApplyConflict{{RelativePath: "agents/writer--1/SOUL.md", Reason: "authority_changed_since_last_sync"}},
		BlockedSecrets: []vaultmirror.RedactionFinding{},
		Status:         stub.status,
	}
	c, rec = newVaultMirrorTestContext(http.MethodPost, "/v0/tenants/ten_demo/vault-mirror/apply", `{"paths":["agents/writer--1/SOUL.md"]}`, "ten_demo")
	application.applyVaultMirrorEdits(c)
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 for conflict apply, got %d", rec.Code)
	}

	// 5. Archive download sets zip headers & no-store.
	c, rec = newVaultMirrorTestContext(http.MethodGet, "/v0/tenants/ten_demo/vault-mirror/archive", "", "ten_demo")
	application.downloadVaultMirrorArchive(c)
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "application/zip" {
		t.Fatalf("unexpected archive response: status=%d content-type=%q", rec.Code, rec.Header().Get("Content-Type"))
	}
	if !strings.Contains(rec.Header().Get("Content-Disposition"), "linger-vault-mirror-20261213.zip") {
		t.Fatalf("unexpected Content-Disposition: %q", rec.Header().Get("Content-Disposition"))
	}
}

func TestRecoveryHandlers_CreateRestoreAndDelete(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	stub := &stubVaultMirrorService{
		snapshotDetail: vaultmirror.SnapshotDetail{
			Summary: vaultmirror.SnapshotSummary{
				ID:        "snap_1",
				CreatedAt: now,
				Trigger:   vaultmirror.TriggerManual,
				Scope:     vaultmirror.ScopeWorkspace,
			},
			Entries: []vaultmirror.SnapshotEntry{},
		},
		restoreRes: vaultmirror.RestoreResult{
			SafetySnapshotID:       "snap_safety_1",
			RestoredFromSnapshotID: "snap_1",
			AppliedPaths:           []string{"agents/writer--1/SOUL.md"},
			SkippedItems:           []vaultmirror.RestoreSkippedItem{},
			MirrorSyncedAt:         now,
		},
	}
	application := &App{vaultMirror: stub}

	// Create manual snapshot -> 201
	c, rec := newVaultMirrorTestContext(http.MethodPost, "/v0/tenants/ten_demo/recovery/snapshots", `{"note":"Before prompt tuning"}`, "ten_demo")
	application.createRecoverySnapshot(c)
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201 for manual snapshot, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Restore snapshot -> 200 with safety_snapshot_id
	c, rec = newVaultMirrorTestContext(http.MethodPost, "/v0/tenants/ten_demo/recovery/snapshots/snap_1/restore", `{}`, "ten_demo")
	c.Params = append(c.Params, gin.Param{Key: "snapshotId", Value: "snap_1"})
	application.restoreRecoverySnapshot(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for restore, got %d body=%s", rec.Code, rec.Body.String())
	}
	var decoded vaultmirror.RestoreResult
	if err := json.Unmarshal(rec.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("unmarshal restore result: %v", err)
	}
	if decoded.SafetySnapshotID != "snap_safety_1" {
		t.Fatalf("expected safety_snapshot_id snap_safety_1, got %q", decoded.SafetySnapshotID)
	}

	// Delete snapshot -> 204
	c, rec = newVaultMirrorTestContext(http.MethodDelete, "/v0/tenants/ten_demo/recovery/snapshots/snap_1", "", "ten_demo")
	c.Params = append(c.Params, gin.Param{Key: "snapshotId", Value: "snap_1"})
	application.deleteRecoverySnapshot(c)
	c.Writer.WriteHeaderNow()
	if rec.Code != http.StatusNoContent {
		t.Fatalf("expected 204 for delete, got %d", rec.Code)
	}
}

func TestPersonalStyleProfileHandlers_GetAndPut(t *testing.T) {
	t.Parallel()

	stub := &stubVaultMirrorService{}
	application := &App{vaultMirror: stub}

	c, rec := newVaultMirrorTestContext(http.MethodGet, "/v0/tenants/ten_demo/style-profile", "", "ten_demo")
	application.getPersonalStyleProfile(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for getPersonalStyleProfile, got %d body=%s", rec.Code, rec.Body.String())
	}
	var got vaultmirror.StyleProfileRecord
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("unmarshal style profile: %v", err)
	}
	if !got.Exists || got.MirrorPath != vaultmirror.StyleProfileRelativePath {
		t.Fatalf("unexpected style profile response: %+v", got)
	}

	c, rec = newVaultMirrorTestContext(http.MethodPut, "/v0/tenants/ten_demo/style-profile", `{"markdown":"# Personal Writing Style Profile\n- Keep sentences crisp."}`, "ten_demo")
	application.putPersonalStyleProfile(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for putPersonalStyleProfile, got %d body=%s", rec.Code, rec.Body.String())
	}
}
