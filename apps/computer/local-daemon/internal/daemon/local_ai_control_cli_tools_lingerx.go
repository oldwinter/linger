package daemon

import (
	"context"
	"encoding/json"
	"os"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clitools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

// ConfigureCLITools connects the owner control plane to the same terminal
// cache and provider publication callback as Runtime Setup.
func (c *LocalAiController) ConfigureCLITools(ctx context.Context, cache *provider.TerminalEnvironmentCache, environment func() map[string]string, refreshDiagnostics func(context.Context)) func() {
	manager := clitools.New(ctx, clitools.Options{
		Path:        cache.CachedPath,
		CacheNPMBin: cache.SetNPMGlobalBin,
		Refresh: func(refreshCtx context.Context, bin string) {
			cache.SetNPMGlobalBin(bin)
			cache.Resolve(refreshCtx, environment(), true)
			refreshDiagnostics(refreshCtx)
		},
	})
	c.mu.Lock()
	c.ensureP2Locked().cliTools = manager
	c.mu.Unlock()
	return manager.Close
}

func (c *LocalAiController) cliToolsAction(ctx context.Context, action string, raw json.RawMessage) (map[string]any, error) {
	c.mu.Lock()
	p2 := c.ensureP2Locked()
	if p2.cliTools == nil {
		p2.cliTools = clitools.New(context.Background(), clitools.Options{Path: func() string { return os.Getenv("PATH") }})
	}
	manager := p2.cliTools
	c.mu.Unlock()
	var input struct {
		clitools.Request
		Refresh bool   `json:"refresh"`
		JobID   string `json:"job_id"`
		Cursor  int    `json:"cursor"`
	}
	if len(raw) > 0 && json.Unmarshal(raw, &input) != nil {
		return nil, &clitools.Error{Code: "INVALID_REQUEST", Message: "Invalid CLI tools request."}
	}
	var result any
	var err error
	switch action {
	case "cli_tools_status":
		result, err = manager.Status(ctx, input.Refresh)
	case "cli_tools_start_job":
		result, err = manager.Start(input.Request)
	case "cli_tools_get_job":
		result, err = manager.Get(input.JobID, input.Cursor)
	case "cli_tools_cancel_job":
		result, err = manager.Cancel(ctx, input.JobID)
	}
	if err != nil {
		return nil, err
	}
	return marshalToJSONMap(result)
}
