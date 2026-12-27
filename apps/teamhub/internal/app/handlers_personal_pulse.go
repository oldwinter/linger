package app

import (
	"errors"
	"io"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/personalpulse"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const maxPersonalPulseRequestBytes = 64 * 1024

func (a *App) getPersonalMomentsEdition(c *gin.Context) {
	tenantID, ownerID, ok := a.personalPulseOwner(c)
	if !ok {
		return
	}
	params := contractParams[httpapi.GetPersonalMomentsEditionParams](c)
	category := "all"
	if params.Category != nil {
		category = string(*params.Category)
	}
	day := ""
	if params.Day != nil {
		day = *params.Day
	}
	includeHidden := params.IncludeHidden != nil && *params.IncludeHidden
	locale := ""
	if params.Locale != nil {
		locale = *params.Locale
	}
	refresh := params.Refresh != nil && *params.Refresh
	res, err := a.personalPulse.GetMomentsEdition(c.Request.Context(), tenantID, ownerID, personalpulse.MomentsEditionInput{
		Category:        category,
		Day:             day,
		IncludeHidden:   includeHidden,
		Locale:          locale,
		AcceptLanguage:  c.GetHeader("Accept-Language"),
		Refresh:         refresh,
		TZOffsetMinutes: params.TzOffsetMinutes,
	})
	if a.writePersonalPulseError(c, "get personal moments edition", err) {
		return
	}
	setPersonalPulseSecurityHeaders(c)
	c.JSON(http.StatusOK, toPublicMomentsEdition(res))
}

func (a *App) markPersonalMomentsSeen(c *gin.Context) {
	tenantID, ownerID, ok := a.personalPulseOwner(c)
	if !ok {
		return
	}
	seenAt, err := a.personalPulse.MarkMomentsSeen(c.Request.Context(), tenantID, ownerID)
	if a.writePersonalPulseError(c, "mark personal moments seen", err) {
		return
	}
	setPersonalPulseSecurityHeaders(c)
	c.JSON(http.StatusOK, httpapi.MarkPersonalMomentsSeenResponse{
		LastSeenAt: seenAt,
	})
}

func (a *App) recordPersonalMomentFeedback(c *gin.Context) {
	tenantID, ownerID, ok := a.personalPulseOwner(c)
	if !ok {
		return
	}
	var req httpapi.PersonalMomentFeedbackRequest
	if !a.decodePersonalPulseJSON(c, &req, false) {
		return
	}
	subject := ""
	if req.SubjectTitle != nil {
		subject = *req.SubjectTitle
	}
	momentKind := ""
	if req.MomentKind != nil {
		momentKind = *req.MomentKind
	}
	note := ""
	if req.Note != nil {
		note = *req.Note
	}
	ruleText := ""
	if req.RuleText != nil {
		ruleText = *req.RuleText
	}
	snoozeHours := 0
	if req.SnoozeHours != nil {
		snoozeHours = *req.SnoozeHours
	}
	locale := ""
	if req.Locale != nil {
		locale = *req.Locale
	}
	topicSig := ""
	if req.TopicSignature != nil {
		topicSig = *req.TopicSignature
	}
	var anchors []string
	if req.EntityAnchors != nil {
		anchors = *req.EntityAnchors
	}
	res, err := a.personalPulse.RecordMomentFeedback(c.Request.Context(), tenantID, ownerID, personalpulse.RecordMomentFeedbackInput{
		MomentKey:      req.MomentKey,
		Action:         string(req.Action),
		SubjectTitle:   subject,
		MomentKind:     momentKind,
		Note:           note,
		PromoteToRule:  req.PromoteToRule != nil && *req.PromoteToRule,
		RuleText:       ruleText,
		SnoozeHours:    snoozeHours,
		Locale:         locale,
		AcceptLanguage: c.GetHeader("Accept-Language"),
		TopicSignature: topicSig,
		EntityAnchors:  anchors,
	})
	if a.writePersonalPulseError(c, "record personal moment feedback", err) {
		return
	}
	recordedClue := res.RecordedClue
	muted := res.Muted
	out := httpapi.PersonalMomentFeedbackResponse{
		MomentKey:         res.MomentKey,
		Action:            httpapi.PersonalMomentFeedbackAction(res.Action),
		RecordedClue:      &recordedClue,
		SnoozedUntil:      res.SnoozedUntil,
		Muted:             &muted,
		SavedToPocketNote: res.SavedToPocketNote,
		UpdatedAt:         res.UpdatedAt,
	}
	if res.AppliedRuleID != "" {
		id := res.AppliedRuleID
		out.AppliedRuleId = &id
	}
	if res.AppliedRuleText != "" {
		text := res.AppliedRuleText
		out.AppliedRuleText = &text
	}
	setPersonalPulseSecurityHeaders(c)
	c.JSON(http.StatusOK, out)
}

func (a *App) listPersonalIdeas(c *gin.Context) {
	tenantID, ownerID, ok := a.personalPulseOwner(c)
	if !ok {
		return
	}
	params := contractParams[httpapi.ListPersonalIdeasParams](c)
	statusFilter := "all"
	if params.Status != nil {
		statusFilter = string(*params.Status)
	}
	res, err := a.personalPulse.ListIdeas(c.Request.Context(), tenantID, ownerID, statusFilter)
	if a.writePersonalPulseError(c, "list personal ideas", err) {
		return
	}
	setPersonalPulseSecurityHeaders(c)
	c.JSON(http.StatusOK, httpapi.PersonalIdeaListResponse{
		Items:           toPublicPersonalIdeas(res.Items),
		Counts:          toPublicPersonalIdeaCounts(res.Counts),
		LastDistilledAt: res.LastDistilledAt,
	})
}

func (a *App) createPersonalIdea(c *gin.Context) {
	tenantID, ownerID, ok := a.personalPulseOwner(c)
	if !ok {
		return
	}
	var req httpapi.CreatePersonalIdeaRequest
	if !a.decodePersonalPulseJSON(c, &req, false) {
		return
	}
	input := personalpulse.CreateIdeaInput{Title: req.Title}
	if req.Summary != nil {
		input.Summary = *req.Summary
	}
	if req.WhyNow != nil {
		input.WhyNow = *req.WhyNow
	}
	if req.SuggestedFirstStep != nil {
		input.SuggestedFirstStep = *req.SuggestedFirstStep
	}
	if req.OriginKind != nil {
		input.OriginKind = string(*req.OriginKind)
	}
	if req.Tags != nil {
		input.Tags = *req.Tags
	}
	if req.Evidence != nil {
		input.Evidence = fromPublicIdeaEvidence(*req.Evidence)
	}
	if req.SuggestionCategory != nil {
		input.SuggestionCategory = string(*req.SuggestionCategory)
	}
	if req.RunPrompt != nil {
		input.RunPrompt = *req.RunPrompt
	}
	created, err := a.personalPulse.CreateIdea(c.Request.Context(), tenantID, ownerID, input)
	if a.writePersonalPulseError(c, "create personal idea", err) {
		return
	}
	setPersonalPulseSecurityHeaders(c)
	c.JSON(http.StatusCreated, toPublicPersonalIdea(created))
}

func (a *App) distillPersonalIdeas(c *gin.Context) {
	tenantID, ownerID, ok := a.personalPulseOwner(c)
	if !ok {
		return
	}
	var req httpapi.DistillPersonalIdeasRequest
	if !a.decodePersonalPulseJSON(c, &req, true) {
		return
	}
	locale := ""
	if req.Locale != nil {
		locale = *req.Locale
	}
	forceRefresh := req.ForceRefresh != nil && *req.ForceRefresh
	res, err := a.personalPulse.DistillIdeas(c.Request.Context(), tenantID, ownerID, personalpulse.DistillIdeasInput{
		Locale:         locale,
		AcceptLanguage: c.GetHeader("Accept-Language"),
		ForceRefresh:   forceRefresh,
	})
	if a.writePersonalPulseError(c, "distill personal ideas", err) {
		return
	}
	updatedCount := res.UpdatedCount
	out := httpapi.DistillPersonalIdeasResponse{
		CreatedCount:    res.CreatedCount,
		UpdatedCount:    &updatedCount,
		Items:           toPublicPersonalIdeas(res.Items),
		Counts:          toPublicPersonalIdeaCounts(res.Counts),
		ScannedSources:  res.ScannedSources,
		LastDistilledAt: res.LastDistilledAt,
	}
	if res.Locale != "" {
		loc := res.Locale
		out.Locale = &loc
	}
	if res.SynthesisMode != "" {
		mode := httpapi.PersonalPulseSynthesisMode(res.SynthesisMode)
		out.SynthesisMode = &mode
	}
	setPersonalPulseSecurityHeaders(c)
	c.JSON(http.StatusOK, out)
}

func (a *App) updatePersonalIdea(c *gin.Context) {
	tenantID, ownerID, ok := a.personalPulseOwner(c)
	if !ok {
		return
	}
	var req httpapi.UpdatePersonalIdeaRequest
	if !a.decodePersonalPulseJSON(c, &req, false) {
		return
	}
	input := personalpulse.UpdateIdeaInput{
		Title:              req.Title,
		Summary:            req.Summary,
		WhyNow:             req.WhyNow,
		SuggestedFirstStep: req.SuggestedFirstStep,
		Tags:               req.Tags,
		LastRunRoomID:      req.LastRunRoomId,
		RunPrompt:          req.RunPrompt,
	}
	if req.Status != nil {
		s := string(*req.Status)
		input.Status = &s
	}
	if req.SuggestionCategory != nil {
		cat := string(*req.SuggestionCategory)
		input.SuggestionCategory = &cat
	}
	updated, err := a.personalPulse.UpdateIdea(c.Request.Context(), tenantID, ownerID, c.Param("ideaId"), input)
	if a.writePersonalPulseError(c, "update personal idea", err) {
		return
	}
	setPersonalPulseSecurityHeaders(c)
	c.JSON(http.StatusOK, toPublicPersonalIdea(updated))
}

func (a *App) deletePersonalIdea(c *gin.Context) {
	tenantID, ownerID, ok := a.personalPulseOwner(c)
	if !ok {
		return
	}
	err := a.personalPulse.DeleteIdea(c.Request.Context(), tenantID, ownerID, c.Param("ideaId"))
	if a.writePersonalPulseError(c, "delete personal idea", err) {
		return
	}
	setPersonalPulseSecurityHeaders(c)
	c.Status(http.StatusNoContent)
}

func (a *App) promotePersonalIdeaToGoal(c *gin.Context) {
	tenantID, ownerID, ok := a.personalPulseOwner(c)
	if !ok {
		return
	}
	var req httpapi.PromotePersonalIdeaRequest
	if !a.decodePersonalPulseJSON(c, &req, true) {
		return
	}
	input := personalpulse.PromoteIdeaInput{
		Title:          req.Title,
		Outcome:        req.Outcome,
		TargetDate:     req.TargetDate,
		ContractLocked: req.ContractLocked,
		AcceptLanguage: c.GetHeader("Accept-Language"),
	}
	if req.Locale != nil {
		input.Locale = *req.Locale
	}
	if req.Cadence != nil {
		cad := string(*req.Cadence)
		input.Cadence = &cad
	}
	if req.Checkpoints != nil {
		cps := fromPublicCheckpointInputs(*req.Checkpoints)
		input.Checkpoints = &cps
	}
	if req.Boundaries != nil {
		b := fromPublicGoalBoundaries(*req.Boundaries)
		input.Boundaries = &b
	}
	res, err := a.personalPulse.PromoteIdeaToGoal(c.Request.Context(), tenantID, ownerID, c.Param("ideaId"), input)
	if a.writePersonalPulseError(c, "promote personal idea to goal", err) {
		return
	}
	setPersonalPulseSecurityHeaders(c)
	c.JSON(http.StatusCreated, httpapi.PromotePersonalIdeaResponse{
		Idea: toPublicPersonalIdea(res.Idea),
		Goal: toPublicPersonalGoal(res.Goal),
	})
}

func (a *App) listPersonalGoals(c *gin.Context) {
	tenantID, ownerID, ok := a.personalPulseOwner(c)
	if !ok {
		return
	}
	params := contractParams[httpapi.ListPersonalGoalsParams](c)
	statusFilter := "all"
	if params.Status != nil {
		statusFilter = string(*params.Status)
	}
	locale := ""
	if params.Locale != nil {
		locale = *params.Locale
	}
	refresh := params.Refresh != nil && *params.Refresh
	res, err := a.personalPulse.ListGoals(c.Request.Context(), tenantID, ownerID, personalpulse.ListGoalsInput{
		StatusFilter:   statusFilter,
		Locale:         locale,
		AcceptLanguage: c.GetHeader("Accept-Language"),
		Refresh:        refresh,
	})
	if a.writePersonalPulseError(c, "list personal goals", err) {
		return
	}
	recs := toPublicGoalRecommendations(res.Recommendations)
	out := httpapi.PersonalGoalListResponse{
		Items: toPublicPersonalGoals(res.Items),
		Summary: httpapi.PersonalGoalSummary{
			Active:              res.Summary.Active,
			Achieved:            res.Summary.Achieved,
			LockedContracts:     res.Summary.LockedContracts,
			TotalCheckpoints:    res.Summary.TotalCheckpoints,
			VerifiedCheckpoints: res.Summary.VerifiedCheckpoints,
		},
		Recommendations: &recs,
	}
	if res.Locale != "" {
		loc := res.Locale
		out.Locale = &loc
	}
	if res.SynthesisMode != "" {
		mode := httpapi.PersonalPulseSynthesisMode(res.SynthesisMode)
		out.SynthesisMode = &mode
	}
	setPersonalPulseSecurityHeaders(c)
	c.JSON(http.StatusOK, out)
}

func (a *App) createPersonalGoal(c *gin.Context) {
	tenantID, ownerID, ok := a.personalPulseOwner(c)
	if !ok {
		return
	}
	var req httpapi.CreatePersonalGoalRequest
	if !a.decodePersonalPulseJSON(c, &req, false) {
		return
	}
	input := personalpulse.CreateGoalInput{Title: req.Title}
	if req.Outcome != nil {
		input.Outcome = *req.Outcome
	}
	if req.Cadence != nil {
		input.Cadence = string(*req.Cadence)
	}
	if req.TargetDate != nil {
		input.TargetDate = *req.TargetDate
	}
	if req.ContractLocked != nil {
		input.ContractLocked = *req.ContractLocked
	}
	if req.Checkpoints != nil {
		input.Checkpoints = fromPublicCheckpointInputs(*req.Checkpoints)
	}
	if req.Boundaries != nil {
		input.Boundaries = fromPublicGoalBoundaries(*req.Boundaries)
	}
	created, err := a.personalPulse.CreateGoal(c.Request.Context(), tenantID, ownerID, input)
	if a.writePersonalPulseError(c, "create personal goal", err) {
		return
	}
	setPersonalPulseSecurityHeaders(c)
	c.JSON(http.StatusCreated, toPublicPersonalGoal(created))
}

func (a *App) updatePersonalGoal(c *gin.Context) {
	tenantID, ownerID, ok := a.personalPulseOwner(c)
	if !ok {
		return
	}
	var req httpapi.UpdatePersonalGoalRequest
	if !a.decodePersonalPulseJSON(c, &req, false) {
		return
	}
	input := personalpulse.UpdateGoalInput{
		Title:                    req.Title,
		Outcome:                  req.Outcome,
		TargetDate:               req.TargetDate,
		ContractLocked:           req.ContractLocked,
		ExpectedContractRevision: req.ExpectedContractRevision,
		LinkWorkItemID:           req.LinkWorkItemId,
		UnlinkWorkItemID:         req.UnlinkWorkItemId,
		RecordCheckin:            req.RecordCheckin != nil && *req.RecordCheckin,
	}
	if req.Status != nil {
		s := string(*req.Status)
		input.Status = &s
	}
	if req.Health != nil {
		h := string(*req.Health)
		input.Health = &h
	}
	if req.Cadence != nil {
		cad := string(*req.Cadence)
		input.Cadence = &cad
	}
	if req.Checkpoints != nil {
		cps := fromPublicCheckpointInputs(*req.Checkpoints)
		input.Checkpoints = &cps
	}
	if req.CheckpointVerification != nil {
		v := personalpulse.GoalCheckpointVerificationInput{
			CheckpointID: req.CheckpointVerification.CheckpointId,
			Verified:     req.CheckpointVerification.Verified,
		}
		if req.CheckpointVerification.EvidenceNote != nil {
			v.EvidenceNote = *req.CheckpointVerification.EvidenceNote
		}
		if req.CheckpointVerification.WorkItemId != nil {
			v.WorkItemID = *req.CheckpointVerification.WorkItemId
		}
		input.CheckpointVerification = &v
	}
	if req.Boundaries != nil {
		b := fromPublicGoalBoundaries(*req.Boundaries)
		input.Boundaries = &b
	}

	updated, err := a.personalPulse.UpdateGoal(c.Request.Context(), tenantID, ownerID, c.Param("goalId"), input)
	if a.writePersonalPulseError(c, "update personal goal", err) {
		return
	}
	setPersonalPulseSecurityHeaders(c)
	c.JSON(http.StatusOK, toPublicPersonalGoal(updated))
}

func (a *App) deletePersonalGoal(c *gin.Context) {
	tenantID, ownerID, ok := a.personalPulseOwner(c)
	if !ok {
		return
	}
	err := a.personalPulse.DeleteGoal(c.Request.Context(), tenantID, ownerID, c.Param("goalId"))
	if a.writePersonalPulseError(c, "delete personal goal", err) {
		return
	}
	setPersonalPulseSecurityHeaders(c)
	c.Status(http.StatusNoContent)
}

func (a *App) spawnPersonalGoalWorkItem(c *gin.Context) {
	tenantID, ownerID, ok := a.personalPulseOwner(c)
	if !ok {
		return
	}
	var req httpapi.SpawnPersonalGoalWorkItemRequest
	if !a.decodePersonalPulseJSON(c, &req, false) {
		return
	}
	assignAnotherMe := true
	if req.AssignAnotherMe != nil {
		assignAnotherMe = *req.AssignAnotherMe
	}
	input := personalpulse.SpawnGoalWorkItemInput{
		Title:           req.Title,
		AssignAnotherMe: assignAnotherMe,
		AcceptLanguage:  c.GetHeader("Accept-Language"),
	}
	if req.Locale != nil {
		input.Locale = *req.Locale
	}
	if req.Description != nil {
		input.Description = *req.Description
	}
	if req.Priority != nil {
		input.Priority = string(*req.Priority)
	}
	if req.CheckpointId != nil {
		input.CheckpointID = *req.CheckpointId
	}
	if req.OriginRoomId != nil {
		input.OriginRoomID = *req.OriginRoomId
	}
	accountID := currentPrincipal(c).Session.AccountID
	res, err := a.personalPulse.SpawnGoalWorkItem(c.Request.Context(), accountID, tenantID, ownerID, c.Param("goalId"), input)
	if a.writePersonalPulseError(c, "spawn personal goal work item", err) {
		return
	}
	setPersonalPulseSecurityHeaders(c)
	c.JSON(http.StatusCreated, httpapi.SpawnPersonalGoalWorkItemResponse{
		Goal:     toPublicPersonalGoal(res.Goal),
		WorkItem: workItemModel(res.WorkItem),
	})
}

func (a *App) getPersonalPulseCuration(c *gin.Context) {
	tenantID, ownerID, ok := a.personalPulseOwner(c)
	if !ok {
		return
	}
	cur, err := a.personalPulse.GetCuration(c.Request.Context(), tenantID, ownerID)
	if a.writePersonalPulseError(c, "get personal pulse curation", err) {
		return
	}
	setPersonalPulseSecurityHeaders(c)
	c.JSON(http.StatusOK, toPublicPersonalPulseCuration(cur))
}

func (a *App) updatePersonalPulseCuration(c *gin.Context) {
	tenantID, ownerID, ok := a.personalPulseOwner(c)
	if !ok {
		return
	}
	var req httpapi.UpdatePersonalPulseCurationRequest
	if !a.decodePersonalPulseJSON(c, &req, false) {
		return
	}
	updated, err := a.personalPulse.UpdateCuration(c.Request.Context(), tenantID, ownerID, personalpulse.UpdateCurationInput{
		FocusPrompt:        req.FocusPrompt,
		MutedTopics:        req.MutedTopics,
		AutoNightlyEnabled: req.AutoNightlyEnabled,
		LocalMorningHour:   req.LocalMorningHour,
		Timezone:           req.Timezone,
	})
	if a.writePersonalPulseError(c, "update personal pulse curation", err) {
		return
	}
	setPersonalPulseSecurityHeaders(c)
	c.JSON(http.StatusOK, toPublicPersonalPulseCuration(updated))
}

func (a *App) getPersonalPulseDreamCurationStatus(c *gin.Context) {
	tenantID, ownerID, ok := a.personalPulseOwner(c)
	if !ok {
		return
	}
	status, err := a.personalPulse.GetDreamCurationStatus(c.Request.Context(), tenantID, ownerID)
	if a.writePersonalPulseError(c, "get personal pulse dream curation status", err) {
		return
	}
	rules := make([]httpapi.PersonalMomentsDreamingRule, 0, len(status.DreamingRules))
	for _, r := range status.DreamingRules {
		rules = append(rules, httpapi.PersonalMomentsDreamingRule{
			Id:        r.ID,
			Text:      r.Text,
			Status:    r.Status,
			Source:    r.Source,
			CreatedAt: r.CreatedAt,
		})
	}
	gen := status.Generating
	setPersonalPulseSecurityHeaders(c)
	c.JSON(http.StatusOK, httpapi.PersonalPulseDreamCurationStatusResponse{
		ActiveProactiveRules: status.ActiveProactiveRules,
		ShadowProactiveRules: status.ShadowProactiveRules,
		CluesCount:           status.CluesCount,
		DreamingRules:        rules,
		AutoNightlyEnabled:   status.AutoNightlyEnabled,
		LocalMorningHour:     status.LocalMorningHour,
		Timezone:             status.Timezone,
		LastSynthesizedAt:    status.LastSynthesizedAt,
		Generating:           &gen,
	})
}

func toPublicPersonalPulseCuration(cur personalpulse.Curation) httpapi.PersonalPulseCuration {
	muted := cur.MutedTopics
	if muted == nil {
		muted = []string{}
	}
	return httpapi.PersonalPulseCuration{
		FocusPrompt:        cur.FocusPrompt,
		MutedTopics:        muted,
		AutoNightlyEnabled: cur.AutoNightlyEnabled,
		LocalMorningHour:   cur.LocalMorningHour,
		Timezone:           cur.Timezone,
		UpdatedAt:          cur.UpdatedAt,
	}
}

func (a *App) queryAgentPersonalGoals(c *gin.Context) {
	var request teamhubagentapi.AgentPersonalGoalsQueryRequest
	tenantID, ownerActorID, ok := a.profileOwner(c, "get_personal_goals", &request)
	if !ok {
		return
	}
	if a.personalPulse == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeInternalError, "Personal pulse service is unavailable")
		return
	}
	status := "active"
	if request.Status != nil {
		status = string(*request.Status)
	}
	res, err := a.personalPulse.ListGoals(c.Request.Context(), tenantID, ownerActorID, personalpulse.ListGoalsInput{
		StatusFilter:   status,
		AcceptLanguage: c.GetHeader("Accept-Language"),
	})
	if err != nil {
		if errors.Is(err, personalpulse.ErrInvalidInput) {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidInput, err.Error())
			return
		}
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Could not query Personal Goals")
		return
	}
	outGoals := make([]teamhubagentapi.AgentPersonalGoal, 0, len(res.Items))
	for _, g := range res.Items {
		cps := make([]teamhubagentapi.AgentPersonalGoalCheckpoint, 0, len(g.Checkpoints))
		for _, cp := range g.Checkpoints {
			item := teamhubagentapi.AgentPersonalGoalCheckpoint{
				Id:       cp.ID,
				Title:    cp.Title,
				Kind:     cp.Kind,
				Verified: cp.Verified,
			}
			if cp.ReadyToVerify {
				ready := true
				item.ReadyToVerify = &ready
			}
			if cp.WorkItemID != "" {
				wi := cp.WorkItemID
				item.WorkItemId = &wi
			}
			if cp.EvidenceNote != "" {
				note := cp.EvidenceNote
				item.EvidenceNote = &note
			}
			cps = append(cps, item)
		}
		bounds := teamhubagentapi.AgentPersonalGoalBoundaries{}
		if g.Boundaries.WritePolicy != "" {
			v := g.Boundaries.WritePolicy
			bounds.WritePolicy = &v
		}
		if g.Boundaries.BudgetCap != "" {
			v := g.Boundaries.BudgetCap
			bounds.BudgetCap = &v
		}
		if g.Boundaries.QuietHours != "" {
			v := g.Boundaries.QuietHours
			bounds.QuietHours = &v
		}
		if g.Boundaries.Notes != "" {
			v := g.Boundaries.Notes
			bounds.Notes = &v
		}
		linked := g.LinkedWorkItemIDs
		if linked == nil {
			linked = []string{}
		}
		ag := teamhubagentapi.AgentPersonalGoal{
			Id:                g.ID,
			Title:             g.Title,
			Outcome:           g.Outcome,
			Status:            g.Status,
			Health:            g.Health,
			Cadence:           g.Cadence,
			ContractLocked:    g.ContractLocked,
			ContractRevision:  g.ContractRevision,
			ProgressPercent:   g.ProgressPercent,
			Checkpoints:       cps,
			Boundaries:        bounds,
			LinkedWorkItemIds: linked,
		}
		if g.HealthReason != "" {
			hr := g.HealthReason
			ag.HealthReason = &hr
		}
		if g.TargetDate != "" {
			td := g.TargetDate
			ag.TargetDate = &td
		}
		outGoals = append(outGoals, ag)
	}
	c.JSON(http.StatusOK, teamhubagentapi.AgentPersonalGoalsQueryResponse{Goals: outGoals})
}

func (a *App) personalPulseOwner(c *gin.Context) (string, string, bool) {
	principal := currentPrincipal(c)
	if !principal.inSpace(c.Param("tenantId")) {
		a.writeError(c, http.StatusNotFound, "TENANT_NOT_FOUND", "Tenant membership was not found")
		return "", "", false
	}
	if a.personalPulse == nil {
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Personal pulse service is unavailable")
		return "", "", false
	}
	return principal.Session.HumanTenantID, principal.Session.HumanActorID, true
}

func (a *App) decodePersonalPulseJSON(c *gin.Context, dst any, allowEmpty bool) bool {
	body := http.MaxBytesReader(c.Writer, c.Request.Body, maxPersonalPulseRequestBytes)
	if err := decodeStrictJSON(body, dst, "request body must contain one JSON object"); err != nil {
		if allowEmpty && errors.Is(err, io.EOF) {
			return true
		}
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Personal pulse payload exceeds maximum allowed size")
			return false
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Personal pulse request body is invalid")
		return false
	}
	return true
}

func (a *App) writePersonalPulseError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, personalpulse.ErrInvalidInput):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
	case errors.Is(err, personalpulse.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "PERSONAL_PULSE_NOT_FOUND", "Personal pulse record was not found")
	case errors.Is(err, personalpulse.ErrContractLocked):
		a.writeError(c, http.StatusConflict, "GOAL_CONTRACT_LOCKED", "Goal acceptance contract is host-locked; unlock it before editing checkpoints or outcome")
	case errors.Is(err, personalpulse.ErrContractRevisionConflict):
		a.writeError(c, http.StatusConflict, "GOAL_CONTRACT_REVISION_CONFLICT", "Goal contract revision has changed; refresh before saving")
	case errors.Is(err, personalpulse.ErrIdeaAlreadyPromoted):
		a.writeError(c, http.StatusConflict, "IDEA_ALREADY_PROMOTED", "This Idea has already been promoted to a Goal")
	case errors.Is(err, personalpulse.ErrLimitReached):
		a.writeError(c, http.StatusConflict, "PERSONAL_PULSE_LIMIT_REACHED", err.Error())
	case errors.Is(err, personalpulse.ErrWorkItemUnavailable):
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Work Item service is unavailable")
	default:
		a.internalError(c, action, err)
	}
	return true
}

func setPersonalPulseSecurityHeaders(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
}

func fromPublicIdeaEvidence(items []httpapi.PersonalIdeaEvidenceItem) []personalpulse.EvidenceItem {
	out := make([]personalpulse.EvidenceItem, 0, len(items))
	for _, it := range items {
		ev := personalpulse.EvidenceItem{Label: it.Label, Kind: it.Kind}
		if it.Ref != nil {
			ev.Ref = *it.Ref
		}
		if it.Date != nil {
			ev.Date = *it.Date
		}
		out = append(out, ev)
	}
	return out
}

func fromPublicCheckpointInputs(items []httpapi.PersonalGoalCheckpointInput) []personalpulse.GoalCheckpointInput {
	out := make([]personalpulse.GoalCheckpointInput, 0, len(items))
	for _, it := range items {
		cp := personalpulse.GoalCheckpointInput{Title: it.Title}
		if it.Id != nil {
			cp.ID = *it.Id
		}
		if it.Kind != nil {
			cp.Kind = string(*it.Kind)
		}
		if it.Verified != nil {
			cp.Verified = *it.Verified
		}
		if it.EvidenceNote != nil {
			cp.EvidenceNote = *it.EvidenceNote
		}
		if it.WorkItemId != nil {
			cp.WorkItemID = *it.WorkItemId
		}
		out = append(out, cp)
	}
	return out
}

func fromPublicGoalBoundaries(b httpapi.PersonalGoalBoundaries) personalpulse.GoalBoundaries {
	out := personalpulse.GoalBoundaries{}
	if b.WritePolicy != nil {
		out.WritePolicy = *b.WritePolicy
	}
	if b.BudgetCap != nil {
		out.BudgetCap = *b.BudgetCap
	}
	if b.QuietHours != nil {
		out.QuietHours = *b.QuietHours
	}
	if b.Notes != nil {
		out.Notes = *b.Notes
	}
	return out
}

func toPublicPersonalIdeas(items []personalpulse.Idea) []httpapi.PersonalIdea {
	out := make([]httpapi.PersonalIdea, 0, len(items))
	for _, item := range items {
		out = append(out, toPublicPersonalIdea(item))
	}
	return out
}

func toPublicPersonalIdeaCounts(c personalpulse.IdeaCounts) httpapi.PersonalIdeaCounts {
	return httpapi.PersonalIdeaCounts{
		Fresh:      c.Fresh,
		Incubating: c.Incubating,
		Promoted:   c.Promoted,
		Dismissed:  c.Dismissed,
	}
}

func toPublicPersonalIdea(item personalpulse.Idea) httpapi.PersonalIdea {
	evidence := make([]httpapi.PersonalIdeaEvidenceItem, 0, len(item.Evidence))
	for _, ev := range item.Evidence {
		pubEv := httpapi.PersonalIdeaEvidenceItem{Label: ev.Label, Kind: ev.Kind}
		if ev.Ref != "" {
			r := ev.Ref
			pubEv.Ref = &r
		}
		if ev.Date != "" {
			d := ev.Date
			pubEv.Date = &d
		}
		evidence = append(evidence, pubEv)
	}
	tags := item.Tags
	if tags == nil {
		tags = []string{}
	}
	out := httpapi.PersonalIdea{
		Id:                 item.ID,
		TenantId:           item.TenantID,
		OwnerActorId:       item.OwnerActorID,
		OriginKind:         httpapi.PersonalIdeaOriginKind(item.OriginKind),
		Status:             httpapi.PersonalIdeaStatus(item.Status),
		Title:              item.Title,
		Summary:            item.Summary,
		WhyNow:             item.WhyNow,
		SuggestedFirstStep: item.SuggestedFirstStep,
		Evidence:           evidence,
		Tags:               tags,
		Confidence:         item.Confidence,
		CreatedAt:          item.CreatedAt,
		UpdatedAt:          item.UpdatedAt,
	}
	if item.SourceKey != "" {
		sk := item.SourceKey
		out.SourceKey = &sk
	}
	if item.PromotedGoalID != "" {
		gid := item.PromotedGoalID
		out.PromotedGoalId = &gid
	}
	if item.LastRunRoomID != "" {
		rid := item.LastRunRoomID
		out.LastRunRoomId = &rid
	}
	if item.Locale != "" {
		loc := item.Locale
		out.Locale = &loc
	}
	if item.SuggestionCategory != "" {
		cat := httpapi.PersonalIdeaSuggestionCategory(item.SuggestionCategory)
		out.SuggestionCategory = &cat
	}
	if item.RunPrompt != "" {
		rp := item.RunPrompt
		out.RunPrompt = &rp
	}
	if item.TopicSignature != "" {
		ts := item.TopicSignature
		out.TopicSignature = &ts
	}
	return out
}

func toPublicGoalRecommendations(items []personalpulse.GoalRecommendation) []httpapi.PersonalGoalRecommendation {
	out := make([]httpapi.PersonalGoalRecommendation, 0, len(items))
	for _, rec := range items {
		ev := make([]httpapi.PersonalIdeaEvidenceItem, 0, len(rec.Evidence))
		for _, it := range rec.Evidence {
			pubEv := httpapi.PersonalIdeaEvidenceItem{Label: it.Label, Kind: it.Kind}
			if it.Ref != "" {
				r := it.Ref
				pubEv.Ref = &r
			}
			if it.Date != "" {
				d := it.Date
				pubEv.Date = &d
			}
			ev = append(ev, pubEv)
		}
		cps := rec.Checkpoints
		if cps == nil {
			cps = []string{}
		}
		pub := httpapi.PersonalGoalRecommendation{
			SourceKey:   rec.SourceKey,
			Title:       rec.Title,
			Outcome:     rec.Outcome,
			Rationale:   rec.Rationale,
			Cadence:     httpapi.PersonalGoalCadence(rec.Cadence),
			Checkpoints: cps,
			Confidence:  rec.Confidence,
			Evidence:    ev,
		}
		if rec.SourceIdeaID != "" {
			sid := rec.SourceIdeaID
			pub.SourceIdeaId = &sid
		}
		out = append(out, pub)
	}
	return out
}

func toPublicPersonalGoals(items []personalpulse.Goal) []httpapi.PersonalGoal {
	out := make([]httpapi.PersonalGoal, 0, len(items))
	for _, item := range items {
		out = append(out, toPublicPersonalGoal(item))
	}
	return out
}

func toPublicLinkedWorkItem(wi personalpulse.LinkedWorkItemSummary) httpapi.PersonalGoalLinkedWorkItem {
	out := httpapi.PersonalGoalLinkedWorkItem{
		Id:        wi.ID,
		Number:    wi.Number,
		Kind:      httpapi.WorkItemKind(wi.Kind),
		Title:     wi.Title,
		State:     httpapi.WorkItemState(wi.State),
		Priority:  httpapi.WorkItemPriority(wi.Priority),
		UpdatedAt: wi.UpdatedAt,
	}
	if wi.Resolution != "" {
		res := httpapi.WorkItemResolution(wi.Resolution)
		out.Resolution = &res
	}
	if wi.ExecutionStatus != "" {
		es := httpapi.TaskExecutionStatus(wi.ExecutionStatus)
		out.ExecutionStatus = &es
	}
	return out
}

func toPublicPersonalGoal(item personalpulse.Goal) httpapi.PersonalGoal {
	cps := make([]httpapi.PersonalGoalCheckpoint, 0, len(item.Checkpoints))
	for _, cp := range item.Checkpoints {
		pubCP := httpapi.PersonalGoalCheckpoint{
			Id:         cp.ID,
			Title:      cp.Title,
			Kind:       httpapi.PersonalGoalCheckpointKind(cp.Kind),
			Verified:   cp.Verified,
			VerifiedAt: cp.VerifiedAt,
		}
		if cp.EvidenceNote != "" {
			n := cp.EvidenceNote
			pubCP.EvidenceNote = &n
		}
		if cp.EvidenceDigest != "" {
			d := cp.EvidenceDigest
			pubCP.EvidenceDigest = &d
		}
		if cp.WorkItemID != "" {
			w := cp.WorkItemID
			pubCP.WorkItemId = &w
		}
		if cp.ReadyToVerify {
			ready := true
			pubCP.ReadyToVerify = &ready
		}
		if cp.LinkedWorkItem != nil {
			lwi := toPublicLinkedWorkItem(*cp.LinkedWorkItem)
			pubCP.LinkedWorkItem = &lwi
		}
		cps = append(cps, pubCP)
	}
	bounds := httpapi.PersonalGoalBoundaries{}
	if item.Boundaries.WritePolicy != "" {
		wp := item.Boundaries.WritePolicy
		bounds.WritePolicy = &wp
	}
	if item.Boundaries.BudgetCap != "" {
		bc := item.Boundaries.BudgetCap
		bounds.BudgetCap = &bc
	}
	if item.Boundaries.QuietHours != "" {
		qh := item.Boundaries.QuietHours
		bounds.QuietHours = &qh
	}
	if item.Boundaries.Notes != "" {
		n := item.Boundaries.Notes
		bounds.Notes = &n
	}
	linked := item.LinkedWorkItemIDs
	if linked == nil {
		linked = []string{}
	}
	linkedItems := make([]httpapi.PersonalGoalLinkedWorkItem, 0, len(item.LinkedWorkItems))
	for _, wi := range item.LinkedWorkItems {
		linkedItems = append(linkedItems, toPublicLinkedWorkItem(wi))
	}
	out := httpapi.PersonalGoal{
		Id:                item.ID,
		TenantId:          item.TenantID,
		OwnerActorId:      item.OwnerActorID,
		Title:             item.Title,
		Outcome:           item.Outcome,
		Status:            httpapi.PersonalGoalStatus(item.Status),
		Health:            httpapi.PersonalGoalHealth(item.Health),
		Cadence:           httpapi.PersonalGoalCadence(item.Cadence),
		ContractLocked:    item.ContractLocked,
		ContractRevision:  item.ContractRevision,
		ContractLockedAt:  item.ContractLockedAt,
		Checkpoints:       cps,
		Boundaries:        bounds,
		LinkedWorkItemIds: linked,
		LinkedWorkItems:   &linkedItems,
		ProgressPercent:   item.ProgressPercent,
		LastCheckinAt:     item.LastCheckinAt,
		CreatedAt:         item.CreatedAt,
		UpdatedAt:         item.UpdatedAt,
	}
	if item.HealthReason != "" {
		hr := item.HealthReason
		out.HealthReason = &hr
	}
	if item.SourceIdeaID != "" {
		sid := item.SourceIdeaID
		out.SourceIdeaId = &sid
	}
	if item.TargetDate != "" {
		td := item.TargetDate
		out.TargetDate = &td
	}
	if item.RecommendedNextAction != "" {
		act := httpapi.PersonalGoalNextAction(item.RecommendedNextAction)
		out.RecommendedNextAction = &act
	}
	if item.RecommendedNextStep != "" {
		step := item.RecommendedNextStep
		out.RecommendedNextStep = &step
	}
	if item.NextStepNudge != "" {
		nudge := item.NextStepNudge
		out.NextStepNudge = &nudge
	}
	return out
}

func toPublicMomentsEdition(res personalpulse.MomentsEditionResult) httpapi.PersonalMomentsEditionResponse {
	focus := make([]httpapi.PersonalMomentsFocusPriority, 0, len(res.FocusPriorities))
	for _, f := range res.FocusPriorities {
		item := httpapi.PersonalMomentsFocusPriority{
			Rank:        f.Rank,
			Kind:        httpapi.PersonalMomentsFocusPriorityKind(f.Kind),
			Title:       f.Title,
			Subtitle:    f.Subtitle,
			StatusLabel: f.StatusLabel,
		}
		if f.RoutePath != "" {
			rp := f.RoutePath
			item.RoutePath = &rp
		}
		focus = append(focus, item)
	}
	moments := toPublicMomentItems(res.Moments)
	rules := make([]httpapi.PersonalMomentsDreamingRule, 0, len(res.DreamingRules))
	for _, r := range res.DreamingRules {
		rules = append(rules, httpapi.PersonalMomentsDreamingRule{
			Id:        r.ID,
			Text:      r.Text,
			Status:    r.Status,
			Source:    r.Source,
			CreatedAt: r.CreatedAt,
		})
	}
	hiddenCount := res.HiddenCount
	newCount := res.NewCount
	cluesCount := res.CluesCount
	curatedCount := res.CuratedCount
	if curatedCount == 0 && len(moments) > 0 {
		curatedCount = len(moments)
	}
	generating := res.Generating
	out := httpapi.PersonalMomentsEditionResponse{
		EditionSlot:      httpapi.PersonalMomentsEditionSlot(res.EditionSlot),
		ReferenceDay:     res.ReferenceDay,
		GeneratedAt:      res.GeneratedAt,
		Headline:         res.Headline,
		SummaryNarration: res.SummaryNarration,
		Metrics: httpapi.PersonalMomentsMetrics{
			ActiveGoals:          res.Metrics.ActiveGoals,
			LockedContracts:      res.Metrics.LockedContracts,
			VerifiedCheckpoints:  res.Metrics.VerifiedCheckpoints,
			FreshIdeas:           res.Metrics.FreshIdeas,
			CompletedWorkItems:   res.Metrics.CompletedWorkItems,
			ActiveProactiveRules: res.Metrics.ActiveProactiveRule,
		},
		FocusPriorities: focus,
		Moments:         moments,
		DreamingRules:   rules,
		LastSeenAt:      res.LastSeenAt,
		HiddenCount:     &hiddenCount,
		NewCount:        &newCount,
		CluesCount:      &cluesCount,
		Generating:      &generating,
		CuratedCount:    &curatedCount,
	}
	if len(res.OverflowMoments) > 0 {
		overflow := toPublicMomentItems(res.OverflowMoments)
		out.OverflowMoments = &overflow
	}
	if res.Locale != "" {
		loc := res.Locale
		out.Locale = &loc
	}
	if res.SynthesisMode != "" {
		mode := httpapi.PersonalPulseSynthesisMode(res.SynthesisMode)
		out.SynthesisMode = &mode
	}
	if res.GenerationSource != "" {
		gs := httpapi.PersonalPulseGenerationSource(res.GenerationSource)
		out.GenerationSource = &gs
	}
	if res.ModelName != "" {
		mn := res.ModelName
		out.ModelName = &mn
	}
	if len(res.Highlights) > 0 {
		hl := append([]string(nil), res.Highlights...)
		out.Highlights = &hl
	}
	return out
}

func toPublicMomentItems(items []personalpulse.MomentItem) []httpapi.PersonalMomentItem {
	moments := make([]httpapi.PersonalMomentItem, 0, len(items))
	for _, m := range items {
		item := httpapi.PersonalMomentItem{
			Key:         m.Key,
			Category:    httpapi.PersonalMomentCategory(m.Category),
			Kind:        httpapi.PersonalMomentKind(m.Kind),
			Title:       m.Title,
			Summary:     m.Summary,
			Timestamp:   m.Timestamp,
			SourceLabel: m.SourceLabel,
		}
		if m.SourceRef != "" {
			sr := m.SourceRef
			item.SourceRef = &sr
		}
		if m.RoutePath != "" {
			rp := m.RoutePath
			item.RoutePath = &rp
		}
		if m.Proof != nil {
			proof := &httpapi.PersonalMomentProof{
				Label:  m.Proof.Label,
				Status: m.Proof.Status,
			}
			if m.Proof.Digest != "" {
				d := m.Proof.Digest
				proof.Digest = &d
			}
			if m.Proof.Detail != "" {
				det := m.Proof.Detail
				proof.Detail = &det
			}
			item.Proof = proof
		}
		if m.FeedbackAction != "" {
			fa := httpapi.PersonalMomentFeedbackAction(m.FeedbackAction)
			item.FeedbackAction = &fa
		}
		if m.FeedbackRuleID != "" {
			rid := m.FeedbackRuleID
			item.FeedbackRuleId = &rid
		}
		if m.IsNew {
			isNew := true
			item.IsNew = &isNew
		}
		item.SnoozedUntil = m.SnoozedUntil
		if m.Muted {
			muted := true
			item.Muted = &muted
		}
		if m.PriorityScore != 0 {
			ps := m.PriorityScore
			item.PriorityScore = &ps
		}
		if m.GoalID != "" {
			gid := m.GoalID
			item.GoalId = &gid
		}
		if len(m.EvidenceRefs) > 0 {
			evRefs := make([]httpapi.PersonalIdeaEvidenceItem, 0, len(m.EvidenceRefs))
			for _, ev := range m.EvidenceRefs {
				pubEv := httpapi.PersonalIdeaEvidenceItem{Label: ev.Label, Kind: ev.Kind}
				if ev.Ref != "" {
					r := ev.Ref
					pubEv.Ref = &r
				}
				if ev.Date != "" {
					d := ev.Date
					pubEv.Date = &d
				}
				evRefs = append(evRefs, pubEv)
			}
			item.EvidenceRefs = &evRefs
		}
		if m.RecommendedAction != nil {
			act := &httpapi.PersonalMomentRecommendedAction{
				Label:      m.RecommendedAction.Label,
				ActionKind: httpapi.PersonalMomentRecommendedActionActionKind(m.RecommendedAction.ActionKind),
			}
			if m.RecommendedAction.RoutePath != "" {
				rp := m.RecommendedAction.RoutePath
				act.RoutePath = &rp
			}
			if m.RecommendedAction.RunPrompt != "" {
				prompt := m.RecommendedAction.RunPrompt
				act.RunPrompt = &prompt
			}
			item.RecommendedAction = act
		}
		if m.TopicSignature != "" {
			ts := m.TopicSignature
			item.TopicSignature = &ts
		}
		moments = append(moments, item)
	}
	return moments
}
