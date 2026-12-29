package imchannel

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var (
	keyUnsafeRe    = regexp.MustCompile(`[^A-Za-z0-9._:-]+`)
	keySafeExactRe = regexp.MustCompile(`^[A-Za-z0-9._:-]+$`)
)

// txBindingStore is the minimal transactional store surface used to row-lock
// and re-verify an IM channel binding inside CreateMessage and DecideDecision
// transactions (closing TOCTOU re-pair / disconnect races).
type txBindingStore interface {
	inboundStateStore
	GetIMChannelBindingByIDForUpdate(ctx context.Context, id string) (store.ImChannelBinding, error)
}

type guardedCollaboration interface {
	CreateMessageWithTxGuard(
		ctx context.Context,
		accountID, roomID string,
		request httpapi.MessageCreateRequest,
		content collaboration.MessageContent,
		key string,
		txGuard func(context.Context, *store.Queries) error,
	) (idempotency.Result, error)
}

type txStoreGuardedCollaboration interface {
	CreateMessageWithTxStoreGuard(
		ctx context.Context,
		accountID, roomID string,
		request httpapi.MessageCreateRequest,
		content collaboration.MessageContent,
		key string,
		txGuard func(context.Context, txBindingStore) error,
	) (idempotency.Result, error)
}

type guardedDecisions interface {
	DecideDecisionWithTxGuard(
		ctx context.Context,
		accountID, decisionID string,
		command typedcard.DecisionAnswerCommand,
		txGuard func(context.Context, *store.Queries) error,
	) (typedcard.CreateResult, error)
}

type txStoreGuardedDecisions interface {
	DecideDecisionWithTxStoreGuard(
		ctx context.Context,
		accountID, decisionID string,
		command typedcard.DecisionAnswerCommand,
		txGuard func(context.Context, txBindingStore) error,
	) (typedcard.CreateResult, error)
}

// ResolveBindingAccess validates an enabled binding and returns its owner account
// ID and isolated Channel Room ID, creating the Channel Room on first upload.
func (s *Service) ResolveBindingAccess(ctx context.Context, bindingID string) (string, string, error) {
	binding, err := s.loadEnabledBinding(ctx, bindingID)
	if err != nil {
		return "", "", err
	}
	roomID, _, err := s.resolveChannelRoom(ctx, binding, true)
	if err != nil {
		return "", "", err
	}
	return binding.AccountID, roomID, nil
}

// ResolveDocumentAccess validates that bindingID is enabled AND that documentID is
// actively bound to the binding's isolated Channel Room before serving bytes.
func (s *Service) ResolveDocumentAccess(ctx context.Context, bindingID, documentID string) (string, string, error) {
	if strings.TrimSpace(documentID) == "" {
		return "", "", ErrInvalid
	}
	binding, err := s.loadEnabledBinding(ctx, bindingID)
	if err != nil {
		return "", "", err
	}
	roomID, _, err := s.resolveChannelRoom(ctx, binding, false)
	if err != nil {
		return "", "", err
	}
	bound, err := s.store.IsDocumentBoundToRoom(ctx, store.IsDocumentBoundToRoomParams{
		DocumentID: documentID,
		RoomID:     roomID,
	})
	if err != nil {
		return "", "", err
	}
	if !bound {
		return "", "", ErrNotFound
	}
	return binding.AccountID, roomID, nil
}

// allowsLegacyFirstInboundOwnerBind reports whether provider is permitted to
// auto-pin remote_user_id on its first inbound message when no owner has been
// stored yet. This exception is strictly narrowed to the upstream WeChat
// ClawBot QR flow where iLink does not return an immutable owner ID during QR
// login. Telegram and all future multi-channel providers MUST bind an owner
// via explicit pairing-code claiming and MUST NEVER auto-bind on inbound.
func allowsLegacyFirstInboundOwnerBind(provider string) bool {
	return provider == "wechat" && !ProviderRequiresPairingCode(provider)
}

// IngestInbound validates the bound sender and posts an inbound IM message into
// the Human's isolated Channel Room.
func (s *Service) IngestInbound(ctx context.Context, bindingID string, input InboundInput) (InboundResult, error) {
	text := strings.TrimSpace(input.Text)
	sender := strings.TrimSpace(input.SenderExternalID)
	if (text == "" && len(input.AttachmentUploadIDs) == 0) || strings.TrimSpace(input.ExternalID) == "" || sender == "" {
		return InboundResult{}, ErrInvalid
	}
	binding, err := s.loadEnabledBinding(ctx, bindingID)
	if err != nil {
		return InboundResult{}, err
	}
	expected := expectedRemoteUserID(binding)
	if expected == "" && !allowsLegacyFirstInboundOwnerBind(binding.Provider) {
		return InboundResult{}, ErrForbidden
	}
	if expected != "" && sender != expected {
		return InboundResult{}, ErrForbidden
	}
	if expected == "" && allowsLegacyFirstInboundOwnerBind(binding.Provider) {
		if rawRemote, hasRemote := input.AdapterStatePatch["remote_user_id"]; hasRemote && rawRemote != nil {
			strRemote, ok := rawRemote.(string)
			if !ok {
				return InboundResult{}, ErrInvalid
			}
			if trimmedRemote := strings.TrimSpace(strRemote); trimmedRemote != "" && trimmedRemote != sender {
				return InboundResult{}, ErrForbidden
			}
		}
	}
	roomID, _, err := s.resolveChannelRoom(ctx, binding, true)
	if errors.Is(err, ErrNotFound) {
		return InboundResult{Accepted: false, Kind: "no_another_me"}, nil
	}
	if err != nil {
		return InboundResult{}, err
	}

	segments := []httpapi.MessageSegment{}
	if text != "" {
		var textSeg httpapi.MessageSegment
		if err := textSeg.FromTextSegment(httpapi.TextSegment{Type: "text", Content: text}); err != nil {
			return InboundResult{}, ErrInvalid
		}
		segments = append(segments, textSeg)
	}
	req := httpapi.MessageCreateRequest{
		RawMessage: text,
		Segments:   segments,
	}
	if len(input.AttachmentUploadIDs) > 0 {
		ids := append([]string(nil), input.AttachmentUploadIDs...)
		req.AttachmentUploadIds = &ids
	}
	if contextIDs := dedupeTrimmed(input.ContextMessageIDs); len(contextIDs) > 0 {
		req.ContextMessageIds = &contextIDs
	}
	content, err := collaboration.NormalizeMessageCreateRequest(req)
	if err != nil && req.ContextMessageIds != nil {
		req.ContextMessageIds = nil
		content, err = collaboration.NormalizeMessageCreateRequest(req)
	}
	if err != nil {
		return InboundResult{}, ErrInvalid
	}
	var key string
	if collaboration.IsPluginChannel(binding.Provider) {
		// A local session is sealed once per pairing. Pause/resume rotates the
		// binding ID but preserves that seal and the delivery cursor.
		scope := sha256.Sum256(binding.SealedCredentials)
		key = buildInboundIdempotencyKey(binding.Provider, string(scope[:])+"\x00"+input.ExternalID)
	} else {
		botID := stringField(decodeObjectJSON(binding.ConfigJson), "bot_id")
		key = buildScopedInboundIdempotencyKey(binding.Provider, botID, input.ExternalID)
	}

	mergedInTx := false
	txGuard := func(txCtx context.Context, q txBindingStore) error {
		if err := s.verifyAndMergeInboundInTx(txCtx, q, binding.ID, binding.AccountID, sender, input.AdapterStatePatch); err != nil {
			return err
		}
		mergedInTx = true
		return nil
	}
	createMsg := func(callReq httpapi.MessageCreateRequest, callContent collaboration.MessageContent) (idempotency.Result, error) {
		mergedInTx = false
		switch c := s.collab.(type) {
		case guardedCollaboration:
			return c.CreateMessageWithTxGuard(ctx, binding.AccountID, roomID, callReq, callContent, key, func(txCtx context.Context, queries *store.Queries) error {
				return txGuard(txCtx, queries)
			})
		case txStoreGuardedCollaboration:
			return c.CreateMessageWithTxStoreGuard(ctx, binding.AccountID, roomID, callReq, callContent, key, txGuard)
		default:
			return s.collab.CreateMessage(ctx, binding.AccountID, roomID, callReq, callContent, key)
		}
	}

	created, err := createMsg(req, content)
	if errors.Is(err, collaboration.ErrInvalidMessageContext) && req.ContextMessageIds != nil {
		req.ContextMessageIds = nil
		if fallbackContent, normErr := collaboration.NormalizeMessageCreateRequest(req); normErr == nil {
			created, err = createMsg(req, fallbackContent)
		}
	}
	if err != nil {
		return InboundResult{}, s.mapCreateMessageError(binding.ID, key, err)
	}
	if !mergedInTx {
		patchBytes, patchErr := buildInboundAdapterStatePatch(binding.Provider, input.AdapterStatePatch, expected, sender)
		if patchErr != nil {
			return InboundResult{}, patchErr
		}
		if err := s.store.MergeIMChannelAdapterState(ctx, store.MergeIMChannelAdapterStateParams{
			ID:                binding.ID,
			AdapterStatePatch: patchBytes,
		}); err != nil {
			return InboundResult{}, err
		}
	}
	return InboundResult{
		Accepted:  true,
		Kind:      "message",
		RoomID:    roomID,
		MessageID: extractCreatedMessageID(created.Body),
	}, nil
}

func (s *Service) verifyAndMergeInboundInTx(
	ctx context.Context,
	q txBindingStore,
	bindingID, expectedAccountID, sender string,
	rawPatch map[string]any,
) error {
	if strings.TrimSpace(sender) == "" {
		return ErrForbidden
	}
	locked, err := q.GetIMChannelBindingByIDForUpdate(ctx, bindingID)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if !locked.Enabled || locked.ID != bindingID || locked.AccountID != expectedAccountID {
		return ErrNotFound
	}
	lockedExpected := expectedRemoteUserID(locked)
	if lockedExpected == "" && !allowsLegacyFirstInboundOwnerBind(locked.Provider) {
		return ErrForbidden
	}
	if lockedExpected != "" && sender != lockedExpected {
		return ErrForbidden
	}
	if lockedExpected == "" && allowsLegacyFirstInboundOwnerBind(locked.Provider) {
		// Upstream WeChat QR compatibility exception only: reject any
		// conflicting remote_user_id patch before pinning the first sender.
		if rawRemote, hasRemote := rawPatch["remote_user_id"]; hasRemote && rawRemote != nil {
			strRemote, ok := rawRemote.(string)
			if !ok {
				return ErrInvalid
			}
			if trimmedRemote := strings.TrimSpace(strRemote); trimmedRemote != "" && trimmedRemote != sender {
				return ErrForbidden
			}
		}
	}
	patchBytes, err := buildInboundAdapterStatePatch(locked.Provider, rawPatch, lockedExpected, sender)
	if err != nil {
		return err
	}
	return q.MergeIMChannelAdapterState(ctx, store.MergeIMChannelAdapterStateParams{
		ID:                locked.ID,
		AdapterStatePatch: patchBytes,
	})
}

func buildInboundAdapterStatePatch(provider string, rawPatch map[string]any, expected, sender string) ([]byte, error) {
	allowFirstBind := expected == "" && allowsLegacyFirstInboundOwnerBind(provider)
	sanitized := sanitizeAdapterStatePatch(rawPatch, !allowFirstBind)
	if allowFirstBind {
		// Upstream WeChat ClawBot QR compatibility exception: pin owner on first
		// inbound message. Telegram and all other providers never enter this branch.
		merged := make(map[string]any, len(sanitized)+1)
		for k, v := range sanitized {
			merged[k] = v
		}
		merged["remote_user_id"] = sender
		sanitized = merged
	}
	if len(sanitized) == 0 {
		return nil, nil
	}
	return json.Marshal(sanitized)
}

func (s *Service) mapCreateMessageError(bindingID, key string, err error) error {
	switch {
	case errors.Is(err, ErrForbidden), errors.Is(err, ErrNotFound), errors.Is(err, ErrInvalid):
		return err
	case errors.Is(err, pgx.ErrNoRows):
		return ErrNotFound
	case errors.Is(err, idempotency.ErrConflict):
		s.logger.Warn("imchannel.inbound_idempotency_conflict", "binding_id", bindingID, "idempotency_key", key)
		return errors.Join(ErrConflict, idempotency.ErrConflict)
	case errors.Is(err, collaboration.ErrDirectRoomPeerInactive),
		errors.Is(err, collaboration.ErrAttachmentUploadUnavailable):
		return ErrConflict
	case errors.Is(err, collaboration.ErrRoomParticipationLeft):
		return ErrForbidden
	case errors.Is(err, collaboration.ErrInvalidMention),
		errors.Is(err, collaboration.ErrInvalidMessageSkill),
		errors.Is(err, collaboration.ErrInvalidMessageContext),
		errors.Is(err, collaboration.ErrInvalidDocumentReference),
		errors.Is(err, collaboration.ErrInvalidMessageAttachment):
		return ErrInvalid
	default:
		return err
	}
}

// CheckDecisionOpen reports whether decisionID belongs to bindingID's Channel Room and is still open.
func (s *Service) CheckDecisionOpen(ctx context.Context, bindingID, decisionID string) (bool, error) {
	if strings.TrimSpace(bindingID) == "" || strings.TrimSpace(decisionID) == "" ||
		hasInvalidIMString(bindingID) || hasInvalidIMString(decisionID) {
		return false, ErrInvalid
	}
	binding, err := s.loadEnabledBinding(ctx, bindingID)
	if err != nil {
		return false, err
	}
	roomID, _, err := s.resolveChannelRoom(ctx, binding, false)
	if err != nil {
		return false, err
	}
	state, err := s.store.GetIMChannelDecisionState(ctx, decisionID)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && state.RoomID != roomID) {
		return false, ErrNotFound
	}
	if err != nil {
		return false, err
	}
	return state.Open, nil
}

// DecideCard validates that decisionID belongs to bindingID's Channel Room, locks and
// re-verifies the binding row inside the decision transaction, submits the answer/approval
// through TeamHub's decision engine, and clears the matching pending card.
func (s *Service) DecideCard(ctx context.Context, bindingID, decisionID, senderExternalID string, cmd typedcard.DecisionAnswerCommand) error {
	if s.decisions == nil {
		return ErrUnavailable
	}
	if strings.TrimSpace(bindingID) == "" || strings.TrimSpace(decisionID) == "" ||
		hasInvalidIMString(bindingID) || hasInvalidIMString(decisionID) || hasInvalidIMString(senderExternalID) {
		return ErrInvalid
	}
	sender := strings.TrimSpace(senderExternalID)
	if sender == "" {
		return ErrForbidden
	}
	binding, err := s.loadEnabledBinding(ctx, bindingID)
	if err != nil {
		return err
	}
	expected := expectedRemoteUserID(binding)
	if expected == "" || sender != expected {
		return ErrForbidden
	}
	roomID, _, err := s.resolveChannelRoom(ctx, binding, false)
	if err != nil {
		return err
	}
	cmd.ViaIMChannel = true
	return s.submitGuardedDecision(ctx, binding, roomID, decisionID, expected, sender, true, cmd)
}

func (s *Service) submitGuardedDecision(
	ctx context.Context,
	binding store.ImChannelBinding,
	roomID, decisionID, expectedSender, sender string,
	verifySender bool,
	cmd typedcard.DecisionAnswerCommand,
) error {
	state, err := s.store.GetIMChannelDecisionState(ctx, decisionID)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && state.RoomID != roomID) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	txGuard := func(txCtx context.Context, q txBindingStore) error {
		locked, lockErr := q.GetIMChannelBindingByIDForUpdate(txCtx, binding.ID)
		if errors.Is(lockErr, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if lockErr != nil {
			return lockErr
		}
		if !locked.Enabled || locked.ID != binding.ID || locked.AccountID != binding.AccountID {
			return ErrNotFound
		}
		if verifySender {
			lockedExpected := strings.TrimSpace(expectedRemoteUserID(locked))
			if lockedExpected == "" || subtle.ConstantTimeCompare([]byte(lockedExpected), []byte(sender)) != 1 || lockedExpected != expectedSender {
				return ErrForbidden
			}
		}
		txState, stateErr := q.GetIMChannelDecisionState(txCtx, decisionID)
		if errors.Is(stateErr, pgx.ErrNoRows) || (stateErr == nil && txState.RoomID != roomID) {
			return ErrNotFound
		}
		return stateErr
	}

	switch d := s.decisions.(type) {
	case guardedDecisions:
		_, err = d.DecideDecisionWithTxGuard(ctx, binding.AccountID, decisionID, cmd, func(txCtx context.Context, queries *store.Queries) error {
			return txGuard(txCtx, queries)
		})
	case txStoreGuardedDecisions:
		_, err = d.DecideDecisionWithTxStoreGuard(ctx, binding.AccountID, decisionID, cmd, txGuard)
	default:
		_, err = s.decisions.DecideDecision(ctx, binding.AccountID, decisionID, cmd)
	}
	switch {
	case err == nil:
		s.clearDecisionPendingCard(ctx, binding.ID, decisionID)
		return nil
	case errors.Is(err, ErrForbidden), errors.Is(err, ErrNotFound), errors.Is(err, ErrInvalid):
		return err
	case errors.Is(err, typedcard.ErrConflict), errors.Is(err, typedcard.ErrPayloadDigestMismatch):
		s.clearDecisionPendingCard(ctx, binding.ID, decisionID)
		return ErrDecisionConflict
	case errors.Is(err, typedcard.ErrNotFound):
		s.clearDecisionPendingCard(ctx, binding.ID, decisionID)
		return ErrNotFound
	case errors.Is(err, typedcard.ErrForbidden):
		return ErrForbidden
	case errors.Is(err, typedcard.ErrInvalid):
		return ErrInvalid
	default:
		return err
	}
}

// ListRecentMessages reads recent messages in bindingID's Channel Room so Node Services
// can resolve quoted replies using the shared channel-bridge matcher.
func (s *Service) ListRecentMessages(ctx context.Context, bindingID string, limit int) ([]RecentMessage, error) {
	if limit <= 0 || limit > 50 {
		limit = 50
	}
	binding, err := s.loadEnabledBinding(ctx, bindingID)
	if err != nil {
		return nil, err
	}
	roomID, _, err := s.resolveChannelRoom(ctx, binding, false)
	if err != nil {
		return nil, err
	}
	page, err := s.collab.ListMessages(ctx, binding.AccountID, roomID, collaboration.Page{Limit: int32(limit)}, nil)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	items := make([]RecentMessage, 0, len(page.Items))
	for _, msg := range page.Items {
		atts := make([]string, 0, len(msg.Attachments))
		for _, att := range msg.Attachments {
			if name := strings.TrimSpace(att.Filename); name != "" {
				atts = append(atts, name)
			}
		}
		items = append(items, RecentMessage{
			ID:                  msg.Id,
			RawMessage:          msg.RawMessage,
			AttachmentFilenames: atts,
		})
	}
	return items, nil
}

func expectedRemoteUserID(binding store.ImChannelBinding) string {
	cfg := decodeObjectJSON(binding.ConfigJson)
	if v, ok := cfg["remote_user_id"].(string); ok && strings.TrimSpace(v) != "" {
		return strings.TrimSpace(v)
	}
	state := decodeObjectJSON(binding.AdapterStateJson)
	if v, ok := state["remote_user_id"].(string); ok && strings.TrimSpace(v) != "" {
		return strings.TrimSpace(v)
	}
	return ""
}

func dedupeTrimmed(values []string) []string {
	if len(values) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(values))
	out := make([]string, 0, len(values))
	for _, raw := range values {
		id := strings.TrimSpace(raw)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	return out
}

func extractCreatedMessageID(body []byte) string {
	if len(body) == 0 {
		return ""
	}
	var payload struct {
		ID string `json:"id"`
	}
	if json.Unmarshal(body, &payload) != nil {
		return ""
	}
	return strings.TrimSpace(payload.ID)
}

func buildInboundIdempotencyKey(provider, externalID string) string {
	return buildScopedInboundIdempotencyKey(provider, "", externalID)
}

func buildScopedInboundIdempotencyKey(provider, botID, externalID string) string {
	scopedExternalID := strings.TrimSpace(externalID)
	cleanBotID := strings.TrimSpace(botID)
	// Namespace non-WeChat external IDs by verified bot_id so swapping bots while
	// reusing the same Channel Room never collides on reset message_id sequences.
	if provider != "wechat" && cleanBotID != "" && !strings.HasPrefix(scopedExternalID, cleanBotID+":") {
		scopedExternalID = cleanBotID + ":" + scopedExternalID
	}
	safeProvider := strings.TrimLeft(keyUnsafeRe.ReplaceAllString(provider, "-"), "-._:")
	if len(safeProvider) > 32 {
		safeProvider = safeProvider[:32]
	}
	if safeProvider == "" {
		safeProvider = "im"
	}
	providerExact := len(provider) > 0 && len(provider) <= 32 && keySafeExactRe.MatchString(provider) && provider == safeProvider
	if providerExact && scopedExternalID != "" && keySafeExactRe.MatchString(scopedExternalID) && !strings.HasPrefix(scopedExternalID, "h:") {
		plain := "im:" + safeProvider + ":" + scopedExternalID
		if len(plain) >= 8 && len(plain) <= 128 {
			return plain
		}
	}
	sum := sha256.Sum256([]byte(provider + "\x00" + scopedExternalID))
	digest := hex.EncodeToString(sum[:16])
	return "im:" + safeProvider + ":h:" + digest
}
