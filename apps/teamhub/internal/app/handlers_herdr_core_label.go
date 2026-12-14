package app

import (
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) labelHerdrCoreTerminal(c *gin.Context) {
	var request httpapi.HerdrCoreTerminalLabelRequest
	if err := decodeJSON(c, &request); err != nil || strings.TrimSpace(request.Address) == "" || len(request.Labels) == 0 {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "address and labels are required")
		return
	}
	normalized := make(map[string]string, len(request.Labels))
	for k, v := range request.Labels {
		key := strings.TrimSpace(k)
		if key == "" {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "label keys must not be empty")
			return
		}
		// herdr-core terminal.label uses empty string ("") to remove a label;
		// normalize JSON null deletions to "".
		if v == nil {
			normalized[key] = ""
		} else {
			normalized[key] = *v
		}
	}
	result, ok := a.callOwnerHerdrCore(c, "label", map[string]any{
		"address": strings.TrimSpace(request.Address),
		"labels":  normalized,
	}, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}
