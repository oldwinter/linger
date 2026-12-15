package app

import (
	"errors"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/teambot"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const maxTeamBotJSONBodyBytes = 512 * 1024

func (a *App) teamBotCallerContext(c *gin.Context) (teambot.CallerContext, bool) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return teambot.CallerContext{}, false
	}
	if a.teamBots == nil {
		a.writeError(c, http.StatusServiceUnavailable, "TEAM_BOTS_UNAVAILABLE", "Enterprise Team Bots service is unavailable")
		return teambot.CallerContext{}, false
	}
	p := currentPrincipal(c)
	role := teambot.RoleOwner
	if a.cfg.Enterprise.Mode {
		role = p.OrgRole
	}
	groups := splitDepartmentGroups(p.OrgDepartment)
	return teambot.CallerContext{
		TenantID:       tenantID,
		OrgID:          p.OrgID,
		AccountID:      p.Session.AccountID,
		ActorID:        p.Session.HumanActorID,
		Email:          p.Session.Email,
		OrgRole:        role,
		Groups:         groups,
		EnterpriseMode: a.cfg.Enterprise.Mode,
	}, true
}

func splitDepartmentGroups(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return []string{}
	}
	fields := strings.FieldsFunc(raw, func(r rune) bool {
		return r == ',' || r == ';'
	})
	out := make([]string, 0, len(fields))
	for _, f := range fields {
		if v := strings.TrimSpace(f); v != "" {
			out = append(out, v)
		}
	}
	return out
}

func (a *App) listTeamBots(c *gin.Context) {
	caller, ok := a.teamBotCallerContext(c)
	if !ok {
		return
	}
	items, err := a.teamBots.ListBots(c.Request.Context(), caller)
	if a.writeTeamBotError(c, "list team bots", err) {
		return
	}
	out := make([]httpapi.TeamBotRecord, 0, len(items))
	for _, item := range items {
		out = append(out, toTeamBotRecord(item))
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, httpapi.TeamBotListResponse{
		CallerRole: caller.OrgRole,
		CanManage:  caller.CanManage() && !caller.IsAuditor(),
		Items:      out,
	})
}

func (a *App) publishTeamBot(c *gin.Context) {
	caller, ok := a.teamBotCallerContext(c)
	if !ok {
		return
	}
	var req httpapi.PublishTeamBotRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxTeamBotJSONBodyBytes), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Publish Team Bot request is invalid")
		return
	}
	in := teambot.PublishBotInput{
		Slug:               req.Slug,
		DisplayName:        req.DisplayName,
		VisibilityScope:    string(req.VisibilityScope),
		SharedInstructions: req.SharedInstructions,
	}
	if req.SourceAgentActorId != nil {
		in.SourceAgentActorID = *req.SourceAgentActorId
	}
	if req.Description != nil {
		in.Description = *req.Description
	}
	if req.AllowedGroups != nil {
		in.AllowedGroups = *req.AllowedGroups
	}
	if req.SharedSkillIds != nil {
		in.SharedSkillIDs = *req.SharedSkillIds
	}
	if req.SharedDocumentIds != nil {
		in.SharedDocumentIDs = *req.SharedDocumentIds
	}
	if req.EnterpriseConnectorIds != nil {
		in.EnterpriseConnectorIDs = *req.EnterpriseConnectorIds
	}
	if req.LeakGuardMode != nil {
		in.LeakGuardMode = string(*req.LeakGuardMode)
	}
	bot, err := a.teamBots.PublishBot(c.Request.Context(), caller, in)
	if a.writeTeamBotError(c, "publish team bot", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusCreated, toTeamBotRecord(bot))
}

func (a *App) updateTeamBot(c *gin.Context) {
	caller, ok := a.teamBotCallerContext(c)
	if !ok {
		return
	}
	var req httpapi.UpdateTeamBotRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxTeamBotJSONBodyBytes), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Update Team Bot request is invalid")
		return
	}
	in := teambot.UpdateBotInput{
		DisplayName:            req.DisplayName,
		Description:            req.Description,
		AllowedGroups:          req.AllowedGroups,
		SharedInstructions:     req.SharedInstructions,
		SharedSkillIDs:         req.SharedSkillIds,
		SharedDocumentIDs:      req.SharedDocumentIds,
		EnterpriseConnectorIDs: req.EnterpriseConnectorIds,
	}
	if req.VisibilityScope != nil {
		v := string(*req.VisibilityScope)
		in.VisibilityScope = &v
	}
	if req.LeakGuardMode != nil {
		v := string(*req.LeakGuardMode)
		in.LeakGuardMode = &v
	}
	if req.Status != nil {
		v := string(*req.Status)
		in.Status = &v
	}
	bot, err := a.teamBots.UpdateBot(c.Request.Context(), caller, c.Param("botId"), in)
	if a.writeTeamBotError(c, "update team bot", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, toTeamBotRecord(bot))
}

func (a *App) getTeamBotPrivateSession(c *gin.Context) {
	caller, ok := a.teamBotCallerContext(c)
	if !ok {
		return
	}
	view, err := a.teamBots.GetPrivateSession(c.Request.Context(), caller, c.Param("botId"))
	if a.writeTeamBotError(c, "get team bot private session", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, toTeamBotPrivateSessionResponse(view))
}

func (a *App) getTeamBotPrivateSessionById(c *gin.Context) {
	caller, ok := a.teamBotCallerContext(c)
	if !ok {
		return
	}
	view, err := a.teamBots.GetPrivateSessionByID(c.Request.Context(), caller, c.Param("botId"), c.Param("sessionId"))
	if a.writeTeamBotError(c, "get team bot private session by id", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, toTeamBotPrivateSessionResponse(view))
}

func (a *App) sendTeamBotPrivateMessage(c *gin.Context) {
	caller, ok := a.teamBotCallerContext(c)
	if !ok {
		return
	}
	var req httpapi.SendTeamBotPrivateMessageRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxTeamBotJSONBodyBytes), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Private Team Bot message request is invalid")
		return
	}
	res, err := a.teamBots.SendPrivateMessage(c.Request.Context(), caller, c.Param("botId"), req.Body)
	if a.writeTeamBotError(c, "send team bot private message", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusCreated, httpapi.SendTeamBotPrivateMessageResponse{
		SessionId:     res.SessionID,
		MemberMessage: toTeamBotPrivateMessageRecord(res.MemberMessage),
		BotReply:      toTeamBotPrivateMessageRecord(res.BotReply),
	})
}

func (a *App) upsertTeamBotPrivateMemory(c *gin.Context) {
	caller, ok := a.teamBotCallerContext(c)
	if !ok {
		return
	}
	var req httpapi.UpsertTeamBotPrivateMemoryRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxTeamBotJSONBodyBytes), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Private memory request is invalid")
		return
	}
	mem, err := a.teamBots.UpsertPrivateMemory(c.Request.Context(), caller, c.Param("botId"), teambot.UpsertPrivateMemoryInput{
		MemoryKey: req.MemoryKey,
		Content:   req.Content,
	})
	if a.writeTeamBotError(c, "upsert team bot private memory", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, toTeamBotPrivateMemoryRecord(mem))
}

func (a *App) deleteTeamBotPrivateMemory(c *gin.Context) {
	caller, ok := a.teamBotCallerContext(c)
	if !ok {
		return
	}
	if err := a.teamBots.DeletePrivateMemory(c.Request.Context(), caller, c.Param("botId"), c.Param("memoryId")); a.writeTeamBotError(c, "delete team bot private memory", err) {
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) upsertTeamBotPrivateConnector(c *gin.Context) {
	caller, ok := a.teamBotCallerContext(c)
	if !ok {
		return
	}
	var req httpapi.UpsertTeamBotPrivateConnectorRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxTeamBotJSONBodyBytes), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Private connector request is invalid")
		return
	}
	var scopes []string
	if req.Scopes != nil {
		scopes = *req.Scopes
	}
	conn, err := a.teamBots.UpsertPrivateConnector(c.Request.Context(), caller, c.Param("botId"), teambot.UpsertPrivateConnectorInput{
		ConnectorID:    req.ConnectorId,
		ConnectorLabel: req.ConnectorLabel,
		Scopes:         scopes,
	})
	if a.writeTeamBotError(c, "upsert team bot private connector", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, toTeamBotPrivateConnectorRecord(conn))
}

func (a *App) deleteTeamBotPrivateConnector(c *gin.Context) {
	caller, ok := a.teamBotCallerContext(c)
	if !ok {
		return
	}
	if err := a.teamBots.DeletePrivateConnector(c.Request.Context(), caller, c.Param("botId"), c.Param("connectorId")); a.writeTeamBotError(c, "delete team bot private connector", err) {
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) checkTeamBotPublicChannelMessage(c *gin.Context) {
	caller, ok := a.teamBotCallerContext(c)
	if !ok {
		return
	}
	var req httpapi.CheckTeamBotPublicChannelRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxTeamBotJSONBodyBytes), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Public-channel anti-leak check request is invalid")
		return
	}
	var roomCtx []string
	if req.RoomContextBodies != nil {
		roomCtx = *req.RoomContextBodies
	}
	res, err := a.teamBots.CheckPublicChannelMessage(c.Request.Context(), caller, c.Param("botId"), teambot.CheckPublicChannelInput{
		RoomID:            req.RoomId,
		CandidateBody:     req.CandidateBody,
		RoomContextBodies: roomCtx,
	})
	if a.writeTeamBotError(c, "check team bot public channel message", err) {
		return
	}
	kinds := res.DetectorKinds
	if kinds == nil {
		kinds = []string{}
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, httpapi.CheckTeamBotPublicChannelResponse{
		Allowed:              res.Allowed,
		Action:               httpapi.TeamBotLeakCheckAction(res.Action),
		SanitizedBody:        teamBotOptStr(res.SanitizedBody),
		DetectorKinds:        kinds,
		MatchCount:           res.MatchCount,
		ProtectedMemberCount: res.ProtectedMemberCount,
		Guidance:             teamBotOptStr(res.Guidance),
	})
}

func (a *App) listTeamBotKnowledge(c *gin.Context) {
	caller, ok := a.teamBotCallerContext(c)
	if !ok {
		return
	}
	res, err := a.teamBots.ListKnowledge(c.Request.Context(), caller, c.Param("botId"))
	if a.writeTeamBotError(c, "list team bot knowledge", err) {
		return
	}
	shared := make([]httpapi.TeamBotSharedKnowledgeRecord, 0, len(res.SharedKnowledge))
	for _, k := range res.SharedKnowledge {
		shared = append(shared, toTeamBotSharedKnowledgeRecord(k))
	}
	contribs := make([]httpapi.TeamBotKnowledgeContributionRecord, 0, len(res.Contributions))
	for _, item := range res.Contributions {
		contribs = append(contribs, toTeamBotContributionRecord(item))
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, httpapi.TeamBotKnowledgeListResponse{
		SharedKnowledge: shared,
		Contributions:   contribs,
	})
}

func (a *App) submitTeamBotKnowledgeContribution(c *gin.Context) {
	caller, ok := a.teamBotCallerContext(c)
	if !ok {
		return
	}
	var req httpapi.SubmitTeamBotKnowledgeContributionRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxTeamBotJSONBodyBytes), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Knowledge contribution request is invalid")
		return
	}
	summary := ""
	if req.Summary != nil {
		summary = *req.Summary
	}
	var tags []string
	if req.Tags != nil {
		tags = *req.Tags
	}
	contrib, err := a.teamBots.SubmitKnowledgeContribution(c.Request.Context(), caller, c.Param("botId"), teambot.SubmitContributionInput{
		Title:           req.Title,
		Summary:         summary,
		ContentMarkdown: req.ContentMarkdown,
		Tags:            tags,
	})
	if a.writeTeamBotError(c, "submit team bot knowledge contribution", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusCreated, toTeamBotContributionRecord(contrib))
}

func (a *App) reviewTeamBotKnowledgeContribution(c *gin.Context) {
	caller, ok := a.teamBotCallerContext(c)
	if !ok {
		return
	}
	var req httpapi.ReviewTeamBotKnowledgeContributionRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxTeamBotJSONBodyBytes), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Knowledge review request is invalid")
		return
	}
	edited := ""
	if req.EditedContentMarkdown != nil {
		edited = *req.EditedContentMarkdown
	}
	note := ""
	if req.ReviewNote != nil {
		note = *req.ReviewNote
	}
	contrib, _, err := a.teamBots.ReviewKnowledgeContribution(c.Request.Context(), caller, c.Param("botId"), c.Param("contributionId"), teambot.ReviewContributionInput{
		Decision:              string(req.Decision),
		EditedContentMarkdown: edited,
		ReviewNote:            note,
	})
	if a.writeTeamBotError(c, "review team bot knowledge contribution", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, toTeamBotContributionRecord(contrib))
}

func (a *App) listTeamBotLeakAudit(c *gin.Context) {
	caller, ok := a.teamBotCallerContext(c)
	if !ok {
		return
	}
	events, err := a.teamBots.ListLeakAudits(c.Request.Context(), caller, c.Param("botId"))
	if a.writeTeamBotError(c, "list team bot leak audits", err) {
		return
	}
	out := make([]httpapi.TeamBotLeakAuditEventRecord, 0, len(events))
	for _, e := range events {
		kinds := e.DetectorKinds
		if kinds == nil {
			kinds = []string{}
		}
		out = append(out, httpapi.TeamBotLeakAuditEventRecord{
			Id:                   e.ID,
			TeamBotId:            e.TeamBotID,
			RoomId:               e.RoomID,
			Action:               httpapi.TeamBotLeakAuditEventRecordAction(e.Action),
			DetectorKinds:        kinds,
			MatchCount:           e.MatchCount,
			ProtectedMemberCount: e.ProtectedMemberCount,
			OccurredAt:           e.OccurredAt,
		})
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, httpapi.TeamBotLeakAuditListResponse{Items: out})
}

func (a *App) writeTeamBotError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, teambot.ErrPrivateContextIsolated):
		a.writeError(c, http.StatusForbidden, "PRIVATE_CONTEXT_ISOLATED", err.Error())
	case errors.Is(err, teambot.ErrPublicChannelLeakBlocked):
		a.writeError(c, http.StatusForbidden, "PUBLIC_CHANNEL_LEAK_BLOCKED", err.Error())
	case errors.Is(err, teambot.ErrForbidden):
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", err.Error())
	case errors.Is(err, teambot.ErrBotArchived):
		a.writeError(c, http.StatusConflict, "TEAM_BOT_ARCHIVED", err.Error())
	case errors.Is(err, teambot.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", err.Error())
	case errors.Is(err, teambot.ErrConflict):
		a.writeError(c, http.StatusConflict, "CONFLICT", err.Error())
	case errors.Is(err, teambot.ErrInvalidInput):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
	case errors.Is(err, teambot.ErrSecretBoxUnavailable):
		a.writeError(c, http.StatusServiceUnavailable, "SECRET_ENCRYPTION_UNAVAILABLE", err.Error())
	default:
		a.internalError(c, action, err)
	}
	return true
}

func teamBotOptStr(v string) *string {
	if v == "" {
		return nil
	}
	return &v
}

func nonNilList(in []string) []string {
	if in == nil {
		return []string{}
	}
	return in
}

func toTeamBotRecord(b teambot.TeamBot) httpapi.TeamBotRecord {
	return httpapi.TeamBotRecord{
		Id:                       b.ID,
		TenantId:                 b.TenantID,
		OrgId:                    teamBotOptStr(b.OrgID),
		SourceAgentActorId:       teamBotOptStr(b.SourceAgentActorID),
		Slug:                     b.Slug,
		DisplayName:              b.DisplayName,
		Description:              b.Description,
		VisibilityScope:          httpapi.TeamBotVisibilityScope(b.VisibilityScope),
		AllowedGroups:            nonNilList(b.AllowedGroups),
		SharedInstructions:       b.SharedInstructions,
		SharedSkillIds:           nonNilList(b.SharedSkillIDs),
		SharedDocumentIds:        nonNilList(b.SharedDocumentIDs),
		EnterpriseConnectorIds:   nonNilList(b.EnterpriseConnectorIDs),
		LeakGuardMode:            httpapi.TeamBotLeakGuardMode(b.LeakGuardMode),
		KnowledgeRevision:        b.KnowledgeRevision,
		ApprovedKnowledgeCount:   b.ApprovedKnowledgeCount,
		PendingContributionCount: b.PendingContributionCount,
		Status:                   httpapi.TeamBotStatus(b.Status),
		CreatedByAccountId:       b.CreatedByAccountID,
		CreatedAt:                b.CreatedAt,
		UpdatedAt:                b.UpdatedAt,
	}
}

func toTeamBotPrivateMessageRecord(m teambot.PrivateMessage) httpapi.TeamBotPrivateMessageRecord {
	return httpapi.TeamBotPrivateMessageRecord{
		Id:         m.ID,
		SessionId:  m.SessionID,
		SenderRole: httpapi.TeamBotPrivateMessageRecordSenderRole(m.SenderRole),
		Body:       m.Body,
		CreatedAt:  m.CreatedAt,
	}
}

func toTeamBotPrivateMemoryRecord(m teambot.PrivateMemory) httpapi.TeamBotPrivateMemoryRecord {
	return httpapi.TeamBotPrivateMemoryRecord{
		Id:        m.ID,
		MemoryKey: m.MemoryKey,
		Content:   m.Content,
		CreatedAt: m.CreatedAt,
		UpdatedAt: m.UpdatedAt,
	}
}

func toTeamBotPrivateConnectorRecord(c teambot.PrivateConnector) httpapi.TeamBotPrivateConnectorRecord {
	return httpapi.TeamBotPrivateConnectorRecord{
		Id:             c.ID,
		ConnectorId:    c.ConnectorID,
		ConnectorLabel: c.ConnectorLabel,
		Scopes:         nonNilList(c.Scopes),
		CreatedAt:      c.CreatedAt,
		UpdatedAt:      c.UpdatedAt,
	}
}

func toTeamBotPrivateSessionResponse(v teambot.PrivateSessionView) httpapi.TeamBotPrivateSessionResponse {
	msgs := make([]httpapi.TeamBotPrivateMessageRecord, 0, len(v.Messages))
	for _, m := range v.Messages {
		msgs = append(msgs, toTeamBotPrivateMessageRecord(m))
	}
	mems := make([]httpapi.TeamBotPrivateMemoryRecord, 0, len(v.Memories))
	for _, m := range v.Memories {
		mems = append(mems, toTeamBotPrivateMemoryRecord(m))
	}
	conns := make([]httpapi.TeamBotPrivateConnectorRecord, 0, len(v.Connectors))
	for _, c := range v.Connectors {
		conns = append(conns, toTeamBotPrivateConnectorRecord(c))
	}
	return httpapi.TeamBotPrivateSessionResponse{
		SessionId:          v.SessionID,
		TeamBotId:          v.TeamBotID,
		EncryptedAtRest:    v.EncryptedAtRest,
		AdminAccessBlocked: v.AdminAccessBlocked,
		Messages:           msgs,
		Memories:           mems,
		Connectors:         conns,
	}
}

func toTeamBotSharedKnowledgeRecord(k teambot.SharedKnowledge) httpapi.TeamBotSharedKnowledgeRecord {
	return httpapi.TeamBotSharedKnowledgeRecord{
		Id:                   k.ID,
		TeamBotId:            k.TeamBotID,
		SourceContributionId: teamBotOptStr(k.SourceContributionID),
		Title:                k.Title,
		Summary:              k.Summary,
		ContentMarkdown:      k.ContentMarkdown,
		Tags:                 nonNilList(k.Tags),
		ApprovedByAccountId:  k.ApprovedByAccountID,
		ApprovedAt:           k.ApprovedAt,
	}
}

func toTeamBotContributionRecord(c teambot.KnowledgeContribution) httpapi.TeamBotKnowledgeContributionRecord {
	return httpapi.TeamBotKnowledgeContributionRecord{
		Id:                      c.ID,
		TeamBotId:               c.TeamBotID,
		ContributorAccountId:    c.ContributorAccountID,
		Title:                   c.Title,
		Summary:                 c.Summary,
		ContentMarkdown:         c.ContentMarkdown,
		Tags:                    nonNilList(c.Tags),
		Status:                  httpapi.TeamBotKnowledgeContributionStatus(c.Status),
		PrivacyPrecheckPassed:   c.PrivacyPrecheckPassed,
		PrivacyPrecheckWarnings: nonNilList(c.PrivacyPrecheckWarnings),
		ReviewedByAccountId:     teamBotOptStr(c.ReviewedByAccountID),
		ReviewNote:              teamBotOptStr(c.ReviewNote),
		ReviewedAt:              c.ReviewedAt,
		CreatedAt:               c.CreatedAt,
		UpdatedAt:               c.UpdatedAt,
	}
}
