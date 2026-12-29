package localmodels

import (
	"net/http"
	"strings"
)

// NewUnifiedLocalModelsControlHandler mounts every /v1/local-models/ control
// endpoint behind one handler so the daemon control socket can dispatch all
// of them: engine logs and reset-defaults from the logs handler, model
// storage snapshot, relocation preflight/start/cancel, and Trash delete from
// the storage handler, plus optional model runtime presets and oMLX Wave 2
// endpoints from the presets/oMLX handlers. Any handler may be nil.
func NewUnifiedLocalModelsControlHandler(logsHandler, storageHandler http.Handler, extraHandlers ...http.Handler) http.Handler {
	var presetsHandler http.Handler
	var omlxWave2Handler http.Handler
	if len(extraHandlers) > 0 {
		presetsHandler = extraHandlers[0]
	}
	if len(extraHandlers) > 1 {
		omlxWave2Handler = extraHandlers[1]
	}
	if omlxWave2Handler == nil {
		omlxWave2Handler = presetsHandler
	}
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
		case r.URL.Path == "/v1/local-models/presets":
			if presetsHandler == nil {
				writeLocalModelsControlError(w, http.StatusNotFound, "not_found", "Unknown local-models control endpoint.")
				return
			}
			presetsHandler.ServeHTTP(w, r)
		case strings.HasPrefix(r.URL.Path, "/v1/local-models/omlx/"):
			if omlxWave2Handler == nil {
				writeLocalModelsControlError(w, http.StatusNotFound, "not_found", "Unknown local-models control endpoint.")
				return
			}
			omlxWave2Handler.ServeHTTP(w, r)
		default:
			writeLocalModelsControlError(w, http.StatusNotFound, "not_found", "Unknown local-models control endpoint.")
		}
	})
}
