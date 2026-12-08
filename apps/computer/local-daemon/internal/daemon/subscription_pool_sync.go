package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// serviceFeatureSubscriptionPoolSync in runner.welcome's service_features says
// the Agent Service accepts runner.subscription_pool telemetry frames and sends
// execute:subscription_pool_sync config sync commands. Older Agent Services
// reject unknown frame types as protocol violations, so the Daemon omits all
// runner.subscription_pool frames when this feature is absent.
const serviceFeatureSubscriptionPoolSync = "subscription_pool_sync"

// setSubscriptionPoolStream activates or clears the live stream used to publish
// runner.subscription_pool runtime telemetry snapshots.
func (d *Daemon) setSubscriptionPoolStream(stream transport.Stream, enabled bool) {
	d.connectionMu.Lock()
	if enabled {
		d.subscriptionPoolStream = stream
	} else {
		d.subscriptionPoolStream = nil
	}
	d.connectionMu.Unlock()
}

// PublishSubscriptionPool sends one runner.subscription_pool runtime health and
// usage snapshot on the live connection when its Agent Service advertised
// subscription_pool_sync. Otherwise it does nothing.
func (d *Daemon) PublishSubscriptionPool(profiles []provider.SubscriptionProfile) {
	if !d.subscriptionPoolSync.Load() {
		return
	}
	d.subscriptionPoolMu.Lock()
	defer d.subscriptionPoolMu.Unlock()
	d.connectionMu.Lock()
	stream := d.subscriptionPoolStream
	d.connectionMu.Unlock()
	if stream == nil || !d.subscriptionPoolSync.Load() {
		return
	}
	d.subscriptionPoolRevision++
	sentAt := time.Now().UTC()
	frame := wire.RunnerSubscriptionPool{
		Type:            wire.TypeRunnerSubscriptionPool,
		ProtocolVersion: d.protocolVersion,
		RunnerID:        d.computerID,
		SentAt:          sentAt.Format(time.RFC3339Nano),
		Revision:        d.subscriptionPoolRevision,
		Profiles:        wireSubscriptionRuntimeStates(profiles, d.antigravityVault.Load()),
	}
	payload, err := json.Marshal(frame)
	if err == nil {
		err = stream.Send(context.Background(), protocol.Event{
			Type:            protocol.EventSubscriptionPool,
			ProtocolVersion: d.protocolVersion,
			RunnerID:        d.computerID,
			Revision:        d.subscriptionPoolRevision,
			SentAt:          sentAt,
			Payload:         payload,
		})
	}
	if err != nil {
		slog.Warn("subscription_pool.snapshot_not_sent", "revision", d.subscriptionPoolRevision, "error", err)
	}
}

// publishInitialSubscriptionPoolSnapshot sends the Daemon's current subscription
// pool runtime state right after welcome if profiles already exist locally.
func (d *Daemon) publishInitialSubscriptionPoolSnapshot() {
	if d.subscriptionPool == nil || !d.subscriptionPoolSync.Load() {
		return
	}
	profiles := d.subscriptionPool.List("")
	if len(profiles) == 0 {
		return
	}
	d.PublishSubscriptionPool(profiles)
}

// sweepSubscriptionPoolCooldowns checks for expired rate-limit cooldowns on
// heartbeat ticks so profiles auto-recover to ready and notify TeamHub promptly.
func (d *Daemon) sweepSubscriptionPoolCooldowns() {
	if d.subscriptionPool != nil {
		d.subscriptionPool.SweepExpiredCooldowns()
	}
	if d.antigravityVaultSvc != nil {
		d.antigravityVaultSvc.SweepExpiredCooldowns()
	}
}

func (d *Daemon) handleSubscriptionPoolSyncCommand(ctx context.Context, stream transport.Stream, command protocol.Command) error {
	var request wire.CapabilitySubscriptionPoolSync
	if err := json.Unmarshal(command.Payload, &request); err != nil {
		return errors.New("invalid subscription_pool_sync command")
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, request.ExpiresAt)
	if err != nil {
		return errors.New("invalid subscription_pool_sync command expiry")
	}
	sendFailed := func(code, message string, retryable bool) error {
		frame := wire.CapabilitySubscriptionPoolSyncFailed{
			ProtocolVersion: request.ProtocolVersion,
			CommandID:       request.CommandID,
			RunnerID:        request.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: request.ConnectionEpoch,
			ExpiresAt:       request.ExpiresAt,
			Type:            wire.TypeExecuted,
			Kind:            wire.KindSubscriptionPoolSync,
			Outcome:         wire.OutcomeFailed,
			Error: wire.AgentRunnerError{
				Code:      code,
				Message:   message,
				Retryable: retryable,
			},
		}
		payload, marshalErr := json.Marshal(frame)
		if marshalErr != nil {
			return marshalErr
		}
		return stream.Send(ctx, protocol.Event{
			Type:            protocol.EventCapabilitySubscriptionPoolSyncFailed,
			ProtocolVersion: command.ProtocolVersion,
			CommandID:       command.CommandID,
			RunnerID:        command.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: command.ConnectionEpoch,
			SentAt:          time.Now().UTC(),
			Payload:         payload,
		})
	}

	switch {
	case request.RunnerID != d.computerID || !d.ownedBy(request.TenantID, request.OwnerActorID):
		return sendFailed("SUBSCRIPTION_POOL_SYNC_FORBIDDEN", "This Computer does not belong to the owner.", false)
	case !expiresAt.After(time.Now()):
		return sendFailed("SUBSCRIPTION_POOL_SYNC_EXPIRED", "The subscription pool sync request expired; try again.", true)
	case d.subscriptionPool == nil:
		return sendFailed("SUBSCRIPTION_POOL_SYNC_UNSUPPORTED", "Subscription account pool is not initialized on this Computer.", false)
	}

	configs := make([]provider.SubscriptionProfileConfig, 0, len(request.Profiles))
	for _, profile := range request.Profiles {
		configs = append(configs, provider.SubscriptionProfileConfig{
			ID:        profile.ID,
			Runtime:   profile.Runtime,
			Label:     profile.Label,
			HomeDir:   profile.HomeDir,
			ConfigRef: profile.ConfigRef,
			Priority:  int(profile.Priority),
			Enabled:   profile.Enabled,
		})
	}
	reconciled, err := d.subscriptionPool.ReconcileConfig(configs, request.ResetProfileIDs)
	if err != nil {
		slog.Warn("subscription_pool.reconcile_failed", "error", err)
		code := "SUBSCRIPTION_POOL_SYNC_INVALID"
		retryable := false
		if !errors.Is(err, provider.ErrSubscriptionProfileInvalid) &&
			!errors.Is(err, provider.ErrSubscriptionProfileConflict) &&
			!errors.Is(err, provider.ErrSubscriptionPoolFull) {
			code = "SUBSCRIPTION_POOL_SYNC_FAILED"
			retryable = true
		}
		return sendFailed(code, err.Error(), retryable)
	}

	frame := wire.CapabilitySubscriptionPoolSyncSucceeded{
		ProtocolVersion: request.ProtocolVersion,
		CommandID:       request.CommandID,
		RunnerID:        request.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: request.ConnectionEpoch,
		ExpiresAt:       request.ExpiresAt,
		Type:            wire.TypeExecuted,
		Kind:            wire.KindSubscriptionPoolSync,
		Outcome:         wire.OutcomeSucceeded,
		Profiles:        wireSubscriptionRuntimeStates(reconciled, d.antigravityVault.Load()),
	}
	payload, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return stream.Send(ctx, protocol.Event{
		Type:            protocol.EventCapabilitySubscriptionPoolSyncSucceeded,
		ProtocolVersion: command.ProtocolVersion,
		CommandID:       command.CommandID,
		RunnerID:        command.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: command.ConnectionEpoch,
		SentAt:          time.Now().UTC(),
		Payload:         payload,
	})
}

func wireSubscriptionRuntimeStates(profiles []provider.SubscriptionProfile, includeBucketCooldowns bool) []wire.SubscriptionProfileRuntimeState {
	out := make([]wire.SubscriptionProfileRuntimeState, 0, len(profiles))
	for _, profile := range profiles {
		usage := wire.SubscriptionProfileUsage{
			InputTokens:  nonNegativeUint64(profile.Usage.InputTokens),
			OutputTokens: nonNegativeUint64(profile.Usage.OutputTokens),
			Requests:     nonNegativeUint64(profile.Usage.Requests),
		}
		if profile.Usage.CacheReadTokens > 0 {
			cached := nonNegativeUint64(profile.Usage.CacheReadTokens)
			usage.CacheReadTokens = &cached
		}
		if profile.Usage.WindowResetAt != nil {
			usage.WindowResetAt = profile.Usage.WindowResetAt.UTC().Format(time.RFC3339Nano)
		}
		if profile.Usage.UpdatedAt != nil {
			usage.UpdatedAt = profile.Usage.UpdatedAt.UTC().Format(time.RFC3339Nano)
		}
		item := wire.SubscriptionProfileRuntimeState{
			ID:        profile.ID,
			Runtime:   profile.Runtime,
			Status:    string(profile.Status),
			LastError: profile.LastError,
			Usage:     usage,
		}
		if profile.CooldownUntil != nil {
			item.CooldownUntil = profile.CooldownUntil.UTC().Format(time.RFC3339Nano)
		}
		if includeBucketCooldowns && len(profile.BucketCooldowns) > 0 {
			item.BucketCooldowns = encodeWireBucketCooldowns(profile.BucketCooldowns)
		}
		if !profile.UpdatedAt.IsZero() {
			item.UpdatedAt = profile.UpdatedAt.UTC().Format(time.RFC3339Nano)
		}
		out = append(out, item)
	}
	return out
}

func nonNegativeUint64(value int64) uint64 {
	if value <= 0 {
		return 0
	}
	return uint64(value)
}
