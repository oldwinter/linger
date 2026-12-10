package app

import (
	"errors"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/antigravityaccounts"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) registerAntigravityAccounts(cfg config.Config, deps Deps) {
	if deps.AntigravityAccountsCaller != nil {
		a.antigravityAccountsCaller = deps.AntigravityAccountsCaller
		return
	}
	if cfg.NodeServicesURL != "" && cfg.NodeServicesInternalToken != "" {
		a.antigravityAccountsCaller = antigravityaccounts.NewHTTPCaller(
			cfg.NodeServicesURL,
			cfg.NodeServicesInternalToken,
			nil,
			a.logger,
		)
	}
}

func (a *App) listLocalComputerAntigravityAccounts(c *gin.Context) {
	computer, ok := a.ownedAntigravityComputer(c)
	if !ok {
		return
	}
	snapshot, err := a.antigravityAccountsCaller(c.Request.Context(), antigravityaccounts.Request{
		TenantID:     computer.Owner.TenantID,
		OwnerActorID: computer.Owner.OwnerActorID,
		ComputerID:   computer.ComputerID,
	})
	if a.writePublicAntigravityAccountsError(c, "list antigravity accounts", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, publicAntigravityAccountsView(computer.ComputerID, snapshot))
}

func (a *App) ownedAntigravityComputer(c *gin.Context) (agentruntimestate.LocalComputer, bool) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	viewerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return agentruntimestate.LocalComputer{}, false
	}
	if (a.agentRuntimeState == nil && a.localComputerGetter == nil) || a.antigravityAccountsCaller == nil {
		a.writeError(c, http.StatusServiceUnavailable, "ANTIGRAVITY_VAULT_UNAVAILABLE", "Antigravity account status inspection is unavailable")
		return agentruntimestate.LocalComputer{}, false
	}
	var (
		computer agentruntimestate.LocalComputer
		err      error
	)
	if a.localComputerGetter != nil {
		computer, err = a.localComputerGetter(c.Request.Context(), computerID)
	} else {
		computer, err = a.agentRuntimeState.GetLocalComputer(c.Request.Context(), computerID)
	}
	switch {
	case errors.Is(err, agentruntimestate.ErrNotFound), errors.Is(err, agentruntimestate.ErrInvalid),
		err == nil && (computer.Owner.TenantID != tenantID || computer.Status == "removed"):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		return agentruntimestate.LocalComputer{}, false
	case err != nil:
		a.internalError(c, "read Local Computer for antigravity accounts", err)
		return agentruntimestate.LocalComputer{}, false
	}
	if computer.Owner.OwnerActorID != viewerID {
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Only the Computer's owner can view its Antigravity accounts")
		return agentruntimestate.LocalComputer{}, false
	}
	return computer, true
}

func (a *App) writePublicAntigravityAccountsError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	var upstreamErr *antigravityaccounts.Error
	switch {
	case errors.Is(err, antigravityaccounts.ErrInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
	case errors.Is(err, antigravityaccounts.ErrUnavailable):
		a.writeError(c, http.StatusServiceUnavailable, "ANTIGRAVITY_VAULT_UNAVAILABLE", "Antigravity account status inspection is unavailable")
	case errors.As(err, &upstreamErr):
		status := mapAntigravityAccountsErrorStatus(upstreamErr.StatusCode, upstreamErr.Code)
		code := strings.ToUpper(strings.TrimSpace(upstreamErr.Code))
		if code == "" {
			code = "ANTIGRAVITY_VAULT_FAILED"
		}
		message := strings.TrimSpace(upstreamErr.Message)
		if message == "" {
			message = "Antigravity account status inspection failed"
		}
		a.writeError(c, status, code, message)
	default:
		a.internalError(c, action, err)
	}
	return true
}

func mapAntigravityAccountsErrorStatus(upstream int, code string) int {
	switch strings.ToUpper(strings.TrimSpace(code)) {
	case "ANTIGRAVITY_VAULT_INVALID", "INVALID_REQUEST":
		return http.StatusBadRequest
	case "ANTIGRAVITY_VAULT_FORBIDDEN", "FORBIDDEN":
		return http.StatusForbidden
	case "LOCAL_COMPUTER_NOT_FOUND":
		return http.StatusNotFound
	case "ANTIGRAVITY_VAULT_UNSUPPORTED":
		return http.StatusConflict
	case "LOCAL_COMPUTER_OFFLINE",
		"ANTIGRAVITY_VAULT_UNAVAILABLE",
		"ANTIGRAVITY_VAULT_EXPIRED",
		"ANTIGRAVITY_VAULT_TIMEOUT":
		return http.StatusServiceUnavailable
	case "ANTIGRAVITY_VAULT_FAILED":
		return http.StatusBadGateway
	}
	switch upstream {
	case http.StatusBadRequest, http.StatusForbidden, http.StatusNotFound, http.StatusConflict, http.StatusBadGateway, http.StatusServiceUnavailable:
		return upstream
	default:
		return http.StatusBadGateway
	}
}

func publicAntigravityAccountsView(computerID string, snap antigravityaccounts.Snapshot) httpapi.AntigravityNativeVaultView {
	source := httpapi.AntigravityAccountSource(strings.TrimSpace(snap.Source))
	if !source.Valid() {
		source = httpapi.AntigravityAccountSourceNativeSingle
	}
	topStorageMode := httpapi.AntigravityStorageMode(strings.TrimSpace(snap.StorageMode))
	if !topStorageMode.Valid() {
		if source == httpapi.AntigravityAccountSourceOrca {
			topStorageMode = httpapi.AntigravityStorageModeOrca
		} else {
			topStorageMode = httpapi.AntigravityStorageModeFileStore
		}
	}
	curStorageMode := httpapi.AntigravityStorageMode(strings.TrimSpace(snap.CurrentAccount.StorageMode))
	if !curStorageMode.Valid() {
		curStorageMode = topStorageMode
	}

	accounts := make([]httpapi.AntigravityNativeAccount, 0, len(snap.Accounts))
	for _, acct := range snap.Accounts {
		var quotaBuckets *[]httpapi.AntigravityQuotaBucket
		if len(acct.QuotaBuckets) > 0 {
			mapped := make([]httpapi.AntigravityQuotaBucket, 0, len(acct.QuotaBuckets))
			for _, b := range acct.QuotaBuckets {
				bucket := httpapi.AntigravityQuotaBucketName(strings.TrimSpace(b.Bucket))
				if !bucket.Valid() {
					bucket = httpapi.AntigravityQuotaBucketNameAll
				}
				window := httpapi.AntigravityQuotaWindow(strings.TrimSpace(b.Window))
				if !window.Valid() {
					window = httpapi.AntigravityQuotaWindowOther
				}
				used := b.UsedPercent
				if used < 0 {
					used = 0
				}
				if used > 100 {
					used = 100
				}
				mapped = append(mapped, httpapi.AntigravityQuotaBucket{
					Id:          b.ID,
					Bucket:      bucket,
					Window:      window,
					UsedPercent: used,
					ResetsAt:    b.ResetsAt,
				})
			}
			quotaBuckets = &mapped
		}
		accounts = append(accounts, httpapi.AntigravityNativeAccount{
			Id:           acct.ID,
			Email:        optionalNonEmptyString(strings.TrimSpace(acct.Email)),
			DisplayName:  acct.DisplayName,
			Subject:      optionalNonEmptyString(strings.TrimSpace(acct.Subject)),
			AuthMethod:   optionalNonEmptyString(strings.TrimSpace(acct.AuthMethod)),
			IsActive:     acct.IsActive,
			IsSelected:   acct.IsSelected,
			QuotaBuckets: quotaBuckets,
			CreatedAt:    acct.CreatedAt,
			UpdatedAt:    acct.UpdatedAt,
		})
	}

	return httpapi.AntigravityNativeVaultView{
		ComputerId:    computerID,
		ViewerIsOwner: true,
		Source:        source,
		OrcaInstalled: snap.OrcaInstalled,
		StorageMode:   topStorageMode,
		CurrentAccount: httpapi.AntigravityNativeCurrentAccount{
			Present:     snap.CurrentAccount.Present,
			AccountId:   optionalNonEmptyString(strings.TrimSpace(snap.CurrentAccount.AccountID)),
			Email:       optionalNonEmptyString(strings.TrimSpace(snap.CurrentAccount.Email)),
			DisplayName: optionalNonEmptyString(strings.TrimSpace(snap.CurrentAccount.DisplayName)),
			Subject:     optionalNonEmptyString(strings.TrimSpace(snap.CurrentAccount.Subject)),
			AuthMethod:  optionalNonEmptyString(strings.TrimSpace(snap.CurrentAccount.AuthMethod)),
			StorageMode: curStorageMode,
		},
		Accounts: accounts,
	}
}

func derefString(v *string) string {
	if v == nil {
		return ""
	}
	return *v
}
