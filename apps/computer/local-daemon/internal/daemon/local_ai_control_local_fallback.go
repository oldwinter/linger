package daemon

import (
	"context"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func wireLocalAiControllerLocalFallback(ctrl *LocalAiController, localModelsSvc any) {
	if ctrl == nil || localModelsSvc == nil {
		return
	}
	if authProv, ok := localModelsSvc.(localmodels.BackendAuthProvider); ok {
		ctrl.SetLocalModelAuthResolver(authProv.LookupProbeAuth)
	} else if specProv, ok := localModelsSvc.(localModelPiSpecProvider); ok {
		ctrl.SetLocalModelAuthResolver(func(model wire.LocalModel, baseURL string) (string, string, bool) {
			normPi := localmodels.NormalizeLocalPiModel(model.PiModel)
			if normPi == "" {
				return "", "", false
			}
			spec, found := specProv.PiSpecForModel(normPi)
			if !found || !sameLoopbackOrigin(spec.BaseURL, baseURL) {
				return "", "", false
			}
			key := strings.TrimSpace(spec.APIKey)
			if key == "" && strings.TrimSpace(spec.APIKeyFile) != "" {
				key = readPrivateClassifierKeyFile(strings.TrimSpace(spec.APIKeyFile))
			}
			return strings.TrimSpace(spec.Model), key, true
		})
	}
	if leaseGuard, ok := localModelsSvc.(localModelCheckedLeaseAcquirer); ok {
		ctrl.SetLocalModelLeaseAcquirer(leaseGuard.AcquireUseChecked)
	}
}

// SetLocalModelLeaseAcquirer attaches an optional checked active-use lease
// acquirer (such as localmodels.Library.AcquireUseChecked) so Privacy Airlock
// local-fallback calls honor unloading and MemoryArbiter admission fences.
func (c *LocalAiController) SetLocalModelLeaseAcquirer(fn func(piModel string) (string, func(), bool)) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.localLeaseAcquire = fn
	c.mu.Unlock()
}

func selectHotLoopbackModel(snap *wire.LocalModelsSnapshot, requireChat bool) (selected *wire.LocalModel, baseURL, modelName string, ok bool) {
	if snap == nil || !snap.Available || len(snap.Models) == 0 {
		return nil, "", "", false
	}
	var fallbackRow *wire.LocalModel
	var fallbackURL, fallbackModel string
	for i := range snap.Models {
		row := &snap.Models[i]
		if row.State != "loaded" || row.Endpoint == nil {
			continue
		}
		if requireChat && slices.Contains(row.Capabilities, "embedding") && !slices.Contains(row.Capabilities, "chat") {
			continue
		}
		rawURL := strings.TrimSpace(row.Endpoint.BaseURL)
		if !isLoopbackEndpointURL(rawURL) {
			continue
		}
		served := servedModelNameForRow(row)
		if strings.EqualFold(strings.TrimSpace(row.Engine), localmodels.EngineOMLX) {
			return row, rawURL, served, true
		}
		if fallbackURL == "" {
			fallbackRow = row
			fallbackURL = rawURL
			fallbackModel = served
		}
	}
	if fallbackURL != "" {
		return fallbackRow, fallbackURL, fallbackModel, true
	}
	return nil, "", "", false
}

func (c *LocalAiController) resolveAirlockLocalFallbackTarget(
	ctx context.Context,
	proto privacy.WireProtocol,
) (privacy.LocalFallbackTarget, bool, error) {
	if c == nil {
		return privacy.LocalFallbackTarget{}, false, nil
	}
	if ctx != nil && ctx.Err() != nil {
		return privacy.LocalFallbackTarget{}, false, ctx.Err()
	}
	if proto != privacy.ProtocolOpenAIChat {
		return privacy.LocalFallbackTarget{}, false, nil
	}

	c.mu.RLock()
	snapFn := c.localModelsSnapshot
	authFn := c.localModelAuthLookup
	leaseFn := c.localLeaseAcquire
	explicitDescPath := c.omlxDescriptorPath
	extGateway := c.externalGateway
	stateDir := c.stateDir
	c.mu.RUnlock()

	if snapFn == nil {
		return privacy.LocalFallbackTarget{}, false, nil
	}
	row, baseURL, defaultServed, ok := selectHotLoopbackModel(snapFn(), true)
	if !ok {
		return privacy.LocalFallbackTarget{}, false, nil
	}

	var release func()
	if leaseFn != nil {
		if normPi := localmodels.NormalizeLocalPiModel(row.PiModel); normPi != "" {
			_, rel, acquired := leaseFn(normPi)
			if !acquired {
				return privacy.LocalFallbackTarget{}, false, nil
			}
			release = rel
		}
	}

	servedModel, apiKey := resolveHotClassifierAuth(row, baseURL, defaultServed, authFn, explicitDescPath, extGateway, stateDir)
	if apiKey == "" && stateDir != "" {
		apiKey = readDeployLoopbackAPIKey(stateDir, row.ID)
	}
	return privacy.LocalFallbackTarget{
		BaseURL:   baseURL,
		ModelID:   servedModel,
		APIKey:    apiKey,
		Engine:    strings.TrimSpace(row.Engine),
		Protocols: []privacy.WireProtocol{privacy.ProtocolOpenAIChat},
		Release:   release,
	}, true, nil
}
