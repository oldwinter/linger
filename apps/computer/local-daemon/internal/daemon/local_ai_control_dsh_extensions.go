package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/dshplugins"
)

// SetDSHPluginsManager attaches a custom DeepSeek Harness extensions manager
// (primarily used in tests; production lazily initializes one from stateDir).
func (c *LocalAiController) SetDSHPluginsManager(mgr *dshplugins.Manager) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.dshPlugins = mgr
	c.mu.Unlock()
}

// SetDSHRuntimeLookup registers the runtime discovery resolver shared with chat
// and probe flows so extension management always targets the exact configured
// DeepSeek Harness binary and version.
func (c *LocalAiController) SetDSHRuntimeLookup(fn dshplugins.DSHRuntimeLookup) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.dshRuntimeLookup = fn
	c.dshPlugins = nil
	c.mu.Unlock()
}

func (c *LocalAiController) getDSHPluginsManager() *dshplugins.Manager {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.dshPlugins == nil {
		c.dshPlugins = dshplugins.NewManager(c.dshManagerOptionsLocked())
	}
	return c.dshPlugins
}

func (c *LocalAiController) dshManagerOptionsLocked() dshplugins.ManagerOptions {
	opts := dshplugins.ManagerOptions{StateDir: c.stateDir, ResolveDSH: c.dshRuntimeLookup, Now: c.now}
	// SetHubSearchConfig holds the daemon's download-source configuration,
	// including installer paths unavailable in a managed service environment.
	if p2 := c.p2; p2 != nil {
		opts.RegionFile = p2.hubSearchRegionFile
		opts.LegacyRegionFile = p2.hubSearchLegacyRegionFile
		opts.RegionEnv = p2.hubSearchEnv
	}
	return opts
}

func (c *LocalAiController) dshExtensionsList(ctx context.Context) (map[string]any, error) {
	res, err := c.getDSHPluginsManager().List(ctx)
	if err != nil {
		return nil, err
	}
	return marshalToJSONMap(res)
}

func (c *LocalAiController) dshExtensionsSetEnabled(ctx context.Context, rawPayload json.RawMessage) (map[string]any, error) {
	var req struct {
		PackageName string `json:"package_name"`
		Enabled     *bool  `json:"enabled"`
	}
	if len(rawPayload) == 0 || json.Unmarshal(rawPayload, &req) != nil || strings.TrimSpace(req.PackageName) == "" || req.Enabled == nil {
		return nil, errors.New("invalid dsh_extensions_set_enabled payload")
	}
	res, err := c.getDSHPluginsManager().SetEnabled(ctx, dshplugins.ToggleRequest{
		PackageName: req.PackageName,
		Enabled:     *req.Enabled,
	})
	if err != nil {
		return nil, err
	}
	return marshalToJSONMap(res)
}

func (c *LocalAiController) dshExtensionsInstall(ctx context.Context, rawPayload json.RawMessage) (map[string]any, error) {
	var req dshplugins.InstallRequest
	if len(rawPayload) == 0 || json.Unmarshal(rawPayload, &req) != nil {
		return nil, errors.New("invalid dsh_extensions_install payload")
	}
	res, err := c.getDSHPluginsManager().Install(ctx, req)
	if err != nil {
		return nil, err
	}
	return marshalToJSONMap(res)
}

func (c *LocalAiController) dshExtensionsUninstall(ctx context.Context, rawPayload json.RawMessage) (map[string]any, error) {
	var req dshplugins.UninstallRequest
	if len(rawPayload) == 0 || json.Unmarshal(rawPayload, &req) != nil || strings.TrimSpace(req.PackageName) == "" {
		return nil, errors.New("invalid dsh_extensions_uninstall payload")
	}
	res, err := c.getDSHPluginsManager().Uninstall(ctx, req)
	if err != nil {
		return nil, err
	}
	return marshalToJSONMap(res)
}

func (c *LocalAiController) dshExtensionsProbe(ctx context.Context, rawPayload json.RawMessage) (map[string]any, error) {
	var req dshplugins.ProbeRequest
	if len(rawPayload) > 0 {
		if err := json.Unmarshal(rawPayload, &req); err != nil {
			return nil, errors.New("invalid dsh_extensions_probe payload")
		}
	}
	res, err := c.getDSHPluginsManager().Probe(ctx, req)
	if err != nil {
		return nil, err
	}
	return marshalToJSONMap(res)
}

func (c *LocalAiController) dshExtensionsRefreshMarket(ctx context.Context, rawPayload json.RawMessage) (map[string]any, error) {
	var req dshplugins.MarketRefreshRequest
	if len(rawPayload) == 0 || json.Unmarshal(rawPayload, &req) != nil || strings.TrimSpace(req.IndexURL) == "" {
		return nil, errors.New("invalid dsh_extensions_refresh_market payload")
	}
	res, err := c.getDSHPluginsManager().RefreshMarket(ctx, req)
	if err != nil {
		return nil, err
	}
	return marshalToJSONMap(res)
}
