package app

import (
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/vaultmirror"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type vaultMirrorService interface {
	GetStatus(ctx context.Context, accountID, tenantID string) (vaultmirror.MirrorStatus, error)
	UpdateSettings(ctx context.Context, accountID, tenantID string, patch vaultmirror.PolicyPatch) (vaultmirror.MirrorStatus, error)
	SyncNow(ctx context.Context, accountID, tenantID string) (vaultmirror.SyncResult, error)
	GetTree(ctx context.Context, accountID, tenantID, agentActorID string) (vaultmirror.MirrorStatus, []vaultmirror.TreeEntry, error)
	GetFileDetail(ctx context.Context, accountID, tenantID, relativePath string) (vaultmirror.FileDetail, error)
	ApplyExternalEdits(ctx context.Context, accountID, tenantID string, paths []string, force bool) (vaultmirror.ApplyResult, error)
	DiscardLocalEdits(ctx context.Context, accountID, tenantID string, paths []string) (vaultmirror.DiscardResult, error)
	ExportArchiveZIP(ctx context.Context, accountID, tenantID string) ([]byte, string, error)
	ListSnapshots(ctx context.Context, accountID, tenantID string, filter vaultmirror.SnapshotListFilter) (vaultmirror.SnapshotListPage, error)
	CreateManualSnapshot(ctx context.Context, accountID, tenantID, note, agentActorID string) (vaultmirror.SnapshotDetail, error)
	GetSnapshotDetail(ctx context.Context, accountID, tenantID, snapshotID string) (vaultmirror.SnapshotDetail, error)
	UpdateSnapshot(ctx context.Context, accountID, tenantID, snapshotID string, note *string, pinned *bool) (vaultmirror.SnapshotDetail, error)
	DeleteSnapshot(ctx context.Context, accountID, tenantID, snapshotID string) error
	DiffSnapshot(ctx context.Context, accountID, tenantID, snapshotID, compareTo, pathFilter string) (vaultmirror.SnapshotDiffResult, error)
	RestoreSnapshot(ctx context.Context, accountID, tenantID, snapshotID string, paths []string, agentActorID string) (vaultmirror.RestoreResult, error)
	GetStyleProfile(ctx context.Context, accountID, tenantID string) (vaultmirror.StyleProfileRecord, error)
	PutStyleProfile(ctx context.Context, accountID, tenantID, markdown string) (vaultmirror.StyleProfileRecord, error)
	CapturePreMutationSnapshot(ctx context.Context, accountID, tenantID string, trigger vaultmirror.SnapshotTrigger, targetAgentActorID, note string)
	CapturePreMutationSnapshotByRoutineID(ctx context.Context, accountID, routineID string, trigger vaultmirror.SnapshotTrigger, note string)
	CapturePreMutationForAgentManagementID(ctx context.Context, agentManagementID string, trigger vaultmirror.SnapshotTrigger, note string)
	ScheduleSync(ctx context.Context, accountID, tenantID string)
	ScheduleSyncForAgentManagementID(ctx context.Context, agentManagementID string)
	Close()
}

func (a *App) registerVaultMirror() {
	mirrorRoot := strings.TrimSpace(a.cfg.VaultMirrorRoot)
	recoveryRoot := strings.TrimSpace(a.cfg.LocalRecoveryRoot)
	if mirrorRoot == "" || recoveryRoot == "" {
		var baseDataDir string
		if strings.TrimSpace(a.cfg.ArtifactStorageRoot) != "" {
			baseDataDir = filepath.Dir(filepath.Clean(a.cfg.ArtifactStorageRoot))
		} else {
			baseDataDir = filepath.Join(os.TempDir(), "linger-vault-data")
		}
		if mirrorRoot == "" {
			mirrorRoot = filepath.Join(baseDataDir, "vault-mirror")
		}
		if recoveryRoot == "" {
			recoveryRoot = filepath.Join(baseDataDir, "local-recovery")
		}
	}
	a.vaultMirror = vaultmirror.New(vaultmirror.Config{
		Pool:                a.pool,
		Artifacts:           a.artifacts,
		AgentRegistry:       a.agents,
		AgentRuntimeState:   a.agentRuntimeState,
		PersonalProfile:     a.personalProfile,
		Proactive:           a.proactive,
		MCPServers:          a.mcpServers,
		LookAround:          a.lookAround,
		Reminders:           a.reminders,
		Logger:              a.logger,
		IsLocalInstallation: strings.TrimSpace(a.cfg.LocalIdentityKey) != "",
		MirrorRoot:          mirrorRoot,
		RecoveryRoot:        recoveryRoot,
	})
}

func (a *App) captureVaultPreMutation(c *gin.Context, trigger vaultmirror.SnapshotTrigger, targetAgentActorID, note string) {
	if a == nil || a.vaultMirror == nil {
		return
	}
	principal := currentPrincipal(c)
	tenantID := c.Param("tenantId")
	if principal.Session.AccountID == "" || tenantID == "" {
		return
	}
	a.vaultMirror.CapturePreMutationSnapshot(c.Request.Context(), principal.Session.AccountID, tenantID, trigger, targetAgentActorID, note)
}

func (a *App) scheduleVaultMirrorSync(c *gin.Context) {
	if a == nil || a.vaultMirror == nil {
		return
	}
	principal := currentPrincipal(c)
	tenantID := c.Param("tenantId")
	if principal.Session.AccountID == "" || tenantID == "" {
		return
	}
	a.vaultMirror.ScheduleSync(c.Request.Context(), principal.Session.AccountID, tenantID)
}

func (a *App) captureVaultPreMutationForTenant(ctx context.Context, accountID, tenantID string, trigger vaultmirror.SnapshotTrigger, targetAgentActorID, note string) {
	if a == nil || a.vaultMirror == nil || accountID == "" || tenantID == "" {
		return
	}
	a.vaultMirror.CapturePreMutationSnapshot(ctx, accountID, tenantID, trigger, targetAgentActorID, note)
}

func (a *App) captureVaultPreMutationByRoutineID(c *gin.Context, routineID string, trigger vaultmirror.SnapshotTrigger, note string) {
	if a == nil || a.vaultMirror == nil || strings.TrimSpace(routineID) == "" {
		return
	}
	principal := currentPrincipal(c)
	if principal.Session.AccountID == "" {
		return
	}
	a.vaultMirror.CapturePreMutationSnapshotByRoutineID(c.Request.Context(), principal.Session.AccountID, routineID, trigger, note)
}

func (a *App) scheduleVaultMirrorSyncForTenant(ctx context.Context, accountID, tenantID string) {
	if a == nil || a.vaultMirror == nil || accountID == "" || tenantID == "" {
		return
	}
	a.vaultMirror.ScheduleSync(ctx, accountID, tenantID)
}

func (a *App) getVaultMirrorStatus(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	if a.vaultMirror == nil {
		a.writeError(c, http.StatusServiceUnavailable, "VAULT_MIRROR_UNAVAILABLE", "Local Vault Mirror is unavailable")
		return
	}
	status, err := a.vaultMirror.GetStatus(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID)
	if a.writeVaultMirrorError(c, "read Vault Mirror status", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, status)
}

func (a *App) updateVaultMirrorSettings(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	if a.vaultMirror == nil {
		a.writeError(c, http.StatusServiceUnavailable, "VAULT_MIRROR_UNAVAILABLE", "Local Vault Mirror is unavailable")
		return
	}
	var req httpapi.VaultMirrorSettingsPatchRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Vault Mirror settings update is invalid")
		return
	}
	status, err := a.vaultMirror.UpdateSettings(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID, vaultmirror.PolicyPatch{
		AutoSync:      req.AutoSync,
		DebounceMS:    req.DebounceMs,
		RetentionDays: req.RetentionDays,
		MaxSnapshots:  req.MaxSnapshots,
		MaxTotalBytes: req.MaxTotalBytes,
	})
	if a.writeVaultMirrorError(c, "update Vault Mirror settings", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, status)
}

func (a *App) syncVaultMirror(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	if a.vaultMirror == nil {
		a.writeError(c, http.StatusServiceUnavailable, "VAULT_MIRROR_UNAVAILABLE", "Local Vault Mirror is unavailable")
		return
	}
	res, err := a.vaultMirror.SyncNow(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID)
	if a.writeVaultMirrorError(c, "sync Vault Mirror", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, res)
}

func (a *App) getVaultMirrorTree(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	if a.vaultMirror == nil {
		a.writeError(c, http.StatusServiceUnavailable, "VAULT_MIRROR_UNAVAILABLE", "Local Vault Mirror is unavailable")
		return
	}
	params := contractParams[httpapi.GetVaultMirrorTreeParams](c)
	agentID := ""
	if params.AgentId != nil {
		agentID = strings.TrimSpace(*params.AgentId)
	}
	status, entries, err := a.vaultMirror.GetTree(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID, agentID)
	if a.writeVaultMirrorError(c, "list Vault Mirror tree", err) {
		return
	}
	if entries == nil {
		entries = []vaultmirror.TreeEntry{}
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, struct {
		Status  vaultmirror.MirrorStatus `json:"status"`
		Entries []vaultmirror.TreeEntry  `json:"entries"`
	}{
		Status:  status,
		Entries: entries,
	})
}

func (a *App) getVaultMirrorFile(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	if a.vaultMirror == nil {
		a.writeError(c, http.StatusServiceUnavailable, "VAULT_MIRROR_UNAVAILABLE", "Local Vault Mirror is unavailable")
		return
	}
	params := contractParams[httpapi.GetVaultMirrorFileParams](c)
	detail, err := a.vaultMirror.GetFileDetail(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID, params.Path)
	if a.writeVaultMirrorError(c, "read Vault Mirror file", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, detail)
}

func (a *App) applyVaultMirrorEdits(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	if a.vaultMirror == nil {
		a.writeError(c, http.StatusServiceUnavailable, "VAULT_MIRROR_UNAVAILABLE", "Local Vault Mirror is unavailable")
		return
	}
	var req httpapi.VaultMirrorApplyRequest
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		if err := decodeJSON(c, &req); err != nil && !errors.Is(err, io.EOF) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Vault Mirror apply request is invalid")
			return
		}
	}
	var paths []string
	if req.Paths != nil {
		paths = *req.Paths
	}
	force := req.Force != nil && *req.Force
	res, err := a.vaultMirror.ApplyExternalEdits(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID, paths, force)
	c.Header("Cache-Control", "no-store")
	if errors.Is(err, vaultmirror.ErrSecretBlocked) {
		c.JSON(http.StatusUnprocessableEntity, res)
		return
	}
	if errors.Is(err, vaultmirror.ErrConflict) && len(res.Conflicts) > 0 {
		c.JSON(http.StatusConflict, res)
		return
	}
	if a.writeVaultMirrorError(c, "apply Vault Mirror edits", err) {
		return
	}
	c.JSON(http.StatusOK, res)
}

func (a *App) discardVaultMirrorEdits(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	if a.vaultMirror == nil {
		a.writeError(c, http.StatusServiceUnavailable, "VAULT_MIRROR_UNAVAILABLE", "Local Vault Mirror is unavailable")
		return
	}
	var req httpapi.VaultMirrorDiscardRequest
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		if err := decodeJSON(c, &req); err != nil && !errors.Is(err, io.EOF) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Vault Mirror discard request is invalid")
			return
		}
	}
	var paths []string
	if req.Paths != nil {
		paths = *req.Paths
	}
	res, err := a.vaultMirror.DiscardLocalEdits(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID, paths)
	if a.writeVaultMirrorError(c, "discard Vault Mirror edits", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, res)
}

func (a *App) downloadVaultMirrorArchive(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	if a.vaultMirror == nil {
		a.writeError(c, http.StatusServiceUnavailable, "VAULT_MIRROR_UNAVAILABLE", "Local Vault Mirror is unavailable")
		return
	}
	archive, filename, err := a.vaultMirror.ExportArchiveZIP(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID)
	if a.writeVaultMirrorError(c, "download Vault Mirror archive", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.Header("Content-Disposition", `attachment; filename="`+filename+`"`)
	c.Header("X-Content-Type-Options", "nosniff")
	c.Data(http.StatusOK, "application/zip", archive)
}

func (a *App) listRecoverySnapshots(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	if a.vaultMirror == nil {
		a.writeError(c, http.StatusServiceUnavailable, "RECOVERY_UNAVAILABLE", "Local Recovery is unavailable")
		return
	}
	params := contractParams[httpapi.ListRecoverySnapshotsParams](c)
	filter := vaultmirror.SnapshotListFilter{}
	if params.AgentId != nil {
		filter.AgentActorID = strings.TrimSpace(*params.AgentId)
	}
	if params.Trigger != nil {
		filter.Trigger = strings.TrimSpace(string(*params.Trigger))
	}
	if params.Cursor != nil {
		filter.Cursor = strings.TrimSpace(*params.Cursor)
	}
	if params.Limit != nil {
		filter.Limit = *params.Limit
	}
	page, err := a.vaultMirror.ListSnapshots(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID, filter)
	if a.writeVaultMirrorError(c, "list Recovery snapshots", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, page)
}

func (a *App) createRecoverySnapshot(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	if a.vaultMirror == nil {
		a.writeError(c, http.StatusServiceUnavailable, "RECOVERY_UNAVAILABLE", "Local Recovery is unavailable")
		return
	}
	var req httpapi.RecoverySnapshotCreateRequest
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		if err := decodeJSON(c, &req); err != nil && !errors.Is(err, io.EOF) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Recovery snapshot request is invalid")
			return
		}
	}
	note := ""
	if req.Note != nil {
		note = *req.Note
	}
	agentID := ""
	if req.AgentId != nil {
		agentID = strings.TrimSpace(*req.AgentId)
	}
	detail, err := a.vaultMirror.CreateManualSnapshot(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID, note, agentID)
	if a.writeVaultMirrorError(c, "create Recovery snapshot", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, detail)
}

func (a *App) getRecoverySnapshot(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	if a.vaultMirror == nil {
		a.writeError(c, http.StatusServiceUnavailable, "RECOVERY_UNAVAILABLE", "Local Recovery is unavailable")
		return
	}
	detail, err := a.vaultMirror.GetSnapshotDetail(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID, c.Param("snapshotId"))
	if a.writeVaultMirrorError(c, "read Recovery snapshot", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, detail)
}

func (a *App) updateRecoverySnapshot(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	if a.vaultMirror == nil {
		a.writeError(c, http.StatusServiceUnavailable, "RECOVERY_UNAVAILABLE", "Local Recovery is unavailable")
		return
	}
	var req httpapi.RecoverySnapshotUpdateRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Recovery snapshot update request is invalid")
		return
	}
	detail, err := a.vaultMirror.UpdateSnapshot(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID, c.Param("snapshotId"), req.Note, req.Pinned)
	if a.writeVaultMirrorError(c, "update Recovery snapshot", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, detail)
}

func (a *App) deleteRecoverySnapshot(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	if a.vaultMirror == nil {
		a.writeError(c, http.StatusServiceUnavailable, "RECOVERY_UNAVAILABLE", "Local Recovery is unavailable")
		return
	}
	if err := a.vaultMirror.DeleteSnapshot(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID, c.Param("snapshotId")); a.writeVaultMirrorError(c, "delete Recovery snapshot", err) {
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) diffRecoverySnapshot(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	if a.vaultMirror == nil {
		a.writeError(c, http.StatusServiceUnavailable, "RECOVERY_UNAVAILABLE", "Local Recovery is unavailable")
		return
	}
	params := contractParams[httpapi.DiffRecoverySnapshotParams](c)
	compareTo := "current"
	if params.CompareTo != nil && strings.TrimSpace(*params.CompareTo) != "" {
		compareTo = strings.TrimSpace(*params.CompareTo)
	}
	pathFilter := ""
	if params.Path != nil {
		pathFilter = strings.TrimSpace(*params.Path)
	}
	diff, err := a.vaultMirror.DiffSnapshot(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID, c.Param("snapshotId"), compareTo, pathFilter)
	if a.writeVaultMirrorError(c, "diff Recovery snapshot", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, diff)
}

func (a *App) restoreRecoverySnapshot(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	if a.vaultMirror == nil {
		a.writeError(c, http.StatusServiceUnavailable, "RECOVERY_UNAVAILABLE", "Local Recovery is unavailable")
		return
	}
	var req httpapi.RecoverySnapshotRestoreRequest
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		if err := decodeJSON(c, &req); err != nil && !errors.Is(err, io.EOF) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Recovery restore request is invalid")
			return
		}
	}
	var paths []string
	if req.Paths != nil {
		paths = *req.Paths
	}
	agentID := ""
	if req.AgentId != nil {
		agentID = strings.TrimSpace(*req.AgentId)
	}
	res, err := a.vaultMirror.RestoreSnapshot(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID, c.Param("snapshotId"), paths, agentID)
	if a.writeVaultMirrorError(c, "restore Recovery snapshot", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, res)
}

func (a *App) getPersonalStyleProfile(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	if a.vaultMirror == nil {
		a.writeError(c, http.StatusServiceUnavailable, "VAULT_MIRROR_UNAVAILABLE", "Local Vault Mirror is unavailable")
		return
	}
	record, err := a.vaultMirror.GetStyleProfile(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID)
	if a.writeVaultMirrorError(c, "read personal style profile", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, record)
}

func (a *App) putPersonalStyleProfile(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return
	}
	if a.vaultMirror == nil {
		a.writeError(c, http.StatusServiceUnavailable, "VAULT_MIRROR_UNAVAILABLE", "Local Vault Mirror is unavailable")
		return
	}
	var req httpapi.PersonalStyleProfilePutRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "style-profile.md update request is invalid")
		return
	}
	record, err := a.vaultMirror.PutStyleProfile(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID, req.Markdown)
	if a.writeVaultMirrorError(c, "update personal style profile", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, record)
}

func (a *App) writeVaultMirrorError(c *gin.Context, operation string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, vaultmirror.ErrInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
	case errors.Is(err, vaultmirror.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Vault Mirror or Recovery resource was not found")
	case errors.Is(err, vaultmirror.ErrForbidden):
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Only the workspace owner can perform this operation")
	case errors.Is(err, vaultmirror.ErrReadOnly):
		a.writeError(c, http.StatusForbidden, "MIRROR_FILE_READ_ONLY", err.Error())
	case errors.Is(err, vaultmirror.ErrConflict):
		a.writeError(c, http.StatusConflict, "VAULT_MIRROR_CONFLICT", err.Error())
	case errors.Is(err, vaultmirror.ErrSecretBlocked):
		a.writeError(c, http.StatusUnprocessableEntity, "VAULT_MIRROR_SECRET_BLOCKED", err.Error())
	case errors.Is(err, vaultmirror.ErrUnavailable):
		a.writeError(c, http.StatusServiceUnavailable, "VAULT_MIRROR_UNAVAILABLE", "Local Vault Mirror or Recovery is unavailable")
	default:
		a.internalError(c, operation, err)
	}
	return true
}
