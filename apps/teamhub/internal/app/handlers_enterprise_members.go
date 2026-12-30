package app

import (
	"errors"
	"io"
	"net/http"

	"github.com/gin-gonic/gin"
	openapi_types "github.com/oapi-codegen/runtime/types"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func toAPIMember(m ent.Member) httpapi.EnterpriseMember {
	out := httpapi.EnterpriseMember{
		Id:           m.ID,
		OrgId:        m.OrgID,
		TenantId:     m.TenantID,
		AccountId:    m.AccountID,
		Email:        openapi_types.Email(m.Email),
		Role:         httpapi.EnterpriseRole(m.Role),
		Status:       httpapi.EnterpriseMembershipStatus(m.Status),
		SeatOccupied: m.SeatOccupied,
		Department:   m.Department,
		JoinedAt:     m.JoinedAt,
		OffboardedAt: m.OffboardedAt,
		CreatedAt:    m.CreatedAt,
		UpdatedAt:    m.UpdatedAt,
	}
	if m.ActorID != "" {
		v := m.ActorID
		out.ActorId = &v
	}
	if m.SSOProviderID != "" {
		v := m.SSOProviderID
		out.SsoProviderId = &v
	}
	if m.OffboardReason != "" {
		v := m.OffboardReason
		out.OffboardReason = &v
	}
	return out
}

func toAPIInvitation(inv ent.Invitation) httpapi.EnterpriseMemberInvitation {
	return httpapi.EnterpriseMemberInvitation{
		Id:                 inv.ID,
		OrgId:              inv.OrgID,
		TenantId:           inv.TenantID,
		Email:              openapi_types.Email(inv.Email),
		Role:               httpapi.EnterpriseRole(inv.Role),
		Status:             httpapi.EnterpriseInvitationStatus(inv.Status),
		InvitedByAccountId: inv.InvitedByAccountID,
		ExpiresAt:          inv.ExpiresAt,
		AcceptedAt:         inv.AcceptedAt,
		RevokedAt:          inv.RevokedAt,
		CreatedAt:          inv.CreatedAt,
	}
}

func (a *App) listEnterpriseMembers(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	params := contractParams[httpapi.ListEnterpriseMembersParams](c)
	var statusFilter, roleFilter string
	var limit, offset int
	if params.Status != nil {
		statusFilter = string(*params.Status)
	}
	if params.Role != nil {
		roleFilter = string(*params.Role)
	}
	if params.Limit != nil {
		limit = *params.Limit
	}
	if params.Offset != nil {
		offset = *params.Offset
	}
	res, err := a.enterprise.ListMembers(c.Request.Context(), tenantID, statusFilter, roleFilter, limit, offset)
	if err != nil {
		a.writeEnterpriseError(c, "list enterprise members", err)
		return
	}
	members := make([]httpapi.EnterpriseMember, 0, len(res.Members))
	for _, m := range res.Members {
		members = append(members, toAPIMember(m))
	}
	c.JSON(http.StatusOK, httpapi.EnterpriseMemberListResponse{
		Members:       members,
		OccupiedSeats: res.OccupiedSeats,
		SeatCap:       res.SeatCap,
	})
}

func (a *App) updateEnterpriseMember(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	var req httpapi.UpdateEnterpriseMemberRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "request body must contain a valid member update")
		return
	}
	in := ent.UpdateMemberInput{
		SeatOccupied: req.SeatOccupied,
		Department:   req.Department,
	}
	if req.Role != nil {
		v := string(*req.Role)
		in.Role = &v
	}
	if req.Status != nil {
		v := string(*req.Status)
		in.Status = &v
	}
	updated, err := a.enterprise.UpdateMember(c.Request.Context(), tenantID, c.Param("memberId"), in, enterpriseActorFromContext(c))
	if err != nil {
		a.writeEnterpriseError(c, "update enterprise member", err)
		return
	}
	c.JSON(http.StatusOK, toAPIMember(updated))
}

func (a *App) offboardEnterpriseMember(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	var req httpapi.OffboardEnterpriseMemberRequest
	if c.Request.Body != nil {
		if err := decodeJSON(c, &req); err != nil && !errors.Is(err, io.EOF) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "request body must contain a valid offboard request")
			return
		}
	}
	var reason string
	if req.Reason != nil {
		reason = *req.Reason
	}
	res, err := a.enterprise.OffboardMember(c.Request.Context(), tenantID, c.Param("memberId"), reason, enterpriseActorFromContext(c))
	if err != nil {
		a.writeEnterpriseError(c, "offboard enterprise member", err)
		return
	}
	c.JSON(http.StatusOK, httpapi.OffboardEnterpriseMemberResponse{
		Member:                      toAPIMember(res.Member),
		RevokedSessionsCount:        res.RevokedSessionsCount,
		RevokedInferenceTokensCount: res.RevokedInferenceTokensCount,
	})
}

func (a *App) listEnterpriseMemberInvitations(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	params := contractParams[httpapi.ListEnterpriseMemberInvitationsParams](c)
	var statusFilter string
	var limit int
	if params.Status != nil {
		statusFilter = string(*params.Status)
	}
	if params.Limit != nil {
		limit = *params.Limit
	}
	invs, err := a.enterprise.ListInvitations(c.Request.Context(), tenantID, statusFilter, limit)
	if err != nil {
		a.writeEnterpriseError(c, "list enterprise invitations", err)
		return
	}
	out := make([]httpapi.EnterpriseMemberInvitation, 0, len(invs))
	for _, inv := range invs {
		out = append(out, toAPIInvitation(inv))
	}
	c.JSON(http.StatusOK, httpapi.EnterpriseMemberInvitationListResponse{Invitations: out})
}

func (a *App) createEnterpriseMemberInvitation(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	var req httpapi.CreateEnterpriseMemberInvitationRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "request body must contain a valid invitation request")
		return
	}
	var ttlHours int
	if req.TtlHours != nil {
		ttlHours = *req.TtlHours
	}
	created, err := a.enterprise.CreateInvitation(c.Request.Context(), tenantID, ent.CreateInvitationInput{
		Email:    string(req.Email),
		Role:     string(req.Role),
		TTLHours: ttlHours,
	}, enterpriseActorFromContext(c))
	if err != nil {
		a.writeEnterpriseError(c, "create enterprise member invitation", err)
		return
	}
	c.JSON(http.StatusCreated, httpapi.CreateEnterpriseMemberInvitationResponse{
		Invitation:  toAPIInvitation(created.Invitation),
		InviteToken: created.InviteToken,
	})
}

func (a *App) revokeEnterpriseMemberInvitation(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	if err := a.enterprise.RevokeInvitation(c.Request.Context(), tenantID, c.Param("invitationId"), enterpriseActorFromContext(c)); err != nil {
		a.writeEnterpriseError(c, "revoke enterprise member invitation", err)
		return
	}
	c.Status(http.StatusNoContent)
}

type acceptEnterpriseInvitationRequest struct {
	InviteToken string `json:"invite_token"`
	DisplayName string `json:"display_name"`
	Password    string `json:"password"`
}

func (a *App) acceptEnterpriseMemberInvitation(c *gin.Context) {
	if !a.requireEnterpriseServiceReady(c) {
		return
	}
	if !a.requireJSONContentType(c) {
		return
	}
	var req acceptEnterpriseInvitationRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "request body must contain invite_token and optional display_name/password")
		return
	}
	requestID, _ := c.Get("request_id")
	reqIDStr, _ := requestID.(string)
	res, err := a.enterprise.AcceptInvitation(c.Request.Context(), ent.AcceptInvitationInput{
		InviteToken: req.InviteToken,
		DisplayName: req.DisplayName,
		Password:    req.Password,
	}, ent.AuditActor{
		RequestID: reqIDStr,
		ClientIP:  c.GetString(clientAddressKey),
		UserAgent: c.Request.UserAgent(),
	})
	if err != nil {
		a.writeEnterpriseError(c, "accept enterprise member invitation", err)
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"invitation": toAPIInvitation(res.Invitation),
		"member":     toAPIMember(res.Member),
	})
}
