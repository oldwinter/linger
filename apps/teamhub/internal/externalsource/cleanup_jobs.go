package externalsource

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

// CleanupArgs names one upstream account to revoke and the Connection it
// belonged to. Its upstream receipt records that TeamHub gave it up; the
// River job is the only record of the revoke still to do. A disconnecting
// Connection stays due, so the reconcile sweep queues its revoke again.
// Provider is populated for orphan upstream links whose parent Connection
// transaction did not commit.
type CleanupArgs struct {
	ConnectionID string `json:"connection_id"`
	UpstreamID   string `json:"upstream_id"`
	Provider     string `json:"provider,omitempty"`
}

const (
	cleanupKind = "external.connection_cleanup"
	// cleanupMaxAttempts bounds database errors. A revoke failure snoozes, which
	// spends no attempt, so a revoke keeps retrying until it succeeds.
	cleanupMaxAttempts        = 25
	cleanupRetryDelay         = 5 * time.Minute
	inflightCleanupRetryDelay = 2 * time.Second
)

var errInflightManagedWebhookProvision = errors.New("managed OAuth webhook provisioning still in flight for upstream")

func (CleanupArgs) Kind() string { return cleanupKind }

func (CleanupArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{Queue: jobs.QueueExternal, MaxAttempts: cleanupMaxAttempts, UniqueOpts: jobs.UniqueUnfinished}
}

// enqueueRevokeTx gives up an upstream account in the transaction that stops
// using it: its receipt is marked, so it is never adopted again, and its
// revoke is queued.
func enqueueRevokeTx(ctx context.Context, tx pgx.Tx, connectionID, upstreamID string) error {
	if _, err := tx.Exec(ctx, `UPDATE external_connection_upstreams SET revoke_requested_at=coalesce(revoke_requested_at,now()) WHERE upstream_id=$1`, upstreamID); err != nil {
		return err
	}
	return jobs.InsertTx(ctx, tx, CleanupArgs{ConnectionID: connectionID, UpstreamID: upstreamID}, nil)
}

// recordAndEnqueueOrphanRevokeTx records a newly created upstream account as
// immediately given up and enqueues its asynchronous revoke inside tx.
func (s *Service) recordAndEnqueueOrphanRevokeTx(ctx context.Context, tx pgx.Tx, accountID, appKey, connectionID string, link composio.Link) error {
	if isFeishuApp(appKey) || link.ConnectedAccountID == "" {
		return nil
	}
	if s.managed == nil {
		return ErrUnavailable
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO external_connection_upstreams(upstream_id,account_id,user_id,toolkit_slug,auth_config_id,revoke_requested_at)
		VALUES($1,$2,$3,$4,$5,now())
		ON CONFLICT (upstream_id) DO UPDATE SET revoke_requested_at=coalesce(external_connection_upstreams.revoke_requested_at,now())`,
		link.ConnectedAccountID, accountID, s.managed.client.UserIDForAccount(accountID), toolkitForApp(appKey), link.AuthConfigID,
	); err != nil {
		return err
	}
	return jobs.InsertTx(ctx, tx, CleanupArgs{ConnectionID: connectionID, UpstreamID: link.ConnectedAccountID, Provider: appKey}, nil)
}

// enqueueOrphanUpstreamCleanup enqueues an asynchronous CleanupArgs revoke for
// an upstream link created before a rolled-back connection or reauthorization
// transaction. Callers must roll back the failed transaction before calling
// this helper so it never nests pool acquisitions.
func (s *Service) enqueueOrphanUpstreamCleanup(ctx context.Context, accountID, appKey, connectionID string, link composio.Link) {
	if s.pool == nil || isFeishuApp(appKey) || link.ConnectedAccountID == "" {
		return
	}
	cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	tx, err := s.pool.Begin(cleanupCtx)
	if err != nil {
		s.logger.Warn("enqueue orphan external upstream cleanup failed", "connection_id", connectionID, "upstream_id", link.ConnectedAccountID, "provider", appKey, "error", err)
		return
	}
	defer tx.Rollback(cleanupCtx)
	if err = s.recordAndEnqueueOrphanRevokeTx(cleanupCtx, tx, accountID, appKey, connectionID, link); err != nil {
		s.logger.Warn("enqueue orphan external upstream cleanup failed", "connection_id", connectionID, "upstream_id", link.ConnectedAccountID, "provider", appKey, "error", err)
		return
	}
	if err = tx.Commit(cleanupCtx); err != nil {
		s.logger.Warn("commit orphan external upstream cleanup failed", "connection_id", connectionID, "upstream_id", link.ConnectedAccountID, "provider", appKey, "error", err)
	}
}

type cleanupWorker struct {
	river.WorkerDefaults[CleanupArgs]
	service *Service
}

func (*cleanupWorker) Timeout(*river.Job[CleanupArgs]) time.Duration { return connectionJobTimeout }

func (w *cleanupWorker) Work(ctx context.Context, job *river.Job[CleanupArgs]) error {
	return w.service.runCleanupJob(ctx, job.Args)
}

// upstreamGone reports a Composio account that no longer exists.
func upstreamGone(err error) bool {
	if feishuUpstreamGone(err) {
		return true
	}
	if src, ok := composio.ErrorSourceOf(err); ok && src == composio.ErrorSourceProvider {
		return false
	}
	status, ok := composio.ErrorStatus(err)
	return ok && (status == http.StatusNotFound || status == http.StatusGone)
}

// runCleanupJob revokes one upstream. A revoke failure snoozes the job, which
// spends no attempt; a disconnecting Connection shows the failure meanwhile.
// Revoking a disconnecting Connection's own upstream ends the Connection.
func (s *Service) runCleanupJob(ctx context.Context, args CleanupArgs) error {
	connectionID, upstreamID := args.ConnectionID, args.UpstreamID
	var accountID, provider string
	connectionFound := true
	err := s.pool.QueryRow(ctx, `SELECT account_id,provider FROM external_connections WHERE id=$1`, connectionID).Scan(&accountID, &provider)
	if errors.Is(err, pgx.ErrNoRows) {
		if args.Provider == "" {
			return nil
		}
		connectionFound = false
		provider = args.Provider
	} else if err != nil {
		return err
	}
	retryWithDelay := func(code string, cause error, delay time.Duration) error {
		// A snooze never reaches River's error handler, so the cause is logged here.
		s.logger.Warn("retry External Connection cleanup", "connection_id", connectionID, "upstream_id", upstreamID, "code", code, "error", cause)
		if connectionFound {
			err := s.commitAccountExternalConnectionsMutation(ctx, accountID, func(tx pgx.Tx) (bool, error) {
				result, updateErr := tx.Exec(ctx, `UPDATE external_connections SET status_error_code=$3,next_status_check_at=now()+$4::interval,updated_at=now() WHERE id=$1 AND upstream_connection_id=$2 AND status='disconnecting' AND status_error_code IS DISTINCT FROM $3`, connectionID, upstreamID, code, durationInterval(delay))
				return updateErr == nil && result.RowsAffected() == 1, updateErr
			})
			if err != nil {
				return err
			}
		}
		return river.JobSnooze(delay)
	}
	retry := func(code string, cause error) error {
		return retryWithDelay(code, cause, cleanupRetryDelay)
	}
	adapter, adapterErr := s.connectionAdapter(provider)
	if adapterErr != nil {
		return retry("provider_revoke_unavailable", adapterErr)
	}
	// Wait for any live in-flight managed OAuth webhook provisioning on this
	// upstream to commit its handoff into managed_oauth_webhook_cleanups BEFORE
	// reconciling uncertain creates, draining cleanups, and revoking OAuth.
	hasInflight, inflightErr := s.hasInflightManagedWebhookProvisions(ctx, upstreamID)
	if inflightErr != nil {
		return retry("remote_webhook_cleanup_failed", inflightErr)
	}
	if hasInflight {
		return retryWithDelay("remote_webhook_provision_inflight", errInflightManagedWebhookProvision, inflightCleanupRetryDelay)
	}
	// Reconcile any uncertain (response-lost/timed-out) or expired in-flight
	// OAuth webhook provisions against the remote provider by callback URL
	// BEFORE revoking the upstream OAuth token so no remote orphan hook survives.
	if err = s.reconcileUncertainManagedWebhookProvisions(ctx, connectionID, upstreamID); err != nil {
		return retry("remote_webhook_cleanup_failed", err)
	}
	// Drain any pending managed OAuth remote GitHub/Linear webhooks BEFORE
	// revoking the upstream OAuth token so remote hooks are deleted cleanly
	// while credentials are still valid.
	if err = s.drainManagedWebhookCleanups(ctx, connectionID, upstreamID); err != nil {
		return retry("remote_webhook_cleanup_failed", err)
	}
	// An account Composio no longer has is as good as revoked.
	if err = adapter.Revoke(ctx, upstreamID); err != nil && !upstreamGone(err) {
		return retry("provider_revoke_failed", err)
	}
	if !connectionFound {
		return nil
	}
	return s.commitAccountExternalConnectionsMutation(ctx, accountID, func(tx pgx.Tx) (bool, error) {
		result, updateErr := tx.Exec(ctx, `UPDATE external_connections SET status='revoked',status_error_code=NULL,updated_at=now() WHERE id=$1 AND upstream_connection_id=$2 AND status IN ('disconnecting','revoke_pending')`, connectionID, upstreamID)
		return updateErr == nil && result.RowsAffected() == 1, updateErr
	})
}

const maxDisconnectRemoteWebhookCleanupAttempts = 5

func (s *Service) hasInflightManagedWebhookProvisions(ctx context.Context, upstreamID string) (bool, error) {
	if s == nil || s.pool == nil || strings.TrimSpace(upstreamID) == "" {
		return false, nil
	}
	return store.New(s.pool).HasInflightManagedOAuthWebhookProvision(ctx, upstreamID)
}

func (s *Service) reconcileUncertainManagedWebhookProvisions(ctx context.Context, _, upstreamID string) error {
	if s == nil || s.pool == nil || strings.TrimSpace(upstreamID) == "" {
		return nil
	}
	queries := store.New(s.pool)
	unreconciled, err := queries.ListUnreconciledManagedOAuthWebhookProvisionsByUpstream(ctx, upstreamID)
	if err != nil || len(unreconciled) == 0 {
		return err
	}
	if airgap.Enabled() {
		return airgap.ErrBlocked
	}
	cleaner := s.effectiveRemoteWebhookCleaner()
	if cleaner == nil {
		return errors.New("remote webhook cleaner unavailable")
	}
	for _, row := range unreconciled {
		activeUpstream := ""
		if strings.TrimSpace(row.ExternalConnectionID) != "" {
			if candidate, uerr := queries.GetActiveConnectionUpstreamByID(ctx, row.ExternalConnectionID); uerr == nil &&
				strings.TrimSpace(candidate) != "" &&
				strings.TrimSpace(candidate) != row.UpstreamConnectionID {
				activeUpstream = strings.TrimSpace(candidate)
			}
		}
		matchedIDs, listErr := findRemoteOrphanWebhooksByCallback(ctx, cleaner, row, activeUpstream)
		if listErr != nil {
			// Fail closed on every remote listing error (including 401/403
			// permission denial, collection-level 404, Composio API errors, and
			// truncated pagination): never treat an incomplete or rejected list
			// as proof that no orphan remote webhook exists before revoking OAuth.
			return listErr
		}
		for _, remoteID := range matchedIDs {
			if derr := deleteRemoteWebhookWithActiveFallback(ctx, cleaner, row.Provider, row.TargetScope, remoteID, row.UpstreamConnectionID, activeUpstream); derr != nil {
				return derr
			}
		}
		if err := s.settleReconciledManagedWebhookProvision(ctx, row.ID); err != nil {
			return err
		}
	}
	return nil
}

func matchesManagedWebhookCallbackURL(remoteURL, recordedCallbackURL, endpointID string) bool {
	remote := strings.TrimSpace(remoteURL)
	if remote == "" {
		return false
	}
	if recorded := strings.TrimSpace(recordedCallbackURL); recorded != "" {
		return strings.EqualFold(remote, recorded)
	}
	if epID := strings.TrimSpace(endpointID); epID != "" {
		return strings.HasSuffix(strings.ToLower(remote), "/hooks/v1/"+strings.ToLower(epID))
	}
	return false
}

func findRemoteOrphanWebhooksByCallback(
	ctx context.Context,
	cleaner RemoteWebhookCleaner,
	row store.ManagedOauthWebhookProvision,
	activeUpstream string,
) ([]string, error) {
	listWithUpstream := func(targetUpstream string) ([]string, error) {
		switch strings.ToLower(strings.TrimSpace(row.Provider)) {
		case "github":
			owner, repo, ok := strings.Cut(strings.ToLower(strings.TrimSpace(row.TargetScope)), "/")
			if !ok || owner == "" || repo == "" {
				return nil, fmt.Errorf("invalid GitHub target scope %q for webhook reconciliation", row.TargetScope)
			}
			hooks, err := cleaner.ListGitHubRepoWebhooks(ctx, targetUpstream, owner, repo)
			if err != nil {
				return nil, err
			}
			var ids []string
			for _, h := range hooks {
				id := strings.TrimSpace(h.ID)
				if id == "" {
					return nil, fmt.Errorf("%w: GitHub webhook list entry missing id", composio.ErrWebhookListTruncated)
				}
				if matchesManagedWebhookCallbackURL(h.ConfigURL, row.CallbackUrl, row.WebhookEndpointID) {
					ids = append(ids, id)
				}
			}
			return ids, nil
		case "linear":
			hooks, err := cleaner.ListLinearWebhooks(ctx, targetUpstream)
			if err != nil {
				return nil, err
			}
			var ids []string
			for _, h := range hooks {
				id := strings.TrimSpace(h.ID)
				if id == "" {
					return nil, fmt.Errorf("%w: Linear webhook list entry missing id", composio.ErrWebhookListTruncated)
				}
				if matchesManagedWebhookCallbackURL(h.URL, row.CallbackUrl, row.WebhookEndpointID) {
					ids = append(ids, id)
				}
			}
			return ids, nil
		default:
			return nil, fmt.Errorf("unsupported provider %q for webhook reconciliation", row.Provider)
		}
	}
	matched, err := listWithUpstream(row.UpstreamConnectionID)
	if err != nil && activeUpstream != "" {
		fallbackMatched, fallbackErr := listWithUpstream(activeUpstream)
		if fallbackErr == nil {
			return fallbackMatched, nil
		}
		return nil, fallbackErr
	}
	return matched, err
}

func deleteRemoteWebhookWithActiveFallback(
	ctx context.Context,
	cleaner RemoteWebhookCleaner,
	provider, targetScope, remoteWebhookID, primaryUpstream, activeUpstream string,
) error {
	deleteWithUpstream := func(targetUpstream string) error {
		switch strings.ToLower(strings.TrimSpace(provider)) {
		case "github":
			owner, repo, ok := strings.Cut(strings.ToLower(strings.TrimSpace(targetScope)), "/")
			if !ok || owner == "" || repo == "" {
				return fmt.Errorf("invalid GitHub target scope %q for webhook deletion", targetScope)
			}
			return cleaner.DeleteGitHubRepoWebhook(ctx, targetUpstream, owner, repo, remoteWebhookID)
		case "linear":
			return cleaner.DeleteLinearWebhook(ctx, targetUpstream, remoteWebhookID)
		default:
			return fmt.Errorf("unsupported provider %q for webhook deletion", provider)
		}
	}
	delErr := deleteWithUpstream(primaryUpstream)
	if delErr != nil && !composio.IsProviderNotFoundError(delErr) && activeUpstream != "" {
		fallbackErr := deleteWithUpstream(activeUpstream)
		if fallbackErr == nil || composio.IsProviderNotFoundError(fallbackErr) {
			return nil
		}
		return fallbackErr
	}
	if delErr != nil && composio.IsProviderNotFoundError(delErr) {
		return nil
	}
	return delErr
}

func (s *Service) settleReconciledManagedWebhookProvision(ctx context.Context, provisionID string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := store.New(tx)
	locked, err := q.LockManagedOAuthWebhookProvisionForUpdate(ctx, provisionID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if locked.Status != "in_flight" && locked.Status != "uncertain" {
		return nil
	}
	if err := q.UpdateManagedOAuthWebhookProvisionStatus(ctx, store.UpdateManagedOAuthWebhookProvisionStatusParams{
		Status: "aborted",
		ID:     locked.ID,
	}); err != nil {
		return err
	}
	if _, err := q.DeleteStagedDisabledManagedWebhookEndpoint(ctx, locked.WebhookEndpointID); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (s *Service) drainManagedWebhookCleanups(ctx context.Context, _, upstreamID string) error {
	if s == nil || s.pool == nil || strings.TrimSpace(upstreamID) == "" {
		return nil
	}
	queries := store.New(s.pool)
	pending, err := queries.ListPendingManagedOAuthWebhookCleanupsByConnection(ctx, upstreamID)
	if err != nil || len(pending) == 0 {
		return err
	}
	if airgap.Enabled() {
		return airgap.ErrBlocked
	}
	cleaner := s.effectiveRemoteWebhookCleaner()
	if cleaner == nil {
		return errors.New("remote webhook cleaner unavailable")
	}
	for _, row := range pending {
		activeUpstream := ""
		if row.ExternalConnectionID.Valid && strings.TrimSpace(row.ExternalConnectionID.String) != "" {
			// During reauthorization or duplicate-principal recovery the outgoing
			// upstream may already be expired or deleted in Composio while the
			// remote webhook still exists; fall back to the Connection's active
			// upstream for the same principal so the old remote hook is deleted.
			if candidate, uerr := queries.GetActiveConnectionUpstreamByID(ctx, row.ExternalConnectionID.String); uerr == nil &&
				strings.TrimSpace(candidate) != "" &&
				strings.TrimSpace(candidate) != row.UpstreamConnectionID {
				activeUpstream = strings.TrimSpace(candidate)
			}
		}
		delErr := deleteRemoteWebhookWithActiveFallback(ctx, cleaner, row.Provider, row.TargetScope, row.RemoteWebhookID, row.UpstreamConnectionID, activeUpstream)
		if delErr == nil {
			if merr := queries.MarkManagedOAuthWebhookCleanupCompleted(ctx, row.ID); merr != nil {
				return merr
			}
			continue
		}
		nextStatus := "pending"
		errCode := "remote_delete_failed"
		if composio.IsRemoteWebhookPermissionError(delErr) {
			nextStatus = "failed"
			errCode = "provider_permission_denied"
		} else if row.Attempts+1 >= maxDisconnectRemoteWebhookCleanupAttempts {
			nextStatus = "failed"
			errCode = "remote_delete_exhausted"
		}
		if nextStatus == "failed" && confirmRemoteWebhookAbsentByID(ctx, cleaner, row, activeUpstream) {
			if merr := queries.MarkManagedOAuthWebhookCleanupCompleted(ctx, row.ID); merr != nil {
				return merr
			}
			continue
		}
		if rerr := queries.RecordManagedOAuthWebhookCleanupAttempt(ctx, store.RecordManagedOAuthWebhookCleanupAttemptParams{
			Status:        nextStatus,
			LastErrorCode: errCode,
			ID:            row.ID,
		}); rerr != nil {
			return rerr
		}
		// Never allow adapter.Revoke to proceed while any known remote webhook
		// remains unconfirmed: keep the cleanup error recorded and fail closed.
		return fmt.Errorf("managed OAuth remote webhook %s cleanup unconfirmed (%s): %w", row.ID, errCode, delErr)
	}
	return nil
}

func confirmRemoteWebhookAbsentByID(
	ctx context.Context,
	cleaner RemoteWebhookCleaner,
	row store.ManagedOauthWebhookCleanup,
	activeUpstream string,
) bool {
	wantID := strings.TrimSpace(row.RemoteWebhookID)
	if wantID == "" {
		return false
	}
	checkWithUpstream := func(targetUpstream string) (bool, error) {
		switch strings.ToLower(strings.TrimSpace(row.Provider)) {
		case "github":
			owner, repo, ok := strings.Cut(strings.ToLower(strings.TrimSpace(row.TargetScope)), "/")
			if !ok || owner == "" || repo == "" {
				return false, fmt.Errorf("invalid GitHub target scope %q for webhook reconciliation", row.TargetScope)
			}
			hooks, err := cleaner.ListGitHubRepoWebhooks(ctx, targetUpstream, owner, repo)
			if err != nil {
				return false, err
			}
			for _, h := range hooks {
				id := strings.TrimSpace(h.ID)
				if id == "" {
					return false, fmt.Errorf("%w: GitHub webhook list entry missing id", composio.ErrWebhookListTruncated)
				}
				if id == wantID {
					return false, nil
				}
			}
			return true, nil
		case "linear":
			hooks, err := cleaner.ListLinearWebhooks(ctx, targetUpstream)
			if err != nil {
				return false, err
			}
			for _, h := range hooks {
				id := strings.TrimSpace(h.ID)
				if id == "" {
					return false, fmt.Errorf("%w: Linear webhook list entry missing id", composio.ErrWebhookListTruncated)
				}
				if id == wantID {
					return false, nil
				}
			}
			return true, nil
		default:
			return false, fmt.Errorf("unsupported provider %q for webhook reconciliation", row.Provider)
		}
	}
	absent, err := checkWithUpstream(row.UpstreamConnectionID)
	if err == nil {
		return absent
	}
	if activeUpstream != "" {
		if fallbackAbsent, fallbackErr := checkWithUpstream(activeUpstream); fallbackErr == nil {
			return fallbackAbsent
		}
	}
	return false
}
