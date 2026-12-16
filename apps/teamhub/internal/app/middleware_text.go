package app

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

// A JSON escape can represent NUL in any key or value. Only tokenize suspect
// input so a literal backslash followed by "u0000" remains valid text.
func jsonContainsNUL(data []byte) bool {
	if bytes.IndexByte(data, 0) >= 0 {
		return true
	}
	if !bytes.Contains(data, []byte(`\u0000`)) {
		return false
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	for {
		token, err := dec.Token()
		if err != nil {
			return err != io.EOF
		}
		if text, ok := token.(string); ok && strings.ContainsRune(text, 0) {
			return true
		}
	}
}

// rejectJSONNUL runs before session lookup or domain authorization. Preserve
// the exact bounded payload for the operation's own strict schema decoder.
func (a *App) rejectJSONNUL(limit int64) gin.HandlerFunc {
	return func(c *gin.Context) {
		if c.Request.Body == nil {
			return
		}
		data, err := io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, limit))
		if err != nil || jsonContainsNUL(data) {
			if strings.HasPrefix(c.FullPath(), "/api/agent/") {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Invalid JSON request body")
			} else {
				a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid JSON request body")
			}
			c.Abort()
			return
		}
		c.Request.Body = io.NopCloser(bytes.NewReader(data))
	}
}

// Work Item list, room, comment and timeline cursors all carry base64url JSON.
// Keep this preflight bounded by the largest supported cursor (comments/timeline).
func invalidWorkItemCursor(value string) bool {
	if len(value) > 1024 {
		return true
	}
	data, err := base64.RawURLEncoding.DecodeString(value)
	return err != nil || jsonContainsNUL(data)
}

func (a *App) validateWorkItemCursor(c *gin.Context) {
	for _, value := range c.QueryArray("cursor") {
		if invalidWorkItemCursor(value) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid Work Item cursor")
			c.Abort()
			return
		}
	}
}
