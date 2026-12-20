package app

import (
	"context"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
)

// onLocalComputerOnlineInterruptResume subscribes to Local Computer online
// observations. When a Computer reports online status, it schedules bounded,
// deduplicated background sweeps for L2 Room/Document recovery (first, higher
// priority) and Delegated Tasks without ever blocking or aborting the enclosing
// runtime-state transaction.
func (a *App) onLocalComputerOnlineInterruptResume(_ context.Context, _ pgx.Tx, computer agentruntimestate.LocalComputer) error {
	if a == nil {
		return nil
	}
	if computer.Status != "online" || strings.TrimSpace(computer.ComputerID) == "" {
		return nil
	}
	if a.restartResume != nil {
		a.restartResume.OnComputerOnline(computer.Owner.TenantID, computer.ComputerID)
	}
	if a.interruptReconnectTrigger != nil {
		a.interruptReconnectTrigger.Trigger(computer.Owner.TenantID, computer.ComputerID)
	}
	return nil
}

// onLocalComputerOfflineInterruptResume clears cached per-Computer online
// settle timestamps when a Computer disconnects or requires upgrade so the
// next reconnect enforces a fresh settle window and accurate staleness check.
func (a *App) onLocalComputerOfflineInterruptResume(_ context.Context, computer agentruntimestate.LocalComputer) error {
	if a == nil || computer.Status == "online" || strings.TrimSpace(computer.ComputerID) == "" {
		return nil
	}
	if a.restartResume != nil {
		a.restartResume.OnComputerOffline(computer.ComputerID)
	}
	return nil
}
