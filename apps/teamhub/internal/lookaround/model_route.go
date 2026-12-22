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

// lookAroundRouteOverride captures a validated per-sweep override resolved from
// system_model_routes["look_around"]. RuntimeOverride is non-empty when the
// custom route targets a different hard-enforced read-only runtime on the same
// Local Computer (for example placed_runtime=antigravity, routed_runtime=pi).
type lookAroundRouteOverride struct {
	RuntimeOverride         string
	ModelOverride           string
	ReasoningEffortOverride string
}

// resolveLookAroundRouteOverride consults system_model_routes["look_around"]
// for the Agent's owner and returns a safe per-sweep runtime/model/effort
// override when the configured custom route targets the Agent's placed Local
// Computer and passes ValidateLookAroundRuntime (hard read_only_sweep
// enforcement). Cross-runtime routes on the same Computer (e.g. antigravity ->
// pi) are honored without disrupting the Agent's resident placement; missing,
// follow_another_me, unsupported-runtime, or cross-computer routes fall back
// gracefully to the Agent's default placement.
func resolveLookAroundRouteOverride(
	ctx context.Context,
	lister systemModelRouteOverrideLister,
	tenantID, ownerActorID, placedComputerID, placedRuntimeType, defaultModel string,
	logger *slog.Logger,
) (lookAroundRouteOverride, bool) {
	if lister == nil || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(ownerActorID) == "" {
		return lookAroundRouteOverride{}, false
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
		return lookAroundRouteOverride{}, false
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
			return lookAroundRouteOverride{}, false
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
			return lookAroundRouteOverride{}, false
		}
		routedRuntime := strings.ToLower(strings.TrimSpace(row.LocalRuntimeType))
		placedRuntime := strings.ToLower(strings.TrimSpace(placedRuntimeType))
		modelOverride := strings.TrimSpace(row.RuntimeModel)
		effortOverride := strings.TrimSpace(row.RuntimeReasoningEffort)

		if routedRuntime != placedRuntime {
			return lookAroundRouteOverride{
				RuntimeOverride:         routedRuntime,
				ModelOverride:           modelOverride,
				ReasoningEffortOverride: effortOverride,
			}, true
		}
		if (modelOverride == "" || modelOverride == strings.TrimSpace(defaultModel)) && effortOverride == "" {
			return lookAroundRouteOverride{}, false
		}
		if modelOverride == strings.TrimSpace(defaultModel) {
			modelOverride = ""
		}
		return lookAroundRouteOverride{
			ModelOverride:           modelOverride,
			ReasoningEffortOverride: effortOverride,
		}, true
	}
	return lookAroundRouteOverride{}, false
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
