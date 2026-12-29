package collaboration

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

var (
	// ErrTargetComputerUnavailable covers missing, removed and unowned computers.
	ErrTargetComputerUnavailable = errors.New("target computer is unavailable")
	// ErrTargetComputerOffline means the owned computer is disconnected.
	ErrTargetComputerOffline = errors.New("target computer is offline")
	// ErrTargetComputerMismatch rejects a delivery outside the requested computer.
	ErrTargetComputerMismatch = errors.New("message recipients do not run on the selected computer")
)

// Serialize explicit sends with removal, ownership changes and disconnects.
// Do not reveal whether a foreign Computer exists.
func lockMessageComputer(ctx context.Context, queries *store.Queries, actor store.Actor, id string) error {
	if id == "" {
		return ErrTargetComputerUnavailable
	}
	computer, err := queries.LockAgentRuntimeLocalComputer(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrTargetComputerUnavailable
	}
	if err != nil {
		return err
	}
	if computer.OwnerTenantID != actor.TenantID || computer.OwnerActorID != actor.ID || computer.RemovedAt.Valid || computer.Status == "removed" {
		return ErrTargetComputerUnavailable
	}
	if computer.Status != "online" {
		return ErrTargetComputerOffline
	}
	return nil
}
