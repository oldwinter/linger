package app

import (
	"net/http"
	"regexp"
	"strings"

	"github.com/gin-gonic/gin"
	agentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var herdrCoreArchiveIDRe = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)

// isOwnerOnlyHerdrCoreAgentTool rejects owner-only B1/B2/B3 herdr-core tools on
// the room-agent /call endpoint so autonomous agents cannot mutate sleep
// settings, archives, rewinds, branches, mutes, pins, schedulers, or permissions.
func isOwnerOnlyHerdrCoreAgentTool(tool agentapi.HerdrCoreToolName) bool {
	switch tool {
	case agentapi.Answer,
		agentapi.SessionRepair,
		agentapi.Conversation,
		agentapi.ConversationSubagent,
		agentapi.Image,
		agentapi.SleepSettingsGet,
		agentapi.SleepSettingsSet,
		agentapi.ArchiveList,
		agentapi.ArchiveCreate,
		agentapi.ArchiveConversation,
		agentapi.ArchiveReopen,
		agentapi.ArchiveDelete,
		agentapi.RewindPoints,
		agentapi.RewindPreview,
		agentapi.Rewind,
		agentapi.Branch,
		agentapi.Search,
		agentapi.MutesSet,
		agentapi.PinsSet,
		agentapi.ScheduledSendList,
		agentapi.ScheduledSendSet,
		agentapi.ScheduledSendDelete,
		agentapi.ScheduleResumeSet,
		agentapi.ScheduleResumeDelete,
		agentapi.ModelsList,
		agentapi.PermissionModeSet,
		agentapi.RecapGet,
		agentapi.RecapGenerate,
		agentapi.RepliesGenerate,
		agentapi.LandedCheck:
		return true
	default:
		return false
	}
}

func (a *App) getHerdrCoreSleepSettings(c *gin.Context) {
	result, ok := a.callOwnerHerdrCore(c, "sleep_settings_get", map[string]any{}, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) updateHerdrCoreSleepSettings(c *gin.Context) {
	var req httpapi.HerdrCoreSleepSettingsUpdateRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid sleep settings request")
		return
	}
	args := map[string]any{}
	if req.AutoSleepEnabled != nil {
		args["auto_sleep_enabled"] = *req.AutoSleepEnabled
	}
	if req.PtyEmergencyArchiveEnabled != nil {
		args["pty_emergency_archive_enabled"] = *req.PtyEmergencyArchiveEnabled
	}
	if req.IdleTimeoutSeconds != nil {
		if *req.IdleTimeoutSeconds < 60 || *req.IdleTimeoutSeconds > 86400 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "idle_timeout_seconds must be between 60 and 86400")
			return
		}
		args["idle_timeout_seconds"] = *req.IdleTimeoutSeconds
	}
	if req.RestShellTimeoutSeconds != nil {
		if *req.RestShellTimeoutSeconds < 60 || *req.RestShellTimeoutSeconds > 86400 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "rest_shell_timeout_seconds must be between 60 and 86400")
			return
		}
		args["rest_shell_timeout_seconds"] = *req.RestShellTimeoutSeconds
	}
	result, ok := a.callOwnerHerdrCore(c, "sleep_settings_set", args, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) listHerdrCoreArchive(c *gin.Context) {
	result, ok := a.callOwnerHerdrCore(c, "archive_list", map[string]any{}, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) createHerdrCoreArchive(c *gin.Context) {
	var req httpapi.HerdrCoreArchiveCreateRequest
	if err := decodeJSON(c, &req); err != nil || strings.TrimSpace(req.Address) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "address is required")
		return
	}
	args := map[string]any{"address": strings.TrimSpace(req.Address)}
	if req.Name != nil {
		args["name"] = *req.Name
	}
	if req.Title != nil {
		args["title"] = *req.Title
	}
	if req.Preview != nil {
		args["preview"] = *req.Preview
	}
	if req.Agent != nil {
		args["agent"] = *req.Agent
	}
	if req.SessionId != nil {
		args["session_id"] = *req.SessionId
	}
	if req.Cwd != nil {
		args["cwd"] = *req.Cwd
	}
	if req.ResumeCmd != nil {
		args["resume_cmd"] = *req.ResumeCmd
	}
	if req.Labels != nil {
		args["labels"] = *req.Labels
	}
	result, ok := a.callOwnerHerdrCore(c, "archive_create", args, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusCreated, result)
}

func (a *App) getHerdrCoreArchiveConversation(c *gin.Context) {
	var params httpapi.GetHerdrCoreArchiveConversationParams
	if err := c.ShouldBindQuery(&params); err != nil || !herdrCoreArchiveIDRe.MatchString(strings.TrimSpace(params.Id)) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "valid id query parameter is required")
		return
	}
	args := map[string]any{"id": strings.TrimSpace(params.Id)}
	if params.Before != nil {
		if *params.Before < 0 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "before must be >= 0")
			return
		}
		args["before"] = *params.Before
	}
	limit := 60
	if params.Limit != nil {
		if *params.Limit < 1 || *params.Limit > 200 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "limit must be between 1 and 200")
			return
		}
		limit = *params.Limit
	}
	args["limit"] = limit
	result, ok := a.callOwnerHerdrCore(c, "archive_conversation", args, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) reopenHerdrCoreArchive(c *gin.Context) {
	var req httpapi.HerdrCoreArchiveReopenRequest
	if err := decodeJSON(c, &req); err != nil || !herdrCoreArchiveIDRe.MatchString(strings.TrimSpace(req.Id)) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "valid archive id is required")
		return
	}
	args := map[string]any{"id": strings.TrimSpace(req.Id)}
	if req.Cwd != nil && strings.TrimSpace(*req.Cwd) != "" {
		args["cwd"] = strings.TrimSpace(*req.Cwd)
	}
	result, ok := a.callOwnerHerdrCore(c, "archive_reopen", args, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) deleteHerdrCoreArchive(c *gin.Context) {
	id := strings.TrimSpace(c.Param("id"))
	if !herdrCoreArchiveIDRe.MatchString(id) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "valid archive id is required")
		return
	}
	result, ok := a.callOwnerHerdrCore(c, "archive_delete", map[string]any{"id": id}, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) listHerdrCoreRewindPoints(c *gin.Context) {
	var params httpapi.ListHerdrCoreRewindPointsParams
	if err := c.ShouldBindQuery(&params); err != nil || strings.TrimSpace(params.Address) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "address query parameter is required")
		return
	}
	args := map[string]any{"address": strings.TrimSpace(params.Address)}
	if params.Cwd != nil && strings.TrimSpace(*params.Cwd) != "" {
		args["cwd"] = strings.TrimSpace(*params.Cwd)
	}
	result, ok := a.callOwnerHerdrCore(c, "rewind_points", args, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) previewHerdrCoreRewind(c *gin.Context) {
	var params httpapi.PreviewHerdrCoreRewindParams
	if err := c.ShouldBindQuery(&params); err != nil || strings.TrimSpace(params.Address) == "" || strings.TrimSpace(params.MessageId) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "address and message_id query parameters are required")
		return
	}
	args := map[string]any{
		"address":    strings.TrimSpace(params.Address),
		"message_id": strings.TrimSpace(params.MessageId),
	}
	if params.Cwd != nil && strings.TrimSpace(*params.Cwd) != "" {
		args["cwd"] = strings.TrimSpace(*params.Cwd)
	}
	result, ok := a.callOwnerHerdrCore(c, "rewind_preview", args, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) executeHerdrCoreRewind(c *gin.Context) {
	var req httpapi.HerdrCoreRewindRequest
	if err := decodeJSON(c, &req); err != nil ||
		strings.TrimSpace(req.Address) == "" ||
		strings.TrimSpace(req.MessageId) == "" ||
		!req.Mode.Valid() {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "address, message_id, and mode (both|conversation|code) are required")
		return
	}
	args := map[string]any{
		"address":    strings.TrimSpace(req.Address),
		"message_id": strings.TrimSpace(req.MessageId),
		"mode":       string(req.Mode),
	}
	if req.Cwd != nil && strings.TrimSpace(*req.Cwd) != "" {
		args["cwd"] = strings.TrimSpace(*req.Cwd)
	}
	result, ok := a.callOwnerHerdrCore(c, "rewind", args, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) branchHerdrCoreSession(c *gin.Context) {
	var req httpapi.HerdrCoreBranchRequest
	if err := decodeJSON(c, &req); err != nil ||
		strings.TrimSpace(req.Address) == "" ||
		strings.TrimSpace(req.MessageId) == "" ||
		!req.Mode.Valid() {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "address, message_id, and mode (after|before) are required")
		return
	}
	args := map[string]any{
		"address":    strings.TrimSpace(req.Address),
		"message_id": strings.TrimSpace(req.MessageId),
		"mode":       string(req.Mode),
	}
	result, ok := a.callOwnerHerdrCore(c, "branch", args, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) searchHerdrCoreSessions(c *gin.Context) {
	var params httpapi.SearchHerdrCoreSessionsParams
	if err := c.ShouldBindQuery(&params); err != nil || strings.TrimSpace(params.Q) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "q query parameter is required")
		return
	}
	args := map[string]any{"q": strings.TrimSpace(params.Q)}
	if params.Limit != nil {
		if *params.Limit < 1 || *params.Limit > 100 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "limit must be between 1 and 100")
			return
		}
		args["limit"] = *params.Limit
	}
	result, ok := a.callOwnerHerdrCore(c, "search", args, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) updateHerdrCoreMutes(c *gin.Context) {
	var req httpapi.HerdrCoreMutesUpdateRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid mutes update request")
		return
	}
	addr := ""
	if req.Address != nil {
		addr = strings.TrimSpace(*req.Address)
	}
	ws := ""
	if req.Workspace != nil {
		ws = strings.TrimSpace(*req.Workspace)
	}
	if addr == "" && ws == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "address or workspace is required")
		return
	}
	args := map[string]any{"muted": req.Muted}
	if addr != "" {
		args["address"] = addr
	}
	if ws != "" {
		args["workspace"] = ws
	}
	result, ok := a.callOwnerHerdrCore(c, "mutes_set", args, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) updateHerdrCorePins(c *gin.Context) {
	var req httpapi.HerdrCorePinsUpdateRequest
	if err := decodeJSON(c, &req); err != nil || strings.TrimSpace(req.Address) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "address and pinned are required")
		return
	}
	result, ok := a.callOwnerHerdrCore(c, "pins_set", map[string]any{
		"address": strings.TrimSpace(req.Address),
		"pinned":  req.Pinned,
	}, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) listHerdrCoreScheduledSends(c *gin.Context) {
	var params httpapi.ListHerdrCoreScheduledSendsParams
	if err := c.ShouldBindQuery(&params); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid scheduled-send query parameters")
		return
	}
	args := map[string]any{}
	if params.Address != nil && strings.TrimSpace(*params.Address) != "" {
		args["address"] = strings.TrimSpace(*params.Address)
	}
	result, ok := a.callOwnerHerdrCore(c, "scheduled_send_list", args, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) putHerdrCoreScheduledSend(c *gin.Context) {
	var req httpapi.HerdrCoreScheduledSendPutRequest
	if err := decodeJSON(c, &req); err != nil || strings.TrimSpace(req.Address) == "" || strings.TrimSpace(req.Text) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "address and text are required")
		return
	}
	args := map[string]any{
		"address": strings.TrimSpace(req.Address),
		"text":    req.Text,
	}
	if req.Id != nil && strings.TrimSpace(*req.Id) != "" {
		args["id"] = strings.TrimSpace(*req.Id)
	}
	if req.ScheduledFor != nil && strings.TrimSpace(*req.ScheduledFor) != "" {
		args["scheduled_for"] = strings.TrimSpace(*req.ScheduledFor)
	}
	result, ok := a.callOwnerHerdrCore(c, "scheduled_send_set", args, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) deleteHerdrCoreScheduledSend(c *gin.Context) {
	var params httpapi.DeleteHerdrCoreScheduledSendParams
	if err := c.ShouldBindQuery(&params); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid scheduled-send delete parameters")
		return
	}
	args := map[string]any{}
	if params.Id != nil && strings.TrimSpace(*params.Id) != "" {
		args["id"] = strings.TrimSpace(*params.Id)
	}
	if params.Address != nil && strings.TrimSpace(*params.Address) != "" {
		args["address"] = strings.TrimSpace(*params.Address)
	}
	if len(args) == 0 {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "id or address query parameter is required")
		return
	}
	result, ok := a.callOwnerHerdrCore(c, "scheduled_send_delete", args, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) scheduleHerdrCoreResume(c *gin.Context) {
	var req httpapi.HerdrCoreScheduleResumeRequest
	if err := decodeJSON(c, &req); err != nil || strings.TrimSpace(req.Address) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "address is required")
		return
	}
	args := map[string]any{"address": strings.TrimSpace(req.Address)}
	if req.ResumeCmd != nil {
		args["resume_cmd"] = *req.ResumeCmd
	}
	if req.ResetAt != nil {
		args["reset_at"] = *req.ResetAt
	}
	if req.WindowKind != nil {
		args["window_kind"] = *req.WindowKind
	}
	if req.SnoozeSeconds != nil {
		args["snooze_seconds"] = *req.SnoozeSeconds
	}
	result, ok := a.callOwnerHerdrCore(c, "schedule_resume_set", args, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) deleteHerdrCoreScheduledResume(c *gin.Context) {
	var params httpapi.DeleteHerdrCoreScheduledResumeParams
	if err := c.ShouldBindQuery(&params); err != nil || strings.TrimSpace(params.Address) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "address query parameter is required")
		return
	}
	result, ok := a.callOwnerHerdrCore(c, "schedule_resume_delete", map[string]any{
		"address": strings.TrimSpace(params.Address),
	}, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) listHerdrCoreModels(c *gin.Context) {
	var params httpapi.ListHerdrCoreModelsParams
	if err := c.ShouldBindQuery(&params); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid models query parameters")
		return
	}
	args := map[string]any{}
	if params.Agent != nil && strings.TrimSpace(*params.Agent) != "" {
		args["agent"] = strings.TrimSpace(*params.Agent)
	}
	if params.Cwd != nil && strings.TrimSpace(*params.Cwd) != "" {
		args["cwd"] = strings.TrimSpace(*params.Cwd)
	}
	if params.Fast != nil {
		args["fast"] = *params.Fast
	}
	result, ok := a.callOwnerHerdrCore(c, "models_list", args, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) setHerdrCorePermissionMode(c *gin.Context) {
	var req httpapi.HerdrCorePermissionModeRequest
	if err := decodeJSON(c, &req); err != nil || strings.TrimSpace(req.Address) == "" || !req.Mode.Valid() {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "address and mode (ask|auto|bypass) are required")
		return
	}
	result, ok := a.callOwnerHerdrCore(c, "permission_mode_set", map[string]any{
		"address": strings.TrimSpace(req.Address),
		"mode":    string(req.Mode),
	}, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) getHerdrCoreRecap(c *gin.Context) {
	var params httpapi.GetHerdrCoreRecapParams
	if err := c.ShouldBindQuery(&params); err != nil || strings.TrimSpace(params.Address) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "address query parameter is required")
		return
	}
	args := map[string]any{"address": strings.TrimSpace(params.Address)}
	if params.AwaySeconds != nil && *params.AwaySeconds >= 0 {
		args["away_seconds"] = *params.AwaySeconds
	}
	result, ok := a.callOwnerHerdrCore(c, "recap_get", args, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) generateHerdrCoreRecap(c *gin.Context) {
	var req httpapi.HerdrCoreRecapRequest
	if err := decodeJSON(c, &req); err != nil || strings.TrimSpace(req.Address) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "address is required")
		return
	}
	args := map[string]any{"address": strings.TrimSpace(req.Address)}
	if req.AwaySeconds != nil && *req.AwaySeconds >= 0 {
		args["away_seconds"] = *req.AwaySeconds
	}
	if req.Force != nil {
		args["force"] = *req.Force
	}
	result, ok := a.callOwnerHerdrCore(c, "recap_generate", args, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) suggestHerdrCoreReplies(c *gin.Context) {
	var req httpapi.HerdrCoreRepliesRequest
	if err := decodeJSON(c, &req); err != nil || strings.TrimSpace(req.Address) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "address is required")
		return
	}
	result, ok := a.callOwnerHerdrCore(c, "replies_generate", map[string]any{
		"address": strings.TrimSpace(req.Address),
	}, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}

func (a *App) checkHerdrCoreLanded(c *gin.Context) {
	var params httpapi.CheckHerdrCoreLandedParams
	if err := c.ShouldBindQuery(&params); err != nil || strings.TrimSpace(params.Cwd) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "cwd query parameter is required")
		return
	}
	args := map[string]any{"cwd": strings.TrimSpace(params.Cwd)}
	if params.Branch != nil && strings.TrimSpace(*params.Branch) != "" {
		args["branch"] = strings.TrimSpace(*params.Branch)
	}
	if params.Base != nil && strings.TrimSpace(*params.Base) != "" {
		args["base"] = strings.TrimSpace(*params.Base)
	}
	result, ok := a.callOwnerHerdrCore(c, "landed_check", args, 0)
	if !ok {
		return
	}
	writeHerdrCoreJSON(c, http.StatusOK, result)
}
