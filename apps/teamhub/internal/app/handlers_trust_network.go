package app

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/trustnet"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	maxTrustJSONBodyBytes     = 512 * 1024
	maxTrustFileJSONBodyBytes = 15 << 20 // Base64 overhead for up to 10 MiB controlled file transfers.
)

func (a *App) trustNetworkRequestContext(c *gin.Context) (context.Context, string, principal, bool) {
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return nil, "", principal{}, false
	}
	if a.trustNet == nil {
		a.writeError(c, http.StatusServiceUnavailable, "TRUST_NETWORK_UNAVAILABLE", "Trusted Person A2A network service is unavailable")
		return nil, "", principal{}, false
	}
	p := currentPrincipal(c)
	ctx := a.activity.context(c.Request.Context(), networkactivity.Scope{Owner: p.Session.AccountID})
	return ctx, tenantID, p, true
}

func trustOwnerDisplayName(p principal) string {
	if v := strings.TrimSpace(p.Session.HumanDisplayName); v != "" {
		return v
	}
	if v := strings.TrimSpace(p.Session.Email); v != "" {
		return v
	}
	return "Another Me"
}

func (a *App) getTrustNetworkStatus(c *gin.Context) {
	ctx, tenantID, p, ok := a.trustNetworkRequestContext(c)
	if !ok {
		return
	}
	st, err := a.trustNet.Status(ctx, tenantID, p.Session.AccountID, trustOwnerDisplayName(p))
	if a.writeTrustNetworkError(c, "read trust network status", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, toTrustStatusResponse(st))
}

func (a *App) listTrustInvites(c *gin.Context) {
	ctx, tenantID, p, ok := a.trustNetworkRequestContext(c)
	if !ok {
		return
	}
	items, err := a.trustNet.ListInvites(ctx, tenantID, p.Session.AccountID)
	if a.writeTrustNetworkError(c, "list trust invites", err) {
		return
	}
	out := make([]httpapi.TrustInviteRecord, 0, len(items))
	for _, item := range items {
		out = append(out, toTrustInviteRecord(item))
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, httpapi.TrustInviteListResponse{Items: out})
}

func (a *App) createTrustInvite(c *gin.Context) {
	ctx, tenantID, p, ok := a.trustNetworkRequestContext(c)
	if !ok {
		return
	}
	var req httpapi.CreateTrustInviteRequest
	if c.Request.ContentLength != 0 {
		if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxTrustJSONBodyBytes), &req, "request body must contain one JSON object"); err != nil {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Trust invite request is invalid")
			return
		}
	}
	label := ""
	if req.Label != nil {
		label = *req.Label
	}
	ttl := 0
	if req.TtlMinutes != nil {
		ttl = *req.TtlMinutes
	}
	inv, err := a.trustNet.CreateInvite(ctx, tenantID, p.Session.AccountID, trustnet.CreateInviteInput{
		DisplayName: trustOwnerDisplayName(p),
		Label:       label,
		TTLMinutes:  ttl,
	})
	if a.writeTrustNetworkError(c, "create trust invite", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusCreated, toTrustInviteRecord(inv))
}

func (a *App) revokeTrustInvite(c *gin.Context) {
	ctx, tenantID, p, ok := a.trustNetworkRequestContext(c)
	if !ok {
		return
	}
	if err := a.trustNet.RevokeInvite(ctx, tenantID, p.Session.AccountID, c.Param("inviteId")); a.writeTrustNetworkError(c, "revoke trust invite", err) {
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) redeemTrustInvite(c *gin.Context) {
	ctx, tenantID, p, ok := a.trustNetworkRequestContext(c)
	if !ok {
		return
	}
	var req httpapi.RedeemTrustInviteRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxTrustJSONBodyBytes), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Trust invite redemption request is invalid")
		return
	}
	peerLabel := ""
	if req.DisplayName != nil {
		peerLabel = *req.DisplayName
	}
	peer, err := a.trustNet.RedeemInvite(ctx, tenantID, p.Session.AccountID, trustnet.RedeemInviteInput{
		InviteInput:      req.InviteInput,
		LocalDisplayName: trustOwnerDisplayName(p),
		PeerDisplayName:  peerLabel,
	})
	if errors.Is(err, trustnet.ErrInviteUsed) {
		if receipt, ok := a.trustNet.ClaimedInviteReceipt(ctx, tenantID, p.Session.AccountID, req.InviteInput); ok {
			peer, err = receipt, nil
		}
	}
	if a.writeTrustNetworkError(c, "redeem trust invite", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusCreated, toTrustPeerRecord(peer))
}

func (a *App) listTrustPeers(c *gin.Context) {
	ctx, tenantID, p, ok := a.trustNetworkRequestContext(c)
	if !ok {
		return
	}
	items, err := a.trustNet.ListPeers(ctx, tenantID, p.Session.AccountID)
	if a.writeTrustNetworkError(c, "list trust peers", err) {
		return
	}
	out := make([]httpapi.TrustPeerRecord, 0, len(items))
	for _, item := range items {
		out = append(out, toTrustPeerRecord(item))
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, httpapi.TrustPeerListResponse{Items: out})
}

func (a *App) respondTrustPeerConsent(c *gin.Context) {
	ctx, tenantID, p, ok := a.trustNetworkRequestContext(c)
	if !ok {
		return
	}
	var req httpapi.RespondTrustPeerConsentRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxTrustJSONBodyBytes), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Trust consent response is invalid")
		return
	}
	displayName := ""
	if req.DisplayName != nil {
		displayName = *req.DisplayName
	}
	peer, err := a.trustNet.RespondPeerConsent(ctx, tenantID, p.Session.AccountID, c.Param("peerId"), string(req.Decision), displayName)
	if a.writeTrustNetworkError(c, "respond trust peer consent", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, toTrustPeerRecord(peer))
}

func (a *App) revokeTrustPeer(c *gin.Context) {
	ctx, tenantID, p, ok := a.trustNetworkRequestContext(c)
	if !ok {
		return
	}
	peer, err := a.trustNet.RevokePeer(ctx, tenantID, p.Session.AccountID, c.Param("peerId"))
	if a.writeTrustNetworkError(c, "revoke trust peer", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, toTrustPeerRecord(peer))
}

func (a *App) syncTrustNetwork(c *gin.Context) {
	ctx, tenantID, p, ok := a.trustNetworkRequestContext(c)
	if !ok {
		return
	}
	res, err := a.trustNet.SyncWithCloud(ctx, tenantID, p.Session.AccountID)
	if a.writeTrustNetworkError(c, "sync trust network", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, httpapi.TrustSyncResponse{
		ClaimedInvites:    res.ClaimedInvites,
		ReceivedEnvelopes: res.ReceivedEnvelopes,
		SyncedAt:          res.SyncedAt,
	})
}

func (a *App) listTrustExchanges(c *gin.Context) {
	ctx, tenantID, p, ok := a.trustNetworkRequestContext(c)
	if !ok {
		return
	}
	peerID := strings.TrimSpace(c.Query("peer_id"))
	status := strings.TrimSpace(c.Query("status"))
	items, err := a.trustNet.ListExchanges(ctx, tenantID, p.Session.AccountID, peerID, status)
	if a.writeTrustNetworkError(c, "list trust exchanges", err) {
		return
	}
	out := make([]httpapi.TrustExchangeRecord, 0, len(items))
	for _, item := range items {
		out = append(out, toTrustExchangeRecord(item))
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, httpapi.TrustExchangeListResponse{Items: out})
}

func (a *App) proposeTrustScheduleAvailability(c *gin.Context) {
	ctx, tenantID, p, ok := a.trustNetworkRequestContext(c)
	if !ok {
		return
	}
	rawBody, err := io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, maxTrustJSONBodyBytes))
	if err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Schedule availability request is too large or unreadable")
		return
	}
	if err := trustnet.RejectForbiddenCalendarFields(rawBody); err != nil {
		a.writeTrustNetworkError(c, "validate schedule availability privacy", err)
		return
	}
	var req httpapi.ProposeTrustScheduleRequest
	if err := decodeStrictJSON(bytes.NewReader(rawBody), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Schedule availability request is invalid")
		return
	}
	slots := make([]trustnet.FreeTimeSlot, 0, len(req.FreeSlots))
	for _, s := range req.FreeSlots {
		slots = append(slots, trustnet.FreeTimeSlot{
			StartAt:    s.StartAt,
			EndAt:      s.EndAt,
			Preference: string(s.Preference),
		})
	}
	decision := "propose"
	if req.Decision != nil {
		decision = string(*req.Decision)
	}
	requestID := ""
	if req.RequestId != nil {
		requestID = *req.RequestId
	}
	groupID := ""
	if req.GroupContextId != nil {
		groupID = *req.GroupContextId
	}
	ex, err := a.trustNet.FromRoom(req.OriginRoomId).ProposeScheduleAvailability(ctx, tenantID, p.Session.AccountID, req.PeerId, groupID, trustnet.ScheduleAvailabilityPayload{
		RequestID:       requestID,
		Timezone:        req.Timezone,
		DurationMinutes: req.DurationMinutes,
		Decision:        decision,
		FreeSlots:       slots,
	})
	if a.writeTrustNetworkError(c, "propose trust schedule availability", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusCreated, toTrustExchangeRecord(ex))
}

func (a *App) proposeTrustFileTransfer(c *gin.Context) {
	ctx, tenantID, p, ok := a.trustNetworkRequestContext(c)
	if !ok {
		return
	}
	var req httpapi.ProposeTrustFileTransferRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxTrustFileJSONBodyBytes), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "File transfer request is invalid or exceeds size limit")
		return
	}
	groupID := ""
	if req.GroupContextId != nil {
		groupID = *req.GroupContextId
	}
	note := ""
	if req.Note != nil {
		note = *req.Note
	}
	ex, err := a.trustNet.FromRoom(req.OriginRoomId).ProposeFileTransfer(ctx, tenantID, p.Session.AccountID, req.PeerId, groupID, req.FileName, req.MediaType, req.ContentBase64, note)
	if a.writeTrustNetworkError(c, "propose trust file transfer", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusCreated, toTrustExchangeRecord(ex))
}

func (a *App) proposeTrustTaskSync(c *gin.Context) {
	ctx, tenantID, p, ok := a.trustNetworkRequestContext(c)
	if !ok {
		return
	}
	var req httpapi.ProposeTrustTaskSyncRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxTrustJSONBodyBytes), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Task sync request is invalid")
		return
	}
	groupID := ""
	if req.GroupContextId != nil {
		groupID = *req.GroupContextId
	}
	note := ""
	if req.CheckpointNote != nil {
		note = *req.CheckpointNote
	}
	ex, err := a.trustNet.FromRoom(req.OriginRoomId).ProposeTaskSync(ctx, tenantID, p.Session.AccountID, req.PeerId, groupID, trustnet.TaskSyncPayload{
		CollabItemID:   req.CollabItemId,
		Title:          req.Title,
		Status:         string(req.Status),
		OwnerSide:      string(req.OwnerSide),
		Revision:       req.Revision,
		DueAt:          req.DueAt,
		CheckpointNote: note,
	})
	if a.writeTrustNetworkError(c, "propose trust task sync", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusCreated, toTrustExchangeRecord(ex))
}

func (a *App) approveTrustExchange(c *gin.Context) {
	ctx, tenantID, p, ok := a.trustNetworkRequestContext(c)
	if !ok {
		return
	}
	var req httpapi.ApproveTrustExchangeRequest
	if c.Request.ContentLength != 0 {
		if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxTrustJSONBodyBytes), &req, "request body must contain one JSON object"); err != nil {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Exchange approval request is invalid")
			return
		}
	}
	expectedSHA := ""
	if req.ExpectedPayloadSha256 != nil {
		expectedSHA = *req.ExpectedPayloadSha256
	}
	ex, err := a.trustNet.ApproveExchange(ctx, tenantID, p.Session.AccountID, c.Param("exchangeId"), expectedSHA)
	if a.writeTrustNetworkError(c, "approve trust exchange", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, toTrustExchangeRecord(ex))
}

func (a *App) rejectTrustExchange(c *gin.Context) {
	ctx, tenantID, p, ok := a.trustNetworkRequestContext(c)
	if !ok {
		return
	}
	ex, err := a.trustNet.RejectExchange(ctx, tenantID, p.Session.AccountID, c.Param("exchangeId"))
	if a.writeTrustNetworkError(c, "reject trust exchange", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, toTrustExchangeRecord(ex))
}

func (a *App) receiveTrustInboundEnvelope(c *gin.Context) {
	ctx, tenantID, p, ok := a.trustNetworkRequestContext(c)
	if !ok {
		return
	}
	var req httpapi.ReceiveTrustInboundEnvelopeRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxTrustFileJSONBodyBytes), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Inbound E2EE envelope request is invalid")
		return
	}
	remoteID := ""
	if req.RemoteEnvelopeId != nil {
		remoteID = *req.RemoteEnvelopeId
	}
	ex, err := a.trustNet.ReceiveInboundEnvelope(ctx, tenantID, p.Session.AccountID, req.SenderHostId, req.CiphertextB64, remoteID)
	if a.writeTrustNetworkError(c, "receive trust inbound envelope", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusCreated, toTrustExchangeRecord(ex))
}

func (a *App) listTrustGroups(c *gin.Context) {
	ctx, tenantID, p, ok := a.trustNetworkRequestContext(c)
	if !ok {
		return
	}
	items, err := a.trustNet.ListGroupContexts(ctx, tenantID, p.Session.AccountID)
	if a.writeTrustNetworkError(c, "list trust groups", err) {
		return
	}
	out := make([]httpapi.TrustGroupRecord, 0, len(items))
	for _, item := range items {
		out = append(out, toTrustGroupRecord(item))
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, httpapi.TrustGroupListResponse{Items: out})
}

func (a *App) createTrustGroup(c *gin.Context) {
	ctx, tenantID, p, ok := a.trustNetworkRequestContext(c)
	if !ok {
		return
	}
	var req httpapi.CreateTrustGroupRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxTrustJSONBodyBytes), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Isolated group creation request is invalid")
		return
	}
	purpose := ""
	if req.Purpose != nil {
		purpose = *req.Purpose
	}
	ttlHours := 0
	if req.TtlHours != nil {
		ttlHours = *req.TtlHours
	}
	grp, err := a.trustNet.CreateGroupContext(ctx, tenantID, p.Session.AccountID, trustnet.CreateGroupInput{
		Title:         req.Title,
		Purpose:       purpose,
		MemberPeerIDs: req.MemberPeerIds,
		TTLHours:      ttlHours,
	})
	if a.writeTrustNetworkError(c, "create trust group", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusCreated, toTrustGroupRecord(grp))
}

func (a *App) listTrustGroupMessages(c *gin.Context) {
	ctx, tenantID, p, ok := a.trustNetworkRequestContext(c)
	if !ok {
		return
	}
	grp, msgs, err := a.trustNet.ListGroupMessages(ctx, tenantID, p.Session.AccountID, c.Param("groupId"))
	if a.writeTrustNetworkError(c, "list trust group messages", err) {
		return
	}
	out := make([]httpapi.TrustGroupMessageRecord, 0, len(msgs))
	for _, m := range msgs {
		out = append(out, toTrustGroupMessageRecord(m))
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, httpapi.TrustGroupMessageListResponse{
		Group: toTrustGroupRecord(grp),
		Items: out,
	})
}

func (a *App) postTrustGroupMessage(c *gin.Context) {
	ctx, tenantID, p, ok := a.trustNetworkRequestContext(c)
	if !ok {
		return
	}
	var req httpapi.PostTrustGroupMessageRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxTrustJSONBodyBytes), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Group message request is invalid")
		return
	}
	senderLabel := trustOwnerDisplayName(p)
	if req.SenderLabel != nil && strings.TrimSpace(*req.SenderLabel) != "" {
		senderLabel = strings.TrimSpace(*req.SenderLabel)
	}
	msg, err := a.trustNet.PostGroupMessage(ctx, tenantID, p.Session.AccountID, c.Param("groupId"), senderLabel, req.Body)
	if a.writeTrustNetworkError(c, "post trust group message", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusCreated, toTrustGroupMessageRecord(msg))
}

func (a *App) closeTrustGroup(c *gin.Context) {
	ctx, tenantID, p, ok := a.trustNetworkRequestContext(c)
	if !ok {
		return
	}
	grp, err := a.trustNet.CloseGroupContext(ctx, tenantID, p.Session.AccountID, c.Param("groupId"))
	if a.writeTrustNetworkError(c, "close trust group", err) {
		return
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusOK, toTrustGroupRecord(grp))
}

func (a *App) writeTrustNetworkError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, trustnet.ErrAirGapped):
		a.writeError(c, http.StatusForbidden, "AIR_GAPPED_BLOCKED", err.Error())
	case errors.Is(err, trustnet.ErrPeerRevoked):
		a.writeError(c, http.StatusForbidden, "PEER_REVOKED", err.Error())
	case errors.Is(err, trustnet.ErrPeerNotActive):
		a.writeError(c, http.StatusConflict, "PEER_NOT_ACTIVE", err.Error())
	case errors.Is(err, trustnet.ErrCalendarTitleLeak):
		a.writeError(c, http.StatusUnprocessableEntity, "CALENDAR_TITLE_FORBIDDEN", err.Error())
	case errors.Is(err, trustnet.ErrSecretScanBlocked):
		a.writeError(c, http.StatusUnprocessableEntity, "SECRET_SCAN_BLOCKED", err.Error())
	case errors.Is(err, trustnet.ErrPayloadTooLarge):
		a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", err.Error())
	case errors.Is(err, trustnet.ErrPayloadHashMismatch):
		a.writeError(c, http.StatusConflict, "PAYLOAD_HASH_MISMATCH", err.Error())
	case errors.Is(err, trustnet.ErrInviteExpired):
		a.writeError(c, http.StatusGone, "INVITE_EXPIRED", err.Error())
	case errors.Is(err, trustnet.ErrInviteUsed):
		a.writeError(c, http.StatusConflict, "INVITE_ALREADY_USED", err.Error())
	case errors.Is(err, trustnet.ErrInviteRevoked):
		a.writeError(c, http.StatusConflict, "INVITE_REVOKED", err.Error())
	case errors.Is(err, trustnet.ErrGroupClosed):
		a.writeError(c, http.StatusConflict, "GROUP_CLOSED", err.Error())
	case errors.Is(err, trustnet.ErrGroupIsolationViolation):
		a.writeError(c, http.StatusForbidden, "GROUP_ISOLATION_VIOLATION", err.Error())
	case errors.Is(err, trustnet.ErrDecryptFailed):
		a.writeError(c, http.StatusBadRequest, "E2EE_DECRYPT_FAILED", err.Error())
	case errors.Is(err, trustnet.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", err.Error())
	case errors.Is(err, trustnet.ErrConflict):
		a.writeError(c, http.StatusConflict, "CONFLICT", err.Error())
	case errors.Is(err, trustnet.ErrInvalidInput):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
	case errors.Is(err, trustnet.ErrSecretBoxUnavailable):
		a.writeSecretEncryptionUnavailable(c, err)
	case errors.Is(err, trustnet.ErrCloudUpstream):
		a.writeError(c, http.StatusBadGateway, "PEER_RELAY_UNAVAILABLE", err.Error())
	default:
		a.internalError(c, action, err)
	}
	return true
}

func trustOptStr(v string) *string {
	if v == "" {
		return nil
	}
	return &v
}

func toTrustStatusResponse(s trustnet.StatusView) httpapi.TrustNetworkStatusResponse {
	return httpapi.TrustNetworkStatusResponse{
		Identity: httpapi.TrustLocalIdentity{
			HostId:               s.Identity.HostID,
			PublicKey:            s.Identity.PublicKey,
			SafetyFingerprint:    s.Identity.SafetyFingerprint,
			DisplayName:          s.Identity.DisplayName,
			RequireOwnerApproval: s.Identity.RequireOwnerApproval,
		},
		AirGapped:            s.AirGapped,
		CompanionConfigured:  s.CompanionConfigured,
		RelayUrl:             s.RelayURL,
		ActivePeerCount:      s.ActivePeerCount,
		PendingConsentCount:  s.PendingConsentCount,
		PendingApprovalCount: s.PendingApprovalCount,
		ActiveGroupCount:     s.ActiveGroupCount,
	}
}

func toTrustInviteRecord(inv trustnet.InviteRecord) httpapi.TrustInviteRecord {
	return httpapi.TrustInviteRecord{
		Id:              inv.ID,
		Label:           inv.Label,
		Status:          httpapi.TrustInviteStatus(inv.Status),
		InviteCodeHash:  inv.InviteCodeHash,
		InviteCode:      trustOptStr(inv.InviteCode),
		QrUri:           trustOptStr(inv.QRURI),
		RelayUrl:        inv.RelayURL,
		ClaimedByPeerId: trustOptStr(inv.ClaimedByPeerID),
		ExpiresAt:       inv.ExpiresAt,
		CreatedAt:       inv.CreatedAt,
	}
}

func toTrustPeerRecord(p trustnet.PeerRecord) httpapi.TrustPeerRecord {
	return httpapi.TrustPeerRecord{
		Id:                   p.ID,
		PeerHostId:           p.PeerHostID,
		PeerPublicKey:        p.PeerPublicKeyB64,
		DisplayName:          p.DisplayName,
		SafetyFingerprint:    p.SafetyFingerprint,
		RelayUrl:             p.RelayURL,
		Status:               httpapi.TrustPeerStatus(p.Status),
		LocalConsent:         httpapi.TrustConsentState(p.LocalConsent),
		RemoteConsent:        httpapi.TrustConsentState(p.RemoteConsent),
		RequireOwnerApproval: p.RequireOwnerApproval,
		ClaimEnvelopeB64:     trustOptStr(p.ClaimEnvelopeB64),
		EstablishedAt:        p.EstablishedAt,
		RevokedAt:            p.RevokedAt,
		CreatedAt:            p.CreatedAt,
		UpdatedAt:            p.UpdatedAt,
	}
}

func toTrustExchangeRecord(e trustnet.ExchangeRecord) httpapi.TrustExchangeRecord {
	var fileSize *int64
	if e.FileSizeBytes > 0 {
		v := e.FileSizeBytes
		fileSize = &v
	}
	var preview *map[string]any
	if len(e.PayloadPreview) > 0 {
		m := e.PayloadPreview
		preview = &m
	}
	return httpapi.TrustExchangeRecord{
		Id:                e.ID,
		PeerId:            e.PeerID,
		GroupContextId:    trustOptStr(e.GroupContextID),
		OriginRoomId:      trustOptStr(e.OriginRoomID),
		Direction:         httpapi.TrustExchangeDirection(e.Direction),
		Protocol:          httpapi.TrustProtocolKind(e.Protocol),
		Status:            httpapi.TrustExchangeStatus(e.Status),
		DisclosureSummary: e.DisclosureSummary,
		PayloadSha256:     e.PayloadSHA256,
		FileName:          trustOptStr(e.FileName),
		FileSizeBytes:     fileSize,
		FileSha256:        trustOptStr(e.FileSHA256),
		PayloadPreview:    preview,
		WireEnvelopeB64:   trustOptStr(e.WireEnvelopeB64),
		ApprovedAt:        e.ApprovedAt,
		DecidedAt:         e.DecidedAt,
		CreatedAt:         e.CreatedAt,
		UpdatedAt:         e.UpdatedAt,
	}
}

func toTrustGroupRecord(g trustnet.GroupContextRecord) httpapi.TrustGroupRecord {
	members := g.MemberPeerIDs
	if members == nil {
		members = []string{}
	}
	return httpapi.TrustGroupRecord{
		Id:                      g.ID,
		Title:                   g.Title,
		Purpose:                 g.Purpose,
		MemberPeerIds:           members,
		IsolationMode:           httpapi.TrustGroupRecordIsolationMode(g.IsolationMode),
		AllowPersonalMemory:     g.AllowPersonalMemory,
		AllowLocalVault:         g.AllowLocalVault,
		AllowPersonalConnectors: g.AllowPersonalConnectors,
		Status:                  httpapi.TrustGroupStatus(g.Status),
		ExpiresAt:               g.ExpiresAt,
		ClosedAt:                g.ClosedAt,
		CreatedAt:               g.CreatedAt,
		UpdatedAt:               g.UpdatedAt,
	}
}

func toTrustGroupMessageRecord(m trustnet.GroupMessageRecord) httpapi.TrustGroupMessageRecord {
	return httpapi.TrustGroupMessageRecord{
		Id:             m.ID,
		GroupContextId: m.GroupContextID,
		SenderLabel:    m.SenderLabel,
		SenderPeerId:   trustOptStr(m.SenderPeerID),
		Body:           m.Body,
		CreatedAt:      m.CreatedAt,
	}
}
