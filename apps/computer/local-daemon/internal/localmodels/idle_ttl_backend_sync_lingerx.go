package localmodels

import (
	"context"
	"log/slog"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func (l *Library) syncModelIdleTTLToBackend(ctx context.Context, modelID string) {
	if l == nil {
		return
	}
	l.mu.Lock()
	row := l.rowByIDLocked(modelID)
	ttl := l.idleTTLForModelLocked(modelID)
	var copied *wire.LocalModel
	if row != nil {
		value := *row
		copied = &value
	}
	l.mu.Unlock()
	if copied == nil || ttl <= 0 {
		return
	}
	if backend := l.omlxBackendForModel(modelID, copied); backend != nil {
		if err := backend.ConfigureModelIdleTTL(ctx, modelID, ttl); err != nil {
			slog.Warn("local_models.sync_idle_ttl_failed", "model", modelID, "error", err)
		}
	}
}
