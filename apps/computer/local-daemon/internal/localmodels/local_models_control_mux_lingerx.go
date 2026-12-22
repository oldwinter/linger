package localmodels

import (
	"net/http"
	"strings"
)

// NewUnifiedLocalModelsControlHandler mounts every /v1/local-models/ control
// endpoint behind one handler so the daemon control socket can dispatch all
// of them: engine logs and reset-defaults from the logs handler, plus model
// storage snapshot, relocation preflight/start/cancel, and Trash delete from
// the storage handler. Either handler may be nil.
func NewUnifiedLocalModelsControlHandler(logsHandler, storageHandler http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/local-models/logs" || r.URL.Path == "/v1/local-models/reset-defaults":
			if logsHandler == nil {
				writeLocalModelsControlError(w, http.StatusNotFound, "not_found", "Unknown local-models control endpoint.")
				return
			}
			logsHandler.ServeHTTP(w, r)
		case r.URL.Path == "/v1/local-models/trash-delete" || strings.HasPrefix(r.URL.Path, "/v1/local-models/storage"):
			if storageHandler == nil {
				writeLocalModelsControlError(w, http.StatusNotFound, "not_found", "Unknown local-models control endpoint.")
				return
			}
			storageHandler.ServeHTTP(w, r)
		default:
			writeLocalModelsControlError(w, http.StatusNotFound, "not_found", "Unknown local-models control endpoint.")
		}
	})
}
