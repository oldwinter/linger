package app

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/subscriptionpool"
)

// registerSubscriptionAccounts initializes the multi-subscription account pool
// service, wires live TeamHub -> Daemon push sync, and wires account recovery
// hooks to wake quota-waiting Tasks early.
func (a *App) registerSubscriptionAccounts(cfg config.Config, deps Deps) {
	svc := subscriptionpool.New(a.pool)
	svc.SetLogger(a.logger)
	if deps.SubscriptionPoolSyncPusher != nil {
		svc.SetSyncPusher(deps.SubscriptionPoolSyncPusher)
	} else if cfg.NodeServicesURL != "" && cfg.NodeServicesInternalToken != "" {
		svc.SetSyncPusher(subscriptionpool.NewHTTPPusher(
			cfg.NodeServicesURL,
			cfg.NodeServicesInternalToken,
			nil,
			a.logger,
		))
	}
	if deps.AntigravityVaultCaller != nil {
		svc.SetAntigravityVaultCaller(deps.AntigravityVaultCaller)
	} else if cfg.NodeServicesURL != "" && cfg.NodeServicesInternalToken != "" {
		svc.SetAntigravityVaultCaller(subscriptionpool.NewHTTPAntigravityVaultCaller(
			cfg.NodeServicesURL,
			cfg.NodeServicesInternalToken,
			nil,
			a.logger,
		))
	}
	svc.SetOnAccountReady(func(ctx context.Context, tenantID, runtime string) {
		reason := fmt.Sprintf("Subscription account for %s became ready; resuming waiting task.", runtime)
		if a.reminders != nil {
			if _, err := a.reminders.TriggerQuotaResetResume(ctx, tenantID, "", reason); err != nil {
				a.logger.Warn("trigger early quota-reset resume", "tenant_id", tenantID, "runtime", runtime, "error", err)
			}
		}
		if a.taskExecutions != nil {
			if _, err := a.taskExecutions.ResumeQuotaWaitingTasksForTenant(ctx, tenantID, runtime, reason); err != nil {
				a.logger.Warn("resume orphaned quota-waiting tasks on account ready", "tenant_id", tenantID, "runtime", runtime, "error", err)
			}
		}
	})
	a.subscriptionAccounts = svc
}

// registerInternalSubscriptionSyncRoutes mounts the internal Node Services
// endpoints used for reconnect full-reconciliation and Daemon -> TeamHub
// subscription pool runtime telemetry reporting.
func (a *App) registerInternalSubscriptionSyncRoutes(engine *gin.Engine) {
	agentService := a.requireAgentService()
	engine.GET(
		"/internal/v1/local-computers/:computerId/subscription-accounts",
		agentService,
		a.getInternalLocalComputerSubscriptionAccounts,
	)
	engine.POST(
		"/internal/v1/local-computers/:computerId/subscription-accounts/telemetry",
		agentService,
		a.reportInternalLocalComputerSubscriptionTelemetry,
	)
}

func (a *App) getInternalLocalComputerSubscriptionAccounts(c *gin.Context) {
	if a.subscriptionAccounts == nil {
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Subscription account pool is unavailable")
		return
	}
	snapshot, err := a.subscriptionAccounts.AuthoritativePool(c.Request.Context(), c.Param("computerId"))
	if err != nil {
		a.writeInternalSubscriptionSyncError(c, "get authoritative subscription accounts", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, snapshot)
}

type internalSubscriptionTelemetryRequest struct {
	TenantID     string                                 `json:"tenant_id"`
	OwnerActorID string                                 `json:"owner_actor_id"`
	Revision     uint64                                 `json:"revision"`
	ObservedAt   string                                 `json:"observed_at,omitempty"`
	Profiles     []internalSubscriptionProfileTelemetry `json:"profiles"`
}

type internalSubscriptionProfileTelemetry struct {
	ID              string                             `json:"id"`
	Runtime         string                             `json:"runtime"`
	Status          string                             `json:"status"`
	CooldownUntil   string                             `json:"cooldown_until,omitempty"`
	BucketCooldowns map[string]string                  `json:"bucket_cooldowns,omitempty"`
	LastError       string                             `json:"last_error,omitempty"`
	Usage           internalSubscriptionTelemetryUsage `json:"usage"`
	UpdatedAt       string                             `json:"updated_at,omitempty"`
}

type internalSubscriptionTelemetryUsage struct {
	InputTokens     int64  `json:"input_tokens"`
	OutputTokens    int64  `json:"output_tokens"`
	CacheReadTokens int64  `json:"cache_read_tokens,omitempty"`
	Requests        int64  `json:"requests"`
	WindowResetAt   string `json:"window_reset_at,omitempty"`
	UpdatedAt       string `json:"updated_at,omitempty"`
}

func (a *App) reportInternalLocalComputerSubscriptionTelemetry(c *gin.Context) {
	if a.subscriptionAccounts == nil {
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Subscription account pool is unavailable")
		return
	}
	var req internalSubscriptionTelemetryRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Subscription pool telemetry payload is invalid")
		return
	}
	if strings.TrimSpace(req.TenantID) == "" || strings.TrimSpace(req.OwnerActorID) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "tenant_id and owner_actor_id are required")
		return
	}
	if len(req.Profiles) > subscriptionpool.MaxAccountsPerComputer {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Too many subscription profiles in telemetry report")
		return
	}
	observedAt := parseInternalTimestamp(req.ObservedAt)
	profiles := make([]subscriptionpool.ProfileRuntimeTelemetry, 0, len(req.Profiles))
	for _, item := range req.Profiles {
		profiles = append(profiles, subscriptionpool.ProfileRuntimeTelemetry{
			ID:              item.ID,
			Runtime:         item.Runtime,
			Status:          item.Status,
			CooldownUntil:   parseInternalTimestamp(item.CooldownUntil),
			BucketCooldowns: subscriptionpool.ParseBucketCooldownsStringMap(item.BucketCooldowns),
			LastError:       item.LastError,
			InputTokens:     item.Usage.InputTokens,
			OutputTokens:    item.Usage.OutputTokens,
			CacheReadTokens: item.Usage.CacheReadTokens,
			Requests:        item.Usage.Requests,
			WindowResetAt:   parseInternalTimestamp(item.Usage.WindowResetAt),
			UsageUpdatedAt:  parseInternalTimestamp(item.Usage.UpdatedAt),
			ObservedAt:      parseInternalTimestamp(item.UpdatedAt),
		})
	}
	result, err := a.subscriptionAccounts.ReconcileRuntimeTelemetry(
		c.Request.Context(),
		req.TenantID,
		req.OwnerActorID,
		c.Param("computerId"),
		observedAt,
		profiles,
	)
	if err != nil {
		a.writeInternalSubscriptionSyncError(c, "reconcile subscription pool telemetry", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, gin.H{"updated": result.Updated})
}

func (a *App) writeInternalSubscriptionSyncError(c *gin.Context, action string, err error) {
	switch {
	case errors.Is(err, subscriptionpool.ErrInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
	case errors.Is(err, subscriptionpool.ErrForbidden):
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Subscription telemetry scope does not match Computer owner")
	case errors.Is(err, subscriptionpool.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Local Computer was not found")
	default:
		a.internalError(c, action, err)
	}
}

func parseInternalTimestamp(raw string) *time.Time {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	ts, err := time.Parse(time.RFC3339Nano, trimmed)
	if err != nil {
		return nil
	}
	u := ts.UTC()
	return &u
}
