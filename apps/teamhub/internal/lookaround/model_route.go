package lookaround

import (
	"context"
	"log/slog"
	"net/http"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type systemModelRouteOverrideLister interface {
	ListActiveSystemModelRouteOverrides(
		ctx context.Context,
		arg store.ListActiveSystemModelRouteOverridesParams,
	) ([]store.ListActiveSystemModelRouteOverridesRow, error)
}

// resolveLookAroundModelOverride consults system_model_routes["look_around"]
// for the Agent's owner and returns a safe per-sweep model override when the
// configured custom route targets the Agent's placed Local Computer and
// hard-enforced runtime. Any missing, follow_another_me, unsupported, or
// cross-computer/cross-runtime override falls back gracefully to the Agent's
// default model without disrupting its resident placement.
func resolveLookAroundModelOverride(
	ctx context.Context,
	lister systemModelRouteOverrideLister,
	tenantID, ownerActorID, placedComputerID, placedRuntimeType, defaultModel string,
	logger *slog.Logger,
) (string, bool) {
	if lister == nil || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(ownerActorID) == "" {
		return "", false
	}
	rows, err := lister.ListActiveSystemModelRouteOverrides(ctx, store.ListActiveSystemModelRouteOverridesParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		if logger != nil {
			logger.Warn("look_around.model_route_lookup_failed",
				"tenant_id", tenantID,
				"owner_actor_id", ownerActorID,
				"error", err,
			)
		}
		return "", false
	}
	for _, row := range rows {
		if row.WorkloadKind != string(httpapi.LookAround) {
			continue
		}
		if err := ValidateLookAroundRuntime(row.LocalRuntimeType); err != nil {
			if logger != nil {
				logger.Warn("look_around.model_route_fallback",
					"tenant_id", tenantID,
					"owner_actor_id", ownerActorID,
					"reason", "runtime_unsupported",
					"routed_runtime", row.LocalRuntimeType,
				)
			}
			return "", false
		}
		if strings.TrimSpace(row.ComputerID) != strings.TrimSpace(placedComputerID) {
			if logger != nil {
				logger.Warn("look_around.model_route_fallback",
					"tenant_id", tenantID,
					"owner_actor_id", ownerActorID,
					"reason", "computer_mismatch",
					"placed_computer_id", placedComputerID,
					"routed_computer_id", row.ComputerID,
				)
			}
			return "", false
		}
		if !strings.EqualFold(strings.TrimSpace(row.LocalRuntimeType), strings.TrimSpace(placedRuntimeType)) {
			if logger != nil {
				logger.Warn("look_around.model_route_fallback",
					"tenant_id", tenantID,
					"owner_actor_id", ownerActorID,
					"reason", "runtime_mismatch",
					"placed_runtime", placedRuntimeType,
					"routed_runtime", row.LocalRuntimeType,
				)
			}
			return "", false
		}
		modelOverride := strings.TrimSpace(row.RuntimeModel)
		if modelOverride == "" || modelOverride == strings.TrimSpace(defaultModel) {
			return "", false
		}
		return modelOverride, true
	}
	return "", false
}

func isQuotaLimitedResponse(statusCode int, errorCode string) bool {
	if statusCode == http.StatusTooManyRequests {
		return true
	}
	switch strings.ToUpper(strings.TrimSpace(errorCode)) {
	case "QUOTA_EXCEEDED", "RATE_LIMITED", "USAGE_LIMITED", "MODEL_RATE_LIMITED":
		return true
	default:
		return false
	}
}
