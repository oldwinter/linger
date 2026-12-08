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
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// serviceFeatureAntigravityVault in runner.welcome's service_features
// advertises that the Agent Service supports execute:antigravity_vault RPCs
// and optional bucket_cooldowns telemetry on runner.subscription_pool.
const serviceFeatureAntigravityVault = "antigravity_vault"

func (d *Daemon) antigravityVaultEnvironment() map[string]string {
	if d != nil && d.antigravityEnv != nil {
		if env := d.antigravityEnv(); len(env) > 0 {
			return env
		}
	}
	if d != nil && len(d.downloadSourceEnv) > 0 {
		return d.downloadSourceEnv
	}
	return nil
}

// handleAntigravityVaultCommand executes one Computer-Owner-authorized native
// Antigravity Account Vault command locally on the host and returns a strictly
// secret-free metadata snapshot. Raw OAuth tokens never cross the wire.
func (d *Daemon) handleAntigravityVaultCommand(ctx context.Context, stream transport.Stream, command protocol.Command) error {
	var request wire.CapabilityAntigravityVault
	if err := json.Unmarshal(command.Payload, &request); err != nil {
		return errors.New("invalid antigravity_vault command")
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, request.ExpiresAt)
	if err != nil {
		return errors.New("invalid antigravity_vault command expiry")
	}

	sendFailed := func(code, message string, retryable bool) error {
		frame := wire.CapabilityAntigravityVaultFailed{
			ProtocolVersion: request.ProtocolVersion,
			CommandID:       request.CommandID,
			RunnerID:        request.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: request.ConnectionEpoch,
			ExpiresAt:       request.ExpiresAt,
			Type:            wire.TypeExecuted,
			Kind:            wire.KindAntigravityVault,
			Action:          request.Action,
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
			Type:            protocol.EventCapabilityAntigravityVaultFailed,
			ProtocolVersion: command.ProtocolVersion,
			CommandID:       command.CommandID,
			RunnerID:        command.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: command.ConnectionEpoch,
			SentAt:          d.now().UTC(),
			Payload:         payload,
		})
	}

	now := d.now()
	switch {
	case request.RunnerID != d.computerID || !d.ownedBy(request.TenantID, request.OwnerActorID):
		return sendFailed("ANTIGRAVITY_VAULT_FORBIDDEN", "This Computer does not belong to the owner.", false)
	case !expiresAt.After(now):
		return sendFailed("ANTIGRAVITY_VAULT_EXPIRED", "The Antigravity account command expired; try again.", true)
	case d.antigravityVaultSvc == nil:
		return sendFailed("ANTIGRAVITY_VAULT_UNSUPPORTED", "Native Antigravity Account Vault is not initialized on this Computer.", false)
	}

	callCtx, cancel := context.WithTimeout(ctx, expiresAt.Sub(now))
	defer cancel()

	env := d.antigravityVaultEnvironment()
	var (
		snapshot provider.AntigravityVaultSnapshot
		execErr  error
	)

	switch request.Action {
	case "list":
		snapshot, execErr = d.antigravityVaultSvc.List(callCtx, env)
	case "save_current":
		snapshot, execErr = d.antigravityVaultSvc.SaveCurrent(callCtx, env, request.DisplayName)
	case "select":
		snapshot, execErr = d.antigravityVaultSvc.Select(callCtx, env, request.AccountID, request.ExpectedRevision)
	case "update":
		var patch provider.AntigravityVaultUpdateInput
		if request.DisplayName != "" {
			name := request.DisplayName
			patch.DisplayName = &name
		}
		if request.Priority != nil {
			p := int(*request.Priority)
			patch.Priority = &p
		}
		if request.Enabled != nil {
			enabled := *request.Enabled
			patch.Enabled = &enabled
		}
		snapshot, execErr = d.antigravityVaultSvc.Update(callCtx, env, request.AccountID, patch)
	case "reorder":
		snapshot, execErr = d.antigravityVaultSvc.Reorder(callCtx, env, request.AccountIDs)
	case "remove":
		snapshot, execErr = d.antigravityVaultSvc.Remove(callCtx, env, request.AccountID)
	case "reset_cooldown":
		snapshot, execErr = d.antigravityVaultSvc.ResetCooldown(callCtx, env, request.AccountID)
	default:
		return sendFailed("ANTIGRAVITY_VAULT_INVALID", "Unsupported Antigravity Account Vault action.", false)
	}

	if execErr != nil {
		code, message, retryable := classifyAntigravityVaultError(execErr)
		slog.Warn("antigravity_vault.action_failed",
			"action", request.Action,
			"code", code,
			"retryable", retryable,
		)
		return sendFailed(code, message, retryable)
	}

	frame := wire.CapabilityAntigravityVaultSucceeded{
		ProtocolVersion: request.ProtocolVersion,
		CommandID:       request.CommandID,
		RunnerID:        request.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: request.ConnectionEpoch,
		ExpiresAt:       request.ExpiresAt,
		Type:            wire.TypeExecuted,
		Kind:            wire.KindAntigravityVault,
		Action:          request.Action,
		Outcome:         wire.OutcomeSucceeded,
		Snapshot:        wireAntigravityVaultSnapshot(snapshot),
	}
	payload, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return stream.Send(ctx, protocol.Event{
		Type:            protocol.EventCapabilityAntigravityVaultSucceeded,
		ProtocolVersion: command.ProtocolVersion,
		CommandID:       command.CommandID,
		RunnerID:        command.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: command.ConnectionEpoch,
		SentAt:          d.now().UTC(),
		Payload:         payload,
	})
}

func classifyAntigravityVaultError(err error) (code, message string, retryable bool) {
	switch {
	case errors.Is(err, provider.ErrAntigravityVaultInvalid):
		return "ANTIGRAVITY_VAULT_INVALID", err.Error(), false
	case errors.Is(err, provider.ErrAntigravityVaultNotFound):
		return "ANTIGRAVITY_VAULT_NOT_FOUND", "Antigravity account was not found in the local Vault.", false
	case errors.Is(err, provider.ErrAntigravityVaultConflict):
		return "ANTIGRAVITY_VAULT_CONFLICT", "Antigravity account conflicts with an existing Vault entry.", false
	case errors.Is(err, provider.ErrAntigravityVaultFull):
		return "ANTIGRAVITY_VAULT_FULL", "The native Antigravity Account Vault has reached its maximum capacity.", false
	case errors.Is(err, provider.ErrAntigravityVaultNotSignedIn):
		return "ANTIGRAVITY_NOT_SIGNED_IN", "No active Antigravity native login was found on this Computer.", false
	case errors.Is(err, provider.ErrAntigravityVaultAccountActive):
		return "ANTIGRAVITY_ACCOUNT_ACTIVE", "Switch to another account before removing the currently active Antigravity account.", false
	case errors.Is(err, provider.ErrAntigravityVaultCredentialMissing):
		return "ANTIGRAVITY_CREDENTIAL_MISSING", "Saved Antigravity credential snapshot is missing; sign in and save this account again.", false
	case errors.Is(err, localworkspace.ErrAntigravityCredentialCASConflict):
		return "ANTIGRAVITY_CAS_CONFLICT", "The native Antigravity credential changed concurrently; refresh and try again.", true
	case errors.Is(err, localworkspace.ErrAntigravityCredentialInvalid):
		return "ANTIGRAVITY_CREDENTIAL_INVALID", "The native Antigravity credential payload is invalid.", false
	case errors.Is(err, localworkspace.ErrAntigravityCredentialStoreUnavailable):
		return "ANTIGRAVITY_STORE_UNAVAILABLE", "The native Antigravity credential store is unavailable on this Computer.", true
	case errors.Is(err, localworkspace.ErrAntigravityCredentialVerifyFailed):
		return "ANTIGRAVITY_VERIFY_FAILED", "Credential read-back verification failed; the previous account was restored.", true
	case errors.Is(err, context.DeadlineExceeded):
		return "ANTIGRAVITY_VAULT_TIMEOUT", "The Antigravity account operation timed out; try again.", true
	default:
		return "ANTIGRAVITY_VAULT_FAILED", "Native Antigravity account operation failed on this Computer.", true
	}
}

func wireAntigravityVaultSnapshot(snap provider.AntigravityVaultSnapshot) wire.AntigravityVaultSnapshot {
	accounts := make([]wire.AntigravityVaultAccount, 0, len(snap.Accounts))
	for _, acct := range snap.Accounts {
		usage := wire.SubscriptionProfileUsage{
			InputTokens:  nonNegativeUint64(acct.Usage.InputTokens),
			OutputTokens: nonNegativeUint64(acct.Usage.OutputTokens),
			Requests:     nonNegativeUint64(acct.Usage.Requests),
		}
		if acct.Usage.CacheReadTokens > 0 {
			cached := nonNegativeUint64(acct.Usage.CacheReadTokens)
			usage.CacheReadTokens = &cached
		}
		if acct.Usage.WindowResetAt != nil {
			usage.WindowResetAt = acct.Usage.WindowResetAt.UTC().Format(time.RFC3339Nano)
		}
		if acct.Usage.UpdatedAt != nil {
			usage.UpdatedAt = acct.Usage.UpdatedAt.UTC().Format(time.RFC3339Nano)
		}
		item := wire.AntigravityVaultAccount{
			ID:              acct.ID,
			Email:           acct.Email,
			DisplayName:     acct.DisplayName,
			Subject:         acct.Subject,
			AuthMethod:      acct.AuthMethod,
			AccountKeyHash:  acct.AccountKeyHash,
			IsActive:        acct.IsActive,
			StorageMode:     string(acct.StorageMode),
			Priority:        nonNegativeUint64(int64(acct.Priority)),
			Enabled:         acct.Enabled,
			Status:          string(acct.Status),
			BucketCooldowns: encodeWireBucketCooldowns(acct.BucketCooldowns),
			LastError:       acct.LastError,
			Usage:           usage,
			CreatedAt:       acct.CreatedAt.UTC().Format(time.RFC3339Nano),
			UpdatedAt:       acct.UpdatedAt.UTC().Format(time.RFC3339Nano),
		}
		if acct.CooldownUntil != nil {
			item.CooldownUntil = acct.CooldownUntil.UTC().Format(time.RFC3339Nano)
		}
		accounts = append(accounts, item)
	}
	return wire.AntigravityVaultSnapshot{
		StorageMode: string(snap.StorageMode),
		Revision:    snap.Revision,
		CurrentAccount: wire.AntigravityVaultCurrentAccount{
			Present:        snap.CurrentAccount.Present,
			Saved:          snap.CurrentAccount.Saved,
			AccountID:      snap.CurrentAccount.AccountID,
			Email:          snap.CurrentAccount.Email,
			DisplayName:    snap.CurrentAccount.DisplayName,
			Subject:        snap.CurrentAccount.Subject,
			AuthMethod:     snap.CurrentAccount.AuthMethod,
			AccountKeyHash: snap.CurrentAccount.AccountKeyHash,
			StorageMode:    string(snap.CurrentAccount.StorageMode),
			Revision:       snap.CurrentAccount.Revision,
		},
		Accounts:        accounts,
		Changed:         snap.Changed,
		Deduplicated:    snap.Deduplicated,
		TargetAccountID: snap.TargetAccountID,
		InvalidatedOk:   snap.InvalidatedOK,
	}
}

func encodeWireBucketCooldowns(cooldowns map[string]time.Time) json.RawMessage {
	if len(cooldowns) == 0 {
		return nil
	}
	encodedMap := make(map[string]string, len(cooldowns))
	for bucket, until := range cooldowns {
		if until.IsZero() {
			continue
		}
		encodedMap[bucket] = until.UTC().Format(time.RFC3339Nano)
	}
	if len(encodedMap) == 0 {
		return nil
	}
	raw, err := json.Marshal(encodedMap)
	if err != nil {
		return nil
	}
	return raw
}
