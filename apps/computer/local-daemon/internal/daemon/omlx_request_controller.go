package daemon

import (
	"context"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

type localModelOMLXBackendsProvider interface {
	OMLXBackends() []*localmodels.OMLXBackend
}

type daemonOMLXRequestController struct {
	provider localModelOMLXBackendsProvider
}

func (d *Daemon) omlxRequestController() native.OMLXRequestController {
	if d == nil || d.localModels == nil {
		return nil
	}
	provider, ok := d.localModels.(localModelOMLXBackendsProvider)
	if !ok {
		return nil
	}
	return &daemonOMLXRequestController{provider: provider}
}

func normalizeOMLXOrigin(raw string) string {
	trimmed := strings.TrimSpace(raw)
	trimmed = strings.TrimRight(trimmed, "/")
	trimmed = strings.TrimSuffix(trimmed, "/v1")
	return strings.ToLower(trimmed)
}

func (c *daemonOMLXRequestController) matchBackend(baseURL string) *localmodels.OMLXBackend {
	if c == nil || c.provider == nil {
		return nil
	}
	want := normalizeOMLXOrigin(baseURL)
	if want == "" {
		return nil
	}
	for _, backend := range c.provider.OMLXBackends() {
		if backend == nil {
			continue
		}
		if normalizeOMLXOrigin(backend.BaseURL()) == want {
			return backend
		}
	}
	return nil
}

func (c *daemonOMLXRequestController) PollPrefill(ctx context.Context, baseURL, requestID string) (native.OMLXPrefillSample, bool, error) {
	backend := c.matchBackend(baseURL)
	if backend == nil || backend.Telemetry() == nil {
		return native.OMLXPrefillSample{}, false, nil
	}
	activity, err := backend.Telemetry().FetchActivity(ctx)
	if err != nil {
		if localmodels.IsOMLXAdminPermanentError(err) {
			return native.OMLXPrefillSample{}, false, native.ErrOMLXAdminUnsupported
		}
		return native.OMLXPrefillSample{}, false, err
	}
	entry, found := activity.FindPrefill(requestID)
	if !found {
		return native.OMLXPrefillSample{}, false, nil
	}
	return native.OMLXPrefillSample{
		RequestID: entry.RequestID,
		Processed: entry.Processed,
		Total:     entry.Total,
		Speed:     entry.Speed,
		Phase:     entry.Phase,
	}, true, nil
}

func (c *daemonOMLXRequestController) AbortRequest(ctx context.Context, baseURL, servedID, requestID string) error {
	backend := c.matchBackend(baseURL)
	if backend == nil || !backend.CanAdminAbort() {
		return nil
	}
	return backend.AbortRequest(ctx, servedID, requestID)
}
