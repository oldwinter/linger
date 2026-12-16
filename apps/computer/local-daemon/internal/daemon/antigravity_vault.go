package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// serviceFeatureAntigravityVault in runner.welcome's service_features
// advertises that the Agent Service supports read-only execute:antigravity_vault
// inspection RPCs.
const (
	serviceFeatureAntigravityVault = "antigravity_vault"
	antigravityRefreshCoalesceTTL  = 15 * time.Second
)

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

// handleAntigravityVaultCommand runs a Computer-Owner-authorized read-only
// Antigravity inspection locally on the host (Orca accounts when Orca is
// running, or native agy CLI single-account status otherwise). Raw credentials
// are never read from OS Keychain or transmitted over the wire.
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
		return sendFailed("ANTIGRAVITY_VAULT_EXPIRED", "The Antigravity status command expired; try again.", true)
	case d.antigravityInspector == nil:
		return sendFailed("ANTIGRAVITY_VAULT_UNSUPPORTED", "Antigravity status inspection is not initialized on this Computer.", false)
	case request.Action != "list":
		return sendFailed("ANTIGRAVITY_VAULT_INVALID", "Antigravity account inspection is read-only.", false)
	}

	callCtx, cancel := context.WithTimeout(ctx, expiresAt.Sub(now))
	defer cancel()

	vaultEnv := d.antigravityVaultEnvironment()
	preInspect := d.maybeRequestAntigravityRefreshBeforeInspect(callCtx, vaultEnv)

	snapshot, execErr := d.antigravityInspector.Inspect(callCtx, vaultEnv)
	if execErr != nil {
		code, message, retryable := classifyAntigravityInspectError(execErr)
		slog.Warn("antigravity_vault.action_failed",
			"action", request.Action,
			"code", code,
			"retryable", retryable,
		)
		return sendFailed(code, message, retryable)
	}
	if preInspect == antigravityPreInspectUnknown {
		d.maybeRequestAntigravityRefreshFromSnapshot(snapshot)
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
		Snapshot:        wireAntigravityStatusSnapshot(snapshot),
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

func classifyAntigravityInspectError(err error) (code, message string, retryable bool) {
	if errors.Is(err, context.DeadlineExceeded) {
		return "ANTIGRAVITY_VAULT_TIMEOUT", "Antigravity status inspection timed out; try again.", true
	}
	return "ANTIGRAVITY_VAULT_FAILED", "Antigravity status inspection failed on this Computer.", true
}

func antigravityHostTargetKey(subject, email, accountKeyHash string) string {
	if sub := strings.TrimSpace(subject); sub != "" {
		return "sub:" + sub
	}
	if em := strings.ToLower(strings.TrimSpace(email)); em != "" {
		return "email:" + em
	}
	if hash := strings.TrimSpace(accountKeyHash); hash != "" {
		return "hash:" + hash
	}
	return ""
}

type antigravityPreInspectOutcome int

const (
	antigravityPreInspectUnknown antigravityPreInspectOutcome = iota
	antigravityPreInspectMatched
	antigravityPreInspectRefreshRequested
)

func (d *Daemon) requestAntigravityRefreshCoalesced(targetKey string) bool {
	if d == nil || d.antigravityRefresh == nil {
		return false
	}
	now := time.Now()
	if d.now != nil {
		now = d.now()
	}
	d.inventoryMu.Lock()
	if d.antigravityRefreshInFlight &&
		d.antigravityRefreshTarget == targetKey &&
		!d.antigravityRefreshRequestedAt.IsZero() &&
		now.Sub(d.antigravityRefreshRequestedAt) < antigravityRefreshCoalesceTTL {
		d.inventoryMu.Unlock()
		return true
	}
	d.antigravityRefreshSeq++
	d.antigravityRefreshInFlight = true
	d.antigravityRefreshInFlightSeq = d.antigravityRefreshSeq
	d.antigravityRefreshTarget = targetKey
	d.antigravityRefreshRequestedAt = now
	refreshFn := d.antigravityRefresh
	d.inventoryMu.Unlock()

	refreshFn()
	return true
}

func (d *Daemon) maybeRequestAntigravityRefreshBeforeInspect(ctx context.Context, env map[string]string) antigravityPreInspectOutcome {
	if d == nil || d.antigravityRefresh == nil {
		return antigravityPreInspectUnknown
	}
	d.inventoryMu.RLock()
	state := d.antigravityState
	lastProbedHost := d.antigravityLastProbedHostTarget
	d.inventoryMu.RUnlock()

	email, subject, accountKeyHash, known := provider.RefreshAndReadAntigravityHostActiveIdentity(ctx, env)
	if !known {
		return antigravityPreInspectUnknown
	}
	targetKey := antigravityHostTargetKey(subject, email, accountKeyHash)
	if state.present && state.status == "ready" {
		// An explicit custom wrapper (such as an account-locking wrapper)
		// has its own identity source distinct from the host Orca/Keychain
		// account; never fire urgent host-vs-wrapper probes in steady state.
		if provider.IsCustomAntigravityWrapperPath("", state.executableOverride) {
			return antigravityPreInspectMatched
		}
		if !provider.AntigravityAccountIdentityChanged(state.accountEmail, state.accountKeyHash, email, accountKeyHash) {
			return antigravityPreInspectMatched
		}
		if targetKey != "" && lastProbedHost == targetKey {
			return antigravityPreInspectMatched
		}
	}
	if d.requestAntigravityRefreshCoalesced(targetKey) {
		return antigravityPreInspectRefreshRequested
	}
	return antigravityPreInspectUnknown
}

func (d *Daemon) maybeRequestAntigravityRefreshFromSnapshot(snapshot provider.AntigravityStatusSnapshot) bool {
	if d == nil || d.antigravityRefresh == nil || snapshot.IdentityInconclusive || !snapshot.CurrentAccount.Present {
		return false
	}
	d.inventoryMu.RLock()
	state := d.antigravityState
	lastProbedHost := d.antigravityLastProbedHostTarget
	d.inventoryMu.RUnlock()

	targetKey := antigravityHostTargetKey(snapshot.CurrentAccount.Subject, snapshot.CurrentAccount.Email, "")
	if state.present && state.status == "ready" {
		if provider.IsCustomAntigravityWrapperPath("", state.executableOverride) {
			return false
		}
		snapEmail := strings.TrimSpace(snapshot.CurrentAccount.Email)
		if snapEmail == "" || strings.EqualFold(strings.TrimSpace(state.accountEmail), snapEmail) {
			return false
		}
		if targetKey != "" && lastProbedHost == targetKey {
			return false
		}
	}
	return d.requestAntigravityRefreshCoalesced(targetKey)
}

func wireAntigravityStatusSnapshot(snap provider.AntigravityStatusSnapshot) wire.AntigravityVaultSnapshot {
	accounts := make([]wire.AntigravityVaultAccount, 0, len(snap.Accounts))
	for _, acct := range snap.Accounts {
		isSelected := acct.IsSelected
		item := wire.AntigravityVaultAccount{
			ID:          acct.ID,
			Email:       acct.Email,
			DisplayName: acct.DisplayName,
			Subject:     acct.Subject,
			AuthMethod:  acct.AuthMethod,
			IsActive:    acct.IsActive,
			IsSelected:  &isSelected,
		}
		if len(acct.QuotaBuckets) > 0 {
			buckets := make([]wire.AntigravityQuotaBucket, 0, len(acct.QuotaBuckets))
			for _, b := range acct.QuotaBuckets {
				usedPct := b.UsedPercent
				if usedPct < 0 {
					usedPct = 0
				}
				if usedPct > 100 {
					usedPct = 100
				}
				wb := wire.AntigravityQuotaBucket{
					ID:          b.ID,
					Bucket:      b.Bucket,
					Window:      b.Window,
					UsedPercent: uint64(usedPct),
				}
				if b.ResetsAt != nil {
					wb.ResetsAt = b.ResetsAt.UTC().Format(time.RFC3339Nano)
				}
				buckets = append(buckets, wb)
			}
			item.QuotaBuckets = buckets
		}
		if acct.CreatedAt != nil {
			item.CreatedAt = acct.CreatedAt.UTC().Format(time.RFC3339Nano)
		}
		if acct.UpdatedAt != nil {
			item.UpdatedAt = acct.UpdatedAt.UTC().Format(time.RFC3339Nano)
		}
		accounts = append(accounts, item)
	}
	// The v2 wire schema is closed. Suppress the unverified current identity
	// so older Gateways cannot treat a stale native email as confirmation.
	if snap.IdentityInconclusive {
		snap.CurrentAccount = provider.AntigravityCurrentAccountInfo{StorageMode: snap.StorageMode}
	}
	return wire.AntigravityVaultSnapshot{
		Source:        snap.Source,
		OrcaInstalled: snap.OrcaInstalled,
		StorageMode:   string(snap.StorageMode),
		CurrentAccount: wire.AntigravityVaultCurrentAccount{
			Present:     snap.CurrentAccount.Present,
			AccountID:   snap.CurrentAccount.AccountID,
			Email:       snap.CurrentAccount.Email,
			DisplayName: snap.CurrentAccount.DisplayName,
			Subject:     snap.CurrentAccount.Subject,
			AuthMethod:  snap.CurrentAccount.AuthMethod,
			StorageMode: string(snap.CurrentAccount.StorageMode),
		},
		Accounts: accounts,
	}
}
