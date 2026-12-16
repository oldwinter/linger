package reminder

// A Local Computer admits the events it observes on its owner's machine, such
// as a herdr agent pane, the way a connection grant admits app data.

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// ErrComputerRemoved reports that the Local Computer behind queued data is
// removed or no longer the Human's.
var ErrComputerRemoved = errors.New("local computer no longer belongs to the human")

// CheckComputer returns ErrComputerRemoved unless computerID is an enrolled
// Local Computer the Human still owns.
func CheckComputer(ctx context.Context, queries *store.Queries, tenantID, ownerActorID, computerID string) error {
	computer, err := queries.GetAgentRuntimeLocalComputer(ctx, computerID)
	if errors.Is(err, pgx.ErrNoRows) ||
		err == nil && (computer.RemovedAt.Valid || computer.OwnerTenantID != tenantID || computer.OwnerActorID != ownerActorID) {
		return ErrComputerRemoved
	}
	return err
}

// CheckWebhookEndpoint returns ErrWebhookRevoked unless webhookID is an
// enabled Webhook Endpoint owned by ownerActorID in tenantID.
func CheckWebhookEndpoint(ctx context.Context, queries *store.Queries, tenantID, ownerActorID, webhookID string) error {
	enabled, err := queries.IsWebhookEndpointAuthorized(ctx, store.IsWebhookEndpointAuthorizedParams{
		ID:           webhookID,
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && !enabled) {
		return ErrWebhookRevoked
	}
	return err
}

// CheckWebhookEndpointLocked verifies webhook endpoint authorization while
// holding FOR SHARE on the webhook_endpoints row until transaction commit so
// concurrent Disconnect/Delete settlement (which takes FOR UPDATE before
// scanning wakes and running routine_runs) never misses an uncommitted Run or
// deletes the endpoint while a routing transaction is writing routine_runs.
func CheckWebhookEndpointLocked(ctx context.Context, queries *store.Queries, tenantID, ownerActorID, webhookID string) error {
	enabled, err := queries.LockWebhookEndpointAuthorizedForShare(ctx, store.LockWebhookEndpointAuthorizedForShareParams{
		ID:           webhookID,
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && !enabled) {
		return ErrWebhookRevoked
	}
	return err
}

// CheckPendingWakeAuthorized reports whether a stored proactive pending wake's
// authority (Local Computer, Webhook Endpoint, or app connection grant) still
// admits delivery.
func CheckPendingWakeAuthorized(ctx context.Context, queries *store.Queries, wake store.ProactivePendingWake) (bool, error) {
	if wake.WebhookEndpointID.Valid {
		err := CheckWebhookEndpoint(ctx, queries, wake.TenantID, wake.AuthorActorID, wake.WebhookEndpointID.String)
		if errors.Is(err, ErrWebhookRevoked) {
			return false, nil
		}
		return err == nil, err
	}
	return WakeAuthorized(ctx, queries, wake.Source, wake.TenantID, wake.AuthorActorID, wake.AgentActorID, wake.ConnectionGrant, wake.LocalComputerID)
}

// WakeAuthorized reports whether a queued wake's authority still admits it: the
// Local Computer that observed its event, still owned by the Human who speaks
// the wake, or else the exact connection grant generation, for this tenant and
// AnotherMe. An event wake needs one of the two; other wakes need neither.
func WakeAuthorized(ctx context.Context, queries *store.Queries, source, tenantID, authorID, agentID string, connectionGrant []byte, computerID pgtype.Text) (bool, error) {
	if computerID.Valid {
		err := CheckComputer(ctx, queries, tenantID, authorID, computerID.String)
		if errors.Is(err, ErrComputerRemoved) {
			return false, nil
		}
		return err == nil, err
	}
	var grant *GrantReference
	if len(connectionGrant) > 0 {
		if err := json.Unmarshal(connectionGrant, &grant); err != nil {
			return false, err
		}
	}
	if source != SourceEvent && grant == nil {
		return true, nil
	}
	err := grant.CheckForOwner(ctx, queries, authorID)
	if errors.Is(err, ErrGrantRevoked) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return grant.TenantID == tenantID && grant.AgentActorID == agentID, nil
}

func checkOptionalWebhookEndpointLocked(ctx context.Context, queries *store.Queries, tenantID, ownerActorID, webhookEndpointID string) error {
	hookID := strings.TrimSpace(webhookEndpointID)
	if hookID == "" {
		return nil
	}
	return CheckWebhookEndpointLocked(ctx, queries, tenantID, ownerActorID, hookID)
}
