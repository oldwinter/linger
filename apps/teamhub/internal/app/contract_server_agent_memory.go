package app

import (
	"encoding/json"
	"net/http"
	"regexp"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/vaultmirror"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
)

func (a *App) getAgentMemory(c *gin.Context) {
	agentID := c.Param("agentId")
	value, err := a.agentRuntimeState.ReadMemoryView(c.Request.Context(), agentID, c.Query("room_id"), c.Query("view") == "maintenance")
	if a.writeAgentRuntimeStateError(c, "Agent memory", err) {
		return
	}
	c.Data(http.StatusOK, "application/json", value)
}

func (a *App) commitAgentMemory(c *gin.Context) {
	agentID := c.Param("agentId")
	var input teamhubinternal.AgentMemoryDocument
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 4<<20), &input, "invalid memory"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid Agent memory")
		return
	}
	if !validAgentMemory(input) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid Agent memory limits")
		return
	}
	if a.vaultMirror != nil {
		a.vaultMirror.CapturePreMutationForAgentManagementID(c.Request.Context(), agentID, vaultmirror.TriggerPreMemoryEdit, "Before runtime memory consolidation")
	}
	data, err := json.Marshal(input)
	if err == nil {
		data, err = a.agentRuntimeState.CommitMemory(c.Request.Context(), agentID, int64(input.Revision), data)
	}
	if a.writeAgentRuntimeStateError(c, "Agent memory", err) {
		return
	}
	if a.vaultMirror != nil {
		a.vaultMirror.ScheduleSyncForAgentManagementID(c.Request.Context(), agentID)
	}
	c.Data(http.StatusOK, "application/json", data)
}

var (
	memoryKey      = regexp.MustCompile(`^[a-f0-9]{64}$`)
	memoryMonthKey = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}$`)
)

func validAgentMemory(input teamhubinternal.AgentMemoryDocument) bool {
	if input.Sessions == nil || input.Cursors == nil || len(input.Summary) > 8000 || len(input.Memory) > 200000 || len(input.Sessions) > 30 || input.Revision < 0 {
		return false
	}
	if input.RevisionSource != nil {
		switch *input.RevisionSource {
		case teamhubinternal.RuntimeConsolidation, teamhubinternal.Salvage, teamhubinternal.Forget:
		default:
			return false
		}
	}
	if input.SalvagedJournals != nil {
		if len(*input.SalvagedJournals) > 1000 {
			return false
		}
		for _, item := range *input.SalvagedJournals {
			if !memoryMonthKey.MatchString(item.MonthKey) || strings.TrimSpace(item.EntryLine) == "" || len(item.EntryLine) > 1000 {
				return false
			}
		}
	}
	if input.RetiredEntries != nil {
		if len(*input.RetiredEntries) > 500 {
			return false
		}
		for _, item := range *input.RetiredEntries {
			if strings.TrimSpace(item.NormalizedText) == "" || len(item.NormalizedText) > 2000 || !memoryKey.MatchString(item.Fingerprint) {
				return false
			}
			switch item.Reason {
			case teamhubinternal.Retired, teamhubinternal.Forgotten, teamhubinternal.Salvaged:
			default:
				return false
			}
		}
	}
	for key, session := range input.Sessions {
		if !memoryKey.MatchString(key) || session.ContextKey == "" || session.ThreadId == "" || session.Through < 0 || session.UpdatedRevision < 1 || session.UpdatedRevision > input.Revision+1 || len(session.Summary) > 32000 || len(session.RawMemory) > 96000 {
			return false
		}
	}
	for key, cursor := range input.Cursors {
		if !memoryKey.MatchString(key) || cursor.ThreadId == "" || cursor.Through < 0 {
			return false
		}
	}
	if p := input.Pending; p != nil {
		if (p.Stage != "extract" && p.Stage != "consolidate") || len(p.Prompt) > 400000 || (p.Attempt != nil && (*p.Attempt < 0 || *p.Attempt > 3)) {
			return false
		}
		if p.Target != nil && (strings.TrimSpace(*p.Target) == "" || len(*p.Target) > 512) {
			return false
		}
		// Only an extraction reads one source session; a consolidation has none.
		source := p.SourceKey != nil || p.ThreadId != nil || p.Through != nil
		if p.Stage == "consolidate" {
			return !source
		}
		if p.SourceKey == nil || !memoryKey.MatchString(*p.SourceKey) || p.ThreadId == nil || *p.ThreadId == "" || p.Through == nil || *p.Through < 0 {
			return false
		}
	}
	return true
}
