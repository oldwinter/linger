package app

import (
	"errors"
	"io"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/personalpulse"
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
	res, err := a.personalPulse.GetMomentsEdition(c.Request.Context(), tenantID, ownerID, personalpulse.MomentsEditionInput{
		Category: category,
		Day:      day,
	})
	if a.writePersonalPulseError(c, "get personal moments edition", err) {
		return
	}
	setPersonalPulseSecurityHeaders(c)
	c.JSON(http.StatusOK, toPublicMomentsEdition(res))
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
	note := ""
	if req.Note != nil {
		note = *req.Note
	}
	res, err := a.personalPulse.RecordMomentFeedback(c.Request.Context(), tenantID, ownerID, personalpulse.RecordMomentFeedbackInput{
		MomentKey:    req.MomentKey,
		Action:       string(req.Action),
		SubjectTitle: subject,
		Note:         note,
	})
	if a.writePersonalPulseError(c, "record personal moment feedback", err) {
		return
	}
	out := httpapi.PersonalMomentFeedbackResponse{
		MomentKey:         res.MomentKey,
		Action:            httpapi.PersonalMomentFeedbackAction(res.Action),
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
	res, err := a.personalPulse.DistillIdeas(c.Request.Context(), tenantID, ownerID)
	if a.writePersonalPulseError(c, "distill personal ideas", err) {
		return
	}
	setPersonalPulseSecurityHeaders(c)
	c.JSON(http.StatusOK, httpapi.DistillPersonalIdeasResponse{
		CreatedCount:    res.CreatedCount,
		Items:           toPublicPersonalIdeas(res.Items),
		Counts:          toPublicPersonalIdeaCounts(res.Counts),
		ScannedSources:  res.ScannedSources,
		LastDistilledAt: res.LastDistilledAt,
	})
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
	}
	if req.Status != nil {
		s := string(*req.Status)
		input.Status = &s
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
	res, err := a.personalPulse.ListGoals(c.Request.Context(), tenantID, ownerID, statusFilter)
	if a.writePersonalPulseError(c, "list personal goals", err) {
		return
	}
	setPersonalPulseSecurityHeaders(c)
	c.JSON(http.StatusOK, httpapi.PersonalGoalListResponse{
		Items: toPublicPersonalGoals(res.Items),
		Summary: httpapi.PersonalGoalSummary{
			Active:              res.Summary.Active,
			Achieved:            res.Summary.Achieved,
			LockedContracts:     res.Summary.LockedContracts,
			TotalCheckpoints:    res.Summary.TotalCheckpoints,
			VerifiedCheckpoints: res.Summary.VerifiedCheckpoints,
		},
	})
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
	return out
}

func toPublicPersonalGoals(items []personalpulse.Goal) []httpapi.PersonalGoal {
	out := make([]httpapi.PersonalGoal, 0, len(items))
	for _, item := range items {
		out = append(out, toPublicPersonalGoal(item))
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
		ProgressPercent:   item.ProgressPercent,
		LastCheckinAt:     item.LastCheckinAt,
		CreatedAt:         item.CreatedAt,
		UpdatedAt:         item.UpdatedAt,
	}
	if item.SourceIdeaID != "" {
		sid := item.SourceIdeaID
		out.SourceIdeaId = &sid
	}
	if item.TargetDate != "" {
		td := item.TargetDate
		out.TargetDate = &td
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
	moments := make([]httpapi.PersonalMomentItem, 0, len(res.Moments))
	for _, m := range res.Moments {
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
		moments = append(moments, item)
	}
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
	return httpapi.PersonalMomentsEditionResponse{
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
	}
}
