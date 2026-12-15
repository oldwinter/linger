package reminder

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// DeliverExternalResult executes a single terminal attempt of Stage-2
// verification, exclusive provenance checks, Air-Gapped Mode blocking, secret
// redaction, crash-safe dispatch, and atomic receipt persistence.
func (s *Service) DeliverExternalResult(ctx context.Context, tenantID, routineID, routineRunID string) error {
	return s.DeliverExternalResultWithAttempt(ctx, tenantID, routineID, routineRunID, 1, 1)
}

// DeliverExternalResultWithAttempt runs one River worker attempt with full
// atomic state synchronization, Run-level snapshot enforcement, exclusive
// Local Run provenance checks, crash-safe dispatching state, and structured
// error sanitization.
func (s *Service) DeliverExternalResultWithAttempt(
	ctx context.Context,
	tenantID, routineID, routineRunID string,
	attempt, maxAttempts int,
) error {
	if s == nil || s.pool == nil {
		return nil
	}
	if attempt < 1 {
		attempt = 1
	}
	if maxAttempts < 1 {
		maxAttempts = 1
	}

	recordOutcomeInTx := func(
		txQueries *store.Queries,
		delivery store.RoutineExternalDelivery,
		provider, workspaceID, channelID, extMsgID, botActorID, status, detail string,
	) error {
		safeDetail := truncateExternalDetail(redactRunTextSecrets(detail))
		if provider == "" {
			provider = delivery.Provider
		}
		if _, uerr := txQueries.UpdateRoutineExternalDeliveryOutcome(ctx, store.UpdateRoutineExternalDeliveryOutcomeParams{
			ID:                delivery.ID,
			TenantID:          tenantID,
			Provider:          provider,
			WorkspaceID:       workspaceID,
			ExternalChannelID: channelID,
			ExternalMessageID: extMsgID,
			BotActorID:        botActorID,
			Status:            status,
			ErrorDetail:       safeDetail,
		}); uerr != nil {
			return uerr
		}
		return txQueries.UpdateRoutineRunExternalDeliveryStatus(ctx, store.UpdateRoutineRunExternalDeliveryStatusParams{
			ID:                     routineRunID,
			TenantID:               tenantID,
			ExternalDeliveryStatus: status,
			ExternalDeliveryDetail: safeDetail,
		})
	}

	recordOutcomeAtomic := func(
		delivery store.RoutineExternalDelivery,
		provider, workspaceID, channelID, extMsgID, botActorID, status, detail string,
	) error {
		tx, err := s.pool.Begin(ctx)
		if err != nil {
			return err
		}
		defer func() { _ = tx.Rollback(ctx) }()
		txQueries := store.New(tx)
		locked, err := txQueries.LockRoutineExternalDeliveryByRunID(ctx, store.LockRoutineExternalDeliveryByRunIDParams{
			RoutineRunID: routineRunID,
			TenantID:     tenantID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if err := recordOutcomeInTx(txQueries, locked, provider, workspaceID, channelID, extMsgID, botActorID, status, detail); err != nil {
			return err
		}
		return tx.Commit(ctx)
	}

	dispatcher, ledger := s.getExternalDeliveryDeps()

	// Phase A: lock delivery row, verify Run snapshot, verify routine config did
	// not drift, verify exact Stage-2 route/grant/revision, verify exclusive
	// Local Run provenance, check Air-Gapped Mode, and either deliver atomically
	// (im_channel), handle prior crash ("dispatching"), or transition to
	// "dispatching" BEFORE any outbound HTTP request.
	var (
		delivery          store.RoutineExternalDelivery
		route             ExternalDeliveryRoute
		ownerAccountID    string
		summaryText       string
		needsReconcile    bool
		readyForHTTP      bool
		phaseAPermanentEr error
	)

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	txQueries := store.New(tx)

	delivery, err = txQueries.LockRoutineExternalDeliveryByRunID(ctx, store.LockRoutineExternalDeliveryByRunIDParams{
		RoutineRunID: routineRunID,
		TenantID:     tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	switch delivery.Status {
	case ExternalDeliveryDelivered, ExternalDeliveryBlockedAirgap, ExternalDeliveryBlockedForbidden, ExternalDeliveryFailed:
		return nil
	}

	run, err := txQueries.GetRoutineRunByID(ctx, store.GetRoutineRunByIDParams{
		ID:       routineRunID,
		TenantID: tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		if rerr := recordOutcomeInTx(txQueries, delivery, delivery.Provider, delivery.WorkspaceID, delivery.ExternalChannelID, "", "", ExternalDeliveryBlockedForbidden, "routine run no longer exists"); rerr != nil {
			return rerr
		}
		return tx.Commit(ctx)
	}
	if err != nil {
		return err
	}

	// Verify Run-level snapshot integrity.
	if run.ResultsToMode != delivery.DeliveryMode ||
		!run.ResultsToTarget.Valid || run.ResultsToTarget.String != delivery.TargetRef ||
		!run.ResultsToOwnerActorID.Valid || run.ResultsToOwnerActorID.String != delivery.OwnerActorID ||
		!sameJSONObjectBytes(run.ResultsToBindingSnapshot, delivery.BindingSnapshot) {
		if rerr := recordOutcomeInTx(txQueries, delivery, delivery.Provider, delivery.WorkspaceID, delivery.ExternalChannelID, "", "", ExternalDeliveryBlockedForbidden, "routine run external delivery snapshot mismatch"); rerr != nil {
			return rerr
		}
		return tx.Commit(ctx)
	}
	snap, snapErr := parseBindingSnapshot(delivery.BindingSnapshot)
	if snapErr != nil {
		if rerr := recordOutcomeInTx(txQueries, delivery, delivery.Provider, delivery.WorkspaceID, delivery.ExternalChannelID, "", "", ExternalDeliveryBlockedForbidden, "routine run binding snapshot is invalid"); rerr != nil {
			return rerr
		}
		return tx.Commit(ctx)
	}

	// Verify the parent Routine still exists and its external target/owner/binding
	// was not changed or revoked before dispatch.
	routine, err := txQueries.GetRoomReminderByID(ctx, store.GetRoomReminderByIDParams{
		ID:       routineID,
		TenantID: tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		if rerr := recordOutcomeInTx(txQueries, delivery, snap.Provider, snap.WorkspaceID, snap.ExternalChannelID, "", "", ExternalDeliveryBlockedForbidden, "routine no longer exists"); rerr != nil {
			return rerr
		}
		return tx.Commit(ctx)
	}
	if err != nil {
		return err
	}
	if routine.ResultsToMode != run.ResultsToMode ||
		!routine.ResultsToTarget.Valid || routine.ResultsToTarget.String != run.ResultsToTarget.String ||
		!routine.ResultsToOwnerActorID.Valid || routine.ResultsToOwnerActorID.String != run.ResultsToOwnerActorID.String ||
		!sameJSONObjectBytes(routine.ResultsToBindingSnapshot, run.ResultsToBindingSnapshot) {
		if rerr := recordOutcomeInTx(txQueries, delivery, snap.Provider, snap.WorkspaceID, snap.ExternalChannelID, "", "", ExternalDeliveryBlockedForbidden, "routine external delivery target, owner, or binding changed before dispatch"); rerr != nil {
			return rerr
		}
		return tx.Commit(ctx)
	}

	// Stage-2 exact binding + workspace + grant + revision re-verification.
	route, verifyErr := VerifyBoundExternalDeliveryRouteTx(ctx, txQueries, tenantID, delivery.OwnerActorID, delivery.DeliveryMode, delivery.TargetRef, snap)
	if verifyErr != nil {
		if errors.Is(verifyErr, ErrExternalDeliveryForbidden) || errors.Is(verifyErr, ErrExternalDeliveryInvalid) || errors.Is(verifyErr, ErrOrchestrationModeInvalid) {
			if rerr := recordOutcomeInTx(txQueries, delivery, snap.Provider, snap.WorkspaceID, snap.ExternalChannelID, "", "", ExternalDeliveryBlockedForbidden, "pinned external channel, workspace, or Linear grant is no longer active for routine owner"); rerr != nil {
				return rerr
			}
			return tx.Commit(ctx)
		}
		return verifyErr
	}
	route.IdempotencyKey = delivery.IdempotencyKey

	// P1-2: Verify exclusive single-run provenance on the linked Local Run before
	// reading terminal output. Never leak shared or unattributed Room drafts.
	extractedBody, provErr := verifyAndExtractExternalDeliveryBodyTx(ctx, txQueries, tenantID, routine.Name, run)
	if provErr != nil {
		if errors.Is(provErr, ErrExternalDeliveryForbidden) {
			if rerr := recordOutcomeInTx(txQueries, delivery, route.Provider, route.WorkspaceID, route.ExternalChannelID, "", route.BotActorID, ExternalDeliveryBlockedForbidden, "external delivery blocked: local run output provenance is not exclusively owned by this routine run"); rerr != nil {
				return rerr
			}
			return tx.Commit(ctx)
		}
		return provErr
	}
	summaryText = extractedBody

	ownerAccountID, _ = txQueries.GetOwnerAccountIDByActor(ctx, store.GetOwnerAccountIDByActorParams{
		ActorID:  delivery.OwnerActorID,
		TenantID: tenantID,
	})

	// Air-Gapped Mode hard block: 0 outbound bytes, logged to Network Activity ledger.
	if airgap.Enabled() {
		targetHost := "slack.com"
		if route.Provider == "linear" {
			targetHost = "api.linear.app"
		}
		airgap.RecordBlocked(ledger, networkactivity.Scope{Owner: strings.TrimSpace(ownerAccountID)}, networkactivity.SourceSync, "routine_external_delivery", targetHost)
		if rerr := recordOutcomeInTx(txQueries, delivery, route.Provider, route.WorkspaceID, route.ExternalChannelID, "", route.BotActorID, ExternalDeliveryBlockedAirgap, "outbound external delivery blocked by Air-Gapped Mode"); rerr != nil {
			return rerr
		}
		return tx.Commit(ctx)
	}

	// IM channel delivery posts directly inside this exact transaction so both
	// the outbound message and both delivery status tables commit atomically.
	if route.Provider == "im_channel" {
		msgID, imErr := deliverToIMChannelRoomTx(ctx, txQueries, routine, route.OutboundRoomID, summaryText)
		if imErr != nil {
			_ = tx.Rollback(ctx)
			code, safeDetail, permanent, _ := classifyExternalDeliveryError(imErr)
			if permanent || attempt >= maxAttempts {
				if rerr := recordOutcomeAtomic(delivery, route.Provider, route.WorkspaceID, route.ExternalChannelID, "", "", ExternalDeliveryFailed, safeDetail); rerr != nil {
					return rerr
				}
			}
			return &classifiedDeliveryError{code: code, permanent: permanent}
		}
		safeTarget := SanitizeExternalDeliveryTarget(delivery.TargetRef)
		if rerr := recordOutcomeInTx(txQueries, delivery, route.Provider, route.WorkspaceID, route.ExternalChannelID, msgID, routine.CreatedByActorID, ExternalDeliveryDelivered, "delivered to "+safeTarget); rerr != nil {
			return rerr
		}
		return tx.Commit(ctx)
	}

	if dispatcher == nil {
		if rerr := recordOutcomeInTx(txQueries, delivery, route.Provider, route.WorkspaceID, route.ExternalChannelID, "", route.BotActorID, ExternalDeliveryFailed, "external delivery failed (dispatcher_unavailable)"); rerr != nil {
			return rerr
		}
		if cerr := tx.Commit(ctx); cerr != nil {
			return cerr
		}
		return &classifiedDeliveryError{code: "dispatcher_unavailable", permanent: true}
	}

	if delivery.Status == ExternalDeliveryDispatching {
		// Previous attempt crashed or ended with uncertain outcome after send
		// started. Release row lock before reconciling against remote provider.
		needsReconcile = true
		_ = tx.Rollback(ctx)
	} else {
		// Commit "dispatching" BEFORE outbound HTTP I/O so any crash after send
		// is detected on the next attempt and never blindly re-sends duplicates.
		updated, merr := txQueries.MarkRoutineExternalDeliveryDispatching(ctx, store.MarkRoutineExternalDeliveryDispatchingParams{
			ID:                delivery.ID,
			TenantID:          tenantID,
			Provider:          route.Provider,
			WorkspaceID:       route.WorkspaceID,
			ExternalChannelID: route.ExternalChannelID,
			BotActorID:        route.BotActorID,
		})
		if errors.Is(merr, pgx.ErrNoRows) {
			return nil
		}
		if merr != nil {
			return merr
		}
		delivery = updated
		if cerr := tx.Commit(ctx); cerr != nil {
			return cerr
		}
		readyForHTTP = true
	}

	if needsReconcile {
		reconciler, canReconcile := dispatcher.(ExternalDeliveryReconciler)
		if canReconcile {
			callCtx := ctx
			if ledger != nil {
				callCtx = ledger.WithScope(ctx, networkactivity.Scope{Owner: strings.TrimSpace(ownerAccountID)}, nil)
			}
			receipt, found, confirmedNotSent, recErr := reconciler.ReconcileExternalDelivery(callCtx, tenantID, strings.TrimSpace(ownerAccountID), route, delivery.IdempotencyKey)
			if recErr == nil && found {
				botID := strings.TrimSpace(receipt.BotActorID)
				if botID == "" {
					botID = route.BotActorID
				}
				safeTarget := SanitizeExternalDeliveryTarget(delivery.TargetRef)
				return recordOutcomeAtomic(delivery, route.Provider, route.WorkspaceID, route.ExternalChannelID, strings.TrimSpace(receipt.ExternalMessageID), botID, ExternalDeliveryDelivered, "delivered to "+safeTarget)
			}
			if recErr == nil && confirmedNotSent {
				// Provider confirmed the prior attempt was never persisted; safe
				// to re-arm dispatching for one fresh send.
				rtx, rerr := s.pool.Begin(ctx)
				if rerr != nil {
					return rerr
				}
				defer func() { _ = rtx.Rollback(ctx) }()
				rq := store.New(rtx)
				locked, lerr := rq.LockRoutineExternalDeliveryByRunID(ctx, store.LockRoutineExternalDeliveryByRunIDParams{
					RoutineRunID: routineRunID,
					TenantID:     tenantID,
				})
				if errors.Is(lerr, pgx.ErrNoRows) || lerr != nil {
					return lerr
				}
				if locked.Status != ExternalDeliveryDispatching {
					return nil
				}
				if _, resetErr := rq.ResetRoutineExternalDeliveryPending(ctx, store.ResetRoutineExternalDeliveryPendingParams{
					ID:          locked.ID,
					TenantID:    tenantID,
					ErrorDetail: "",
				}); resetErr != nil {
					return resetErr
				}
				updated, merr := rq.MarkRoutineExternalDeliveryDispatching(ctx, store.MarkRoutineExternalDeliveryDispatchingParams{
					ID:                locked.ID,
					TenantID:          tenantID,
					Provider:          route.Provider,
					WorkspaceID:       route.WorkspaceID,
					ExternalChannelID: route.ExternalChannelID,
					BotActorID:        route.BotActorID,
				})
				if merr != nil {
					return merr
				}
				delivery = updated
				if cerr := rtx.Commit(ctx); cerr != nil {
					return cerr
				}
				readyForHTTP = true
			}
		}
		if !readyForHTTP {
			// Ambiguous post-send outcome with no confirmation of non-delivery:
			// fail closed without resending duplicates.
			if rerr := recordOutcomeAtomic(delivery, route.Provider, route.WorkspaceID, route.ExternalChannelID, "", route.BotActorID, ExternalDeliveryFailed, "external delivery failed (ambiguous_dispatch_outcome): previous attempt outcome uncertain; duplicate resend prevented"); rerr != nil {
				return rerr
			}
			return &classifiedDeliveryError{code: "ambiguous_dispatch_outcome", permanent: true}
		}
	}

	if phaseAPermanentEr != nil {
		return phaseAPermanentEr
	}
	if !readyForHTTP {
		return nil
	}

	// Phase B: Outbound HTTP send (outside DB transaction).
	callCtx := ctx
	if ledger != nil {
		callCtx = ledger.WithScope(ctx, networkactivity.Scope{Owner: strings.TrimSpace(ownerAccountID)}, nil)
	}
	var (
		receipt ExternalDeliveryReceipt
		sendErr error
	)
	switch delivery.DeliveryMode {
	case ResultsToExternalChannel:
		receipt, sendErr = dispatcher.DeliverToExternalChannel(callCtx, tenantID, strings.TrimSpace(ownerAccountID), route, summaryText)
	case ResultsToLinearIssue:
		receipt, sendErr = dispatcher.DeliverToLinearIssue(callCtx, tenantID, strings.TrimSpace(ownerAccountID), route, route.ExternalChannelID, summaryText)
	default:
		sendErr = ErrOrchestrationModeInvalid
	}

	// Phase C: Atomic outcome persistence across routine_external_deliveries + routine_runs.
	if sendErr != nil {
		if errors.Is(sendErr, airgap.ErrBlocked) {
			return recordOutcomeAtomic(delivery, route.Provider, route.WorkspaceID, route.ExternalChannelID, "", route.BotActorID, ExternalDeliveryBlockedAirgap, "outbound external delivery blocked by Air-Gapped Mode")
		}
		code, safeDetail, permanent, definiteNotSent := classifyExternalDeliveryError(sendErr)
		if permanent || attempt >= maxAttempts {
			if rerr := recordOutcomeAtomic(delivery, route.Provider, route.WorkspaceID, route.ExternalChannelID, "", route.BotActorID, ExternalDeliveryFailed, safeDetail); rerr != nil {
				return rerr
			}
			return &classifiedDeliveryError{code: code, permanent: permanent}
		}
		if definiteNotSent {
			// Definite provider rejection before send (e.g. HTTP 429 rate-limit):
			// safe to reset back to pending for a clean River retry.
			rtx, rerr := s.pool.Begin(ctx)
			if rerr == nil {
				rq := store.New(rtx)
				_, _ = rq.ResetRoutineExternalDeliveryPending(ctx, store.ResetRoutineExternalDeliveryPendingParams{
					ID:          delivery.ID,
					TenantID:    tenantID,
					ErrorDetail: truncateExternalDetail(safeDetail),
				})
				_ = rtx.Commit(ctx)
			}
		}
		// For uncertain errors (timeout/network/5xx), keep status='dispatching'
		// so the next attempt reconciles or fails closed without duplicating.
		return &classifiedDeliveryError{code: code, permanent: false}
	}

	botID := strings.TrimSpace(receipt.BotActorID)
	if botID == "" {
		botID = route.BotActorID
	}
	safeTarget := SanitizeExternalDeliveryTarget(delivery.TargetRef)
	return recordOutcomeAtomic(delivery, route.Provider, route.WorkspaceID, route.ExternalChannelID, strings.TrimSpace(receipt.ExternalMessageID), botID, ExternalDeliveryDelivered, "delivered to "+safeTarget)
}

func classifyExternalDeliveryError(err error) (code string, safeDetail string, permanent bool, definiteNotSent bool) {
	if err == nil {
		return "", "", false, false
	}
	var classified *classifiedDeliveryError
	if errors.As(err, &classified) {
		return classified.code, "external delivery failed (" + classified.code + ")", classified.permanent, false
	}
	if errors.Is(err, airgap.ErrBlocked) {
		return "airgap_blocked", "outbound external delivery blocked by Air-Gapped Mode", true, true
	}
	if errors.Is(err, ErrExternalDeliveryForbidden) {
		return "delivery_forbidden", "external delivery failed (delivery_forbidden)", true, true
	}
	if errors.Is(err, ErrExternalDeliveryInvalid) || errors.Is(err, ErrOrchestrationModeInvalid) {
		return "invalid_delivery_target", "external delivery failed (invalid_delivery_target)", true, true
	}
	if composio.IsLinearPermissionError(err) || composio.IsWebhookPermissionError(err) {
		return "provider_permission_denied", "external delivery failed (provider_permission_denied)", true, true
	}
	if composio.IsLinearNotFoundError(err) {
		return "provider_target_not_found", "external delivery failed (provider_target_not_found)", true, true
	}
	var slackAccess *composio.SlackAccessError
	if errors.As(err, &slackAccess) {
		return "provider_permission_denied", "external delivery failed (provider_permission_denied)", true, true
	}
	var rateErr *composio.RateLimitError
	if errors.As(err, &rateErr) {
		return "provider_rate_limited", "external delivery failed (provider_rate_limited)", false, true
	}
	var slackAPIErr *composio.SlackAPIError
	if errors.As(err, &slackAPIErr) {
		code = "slack_api_error"
		if slackAPIErr.Code != "" {
			code = "slack_" + strings.ToLower(slackAPIErr.Code)
		}
		return code, "external delivery failed (" + code + ")", true, true
	}
	var gqlErr *composio.LinearGraphQLError
	if errors.As(err, &gqlErr) {
		if strings.EqualFold(gqlErr.Code, "RATELIMITED") {
			return "provider_rate_limited", "external delivery failed (provider_rate_limited)", false, true
		}
		code = "linear_graphql_error"
		if gqlErr.Code != "" {
			code = "linear_" + strings.ToLower(strings.ReplaceAll(gqlErr.Code, " ", "_"))
		}
		return code, "external delivery failed (" + code + ")", false, false
	}
	var metaErr outboundErrorMetaProvider
	if errors.As(err, &metaErr) {
		mCode, httpStatus, mPerm, mRate := metaErr.OutboundErrorMeta()
		if mRate {
			return "provider_rate_limited", "external delivery failed (provider_rate_limited)", false, true
		}
		if httpStatus == http.StatusUnauthorized || httpStatus == http.StatusForbidden {
			return "provider_permission_denied", "external delivery failed (provider_permission_denied)", true, true
		}
		if httpStatus == http.StatusNotFound || httpStatus == http.StatusGone {
			return "provider_target_not_found", "external delivery failed (provider_target_not_found)", true, true
		}
		if mPerm {
			code = "provider_rejected"
			if mCode != "" {
				code = "provider_" + strings.ToLower(mCode)
			}
			return code, "external delivery failed (" + code + ")", true, true
		}
		if httpStatus >= 500 {
			return "provider_unavailable", "external delivery failed (provider_unavailable)", false, false
		}
		return "provider_delivery_failed", "external delivery failed (provider_delivery_failed)", false, false
	}
	if status, ok := composio.ErrorStatus(err); ok {
		if status == http.StatusTooManyRequests {
			return "provider_rate_limited", "external delivery failed (provider_rate_limited)", false, true
		}
		if status == http.StatusUnauthorized || status == http.StatusForbidden {
			return "provider_permission_denied", "external delivery failed (provider_permission_denied)", true, true
		}
		if status == http.StatusNotFound || status == http.StatusGone {
			return "provider_target_not_found", "external delivery failed (provider_target_not_found)", true, true
		}
		if status >= 400 && status < 500 && status != http.StatusRequestTimeout {
			return "provider_rejected", "external delivery failed (provider_rejected)", true, true
		}
		if status >= 500 {
			return "provider_unavailable", "external delivery failed (provider_unavailable)", false, false
		}
	}
	if isContextTerminationErr(err) {
		return "provider_timeout", "external delivery failed (provider_timeout)", false, false
	}
	return "provider_delivery_failed", "external delivery failed (provider_delivery_failed)", false, false
}

func isContextTerminationErr(err error) bool {
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return true
	case errors.Is(err, context.Canceled):
		return true
	default:
		return false
	}
}

func deliverToIMChannelRoomTx(
	ctx context.Context,
	queries *store.Queries,
	routine store.RoomReminder,
	outboundRoomID, text string,
) (string, error) {
	authorID := routine.CreatedByActorID
	if routine.MentionActorID.Valid && strings.TrimSpace(routine.MentionActorID.String) != "" {
		authorID = routine.MentionActorID.String
	}
	author, err := queries.GetActor(ctx, store.GetActorParams{ID: authorID, TenantID: routine.TenantID})
	if err != nil {
		return "", err
	}
	segments := []messagecreation.Segment{{Type: "text", Content: text}}
	content, err := messagecreation.Normalize(segments)
	if err != nil {
		return "", err
	}
	created, err := messagecreation.Create(ctx, queries, messagecreation.Draft{
		TenantID:               routine.TenantID,
		RoomID:                 outboundRoomID,
		Author:                 author,
		Content:                content,
		Kind:                   "conversation",
		SuppressMentionSignals: true,
	})
	if err != nil {
		return "", err
	}
	return created.Message.ID, nil
}

// verifyAndExtractExternalDeliveryBodyTx enforces strict single-run provenance
// on the Agent Local Run linked to run before extracting its terminal output.
// If run has no linked Local Run, shares a Local Run with another Routine Run,
// or includes any non-routine/ordinary-conversation input, it fails closed with
// ErrExternalDeliveryForbidden.
func verifyAndExtractExternalDeliveryBodyTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, routineName string,
	run store.RoutineRun,
) (string, error) {
	if !run.RunSessionID.Valid || strings.TrimSpace(run.RunSessionID.String) == "" {
		return "", ErrExternalDeliveryForbidden
	}
	localRunID := strings.TrimSpace(run.RunSessionID.String)
	inputs, err := queries.ListRoutineRunLocalRunInputsForProvenance(ctx, store.ListRoutineRunLocalRunInputsForProvenanceParams{
		RunID:    localRunID,
		TenantID: tenantID,
	})
	if err != nil {
		return "", err
	}
	if len(inputs) == 0 {
		return "", ErrExternalDeliveryForbidden
	}

	seenMsgIDs := make(map[string]struct{}, len(inputs))
	allMsgIDs := make([]string, 0, len(inputs))
	for _, inp := range inputs {
		if inp.SourceKind != "inbox" {
			return "", ErrExternalDeliveryForbidden
		}
		idsForInput := extractInputMessageIDs(inp.SourceMessageID, inp.Payload)
		if len(idsForInput) == 0 {
			return "", ErrExternalDeliveryForbidden
		}
		for _, id := range idsForInput {
			if _, ok := seenMsgIDs[id]; !ok {
				seenMsgIDs[id] = struct{}{}
				allMsgIDs = append(allMsgIDs, id)
			}
		}
	}

	linkedRunIDs, err := queries.ListRoutineRunIDsLinkedToLocalRunOrMessages(ctx, store.ListRoutineRunIDsLinkedToLocalRunOrMessagesParams{
		TenantID:   tenantID,
		RunID:      localRunID,
		MessageIds: allMsgIDs,
	})
	if err != nil {
		return "", err
	}
	if len(linkedRunIDs) != 1 || linkedRunIDs[0] != run.ID {
		return "", ErrExternalDeliveryForbidden
	}

	ownedCount, err := queries.CountMessagesOwnedByRoutineRun(ctx, store.CountMessagesOwnedByRoutineRunParams{
		TenantID:     tenantID,
		RoutineID:    run.RoutineID,
		RoutineRunID: run.ID,
		MessageIds:   allMsgIDs,
	})
	if err != nil {
		return "", err
	}
	if ownedCount != int64(len(allMsgIDs)) {
		return "", ErrExternalDeliveryForbidden
	}

	rawTerminal, err := queries.GetRoutineRunLocalRunTerminal(ctx, store.GetRoutineRunLocalRunTerminalParams{
		RoutineRunID: run.ID,
		TenantID:     tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrExternalDeliveryForbidden
	}
	if err != nil {
		return "", err
	}
	var payload struct {
		FinalResponse string `json:"finalResponse"`
		Summary       string `json:"summary"`
	}
	if len(rawTerminal) == 0 || json.Unmarshal(rawTerminal, &payload) != nil {
		return "", ErrExternalDeliveryForbidden
	}
	body := strings.TrimSpace(payload.FinalResponse)
	if body == "" {
		body = strings.TrimSpace(payload.Summary)
	}
	if body == "" {
		body = "Automation run completed."
	}
	safeName := strings.TrimSpace(redactRunTextSecrets(routineName))
	safeBody := strings.TrimSpace(redactRunTextSecrets(body))
	if safeName != "" {
		safeBody = fmt.Sprintf("[%s]\n\n%s", safeName, safeBody)
	}
	runes := []rune(safeBody)
	if len(runes) > maxExternalSummaryBodyRunes {
		safeBody = string(runes[:maxExternalSummaryBodyRunes-3]) + "..."
	}
	return safeBody, nil
}

func extractInputMessageIDs(sourceMessageID string, rawPayload []byte) []string {
	seen := make(map[string]struct{}, 2)
	out := make([]string, 0, 2)
	add := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" {
			return
		}
		if _, ok := seen[id]; ok {
			return
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	add(sourceMessageID)
	if len(rawPayload) > 0 {
		var payload struct {
			InvocationMessageIDs []string `json:"invocationMessageIds"`
			AcceptedNotification *struct {
				Messages []struct {
					MessageID string `json:"messageId"`
					ID        string `json:"id"`
				} `json:"messages"`
			} `json:"acceptedNotification"`
		}
		if json.Unmarshal(rawPayload, &payload) == nil {
			for _, id := range payload.InvocationMessageIDs {
				add(id)
			}
			if payload.AcceptedNotification != nil {
				for _, m := range payload.AcceptedNotification.Messages {
					add(m.MessageID)
					add(m.ID)
				}
			}
		}
	}
	return out
}

func sameJSONObjectBytes(a, b []byte) bool {
	if len(bytes.TrimSpace(a)) == 0 && len(bytes.TrimSpace(b)) == 0 {
		return true
	}
	var left, right any
	if json.Unmarshal(a, &left) != nil || json.Unmarshal(b, &right) != nil {
		return false
	}
	leftCanon, errL := json.Marshal(left)
	rightCanon, errR := json.Marshal(right)
	return errL == nil && errR == nil && bytes.Equal(leftCanon, rightCanon)
}

func truncateExternalDetail(raw string) string {
	trimmed := strings.TrimSpace(raw)
	runes := []rune(trimmed)
	if len(runes) > maxExternalDeliveryDetailLen {
		return string(runes[:maxExternalDeliveryDetailLen-3]) + "..."
	}
	return trimmed
}
