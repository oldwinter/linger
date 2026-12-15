package daemon

import (
	"encoding/json"
	"strings"

	bridgeproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
)

// ActiveOperationSummary exposes read-only metadata for a currently running
// Operation so Resource Manager can correlate process trees without mutating
// runner lifecycle state.
type ActiveOperationSummary struct {
	OperationID string
	AgentID     string
	RunnerID    string
	RuntimeType string
	TenantID    string
	QueueWaitMs uint64
}

// ActiveOperationsSnapshot returns a point-in-time list of active Operations.
func (d *Daemon) ActiveOperationsSnapshot() []ActiveOperationSummary {
	if d == nil {
		return nil
	}
	d.activeMu.Lock()
	defer d.activeMu.Unlock()
	if len(d.activeOperations) == 0 {
		return nil
	}
	out := make([]ActiveOperationSummary, 0, len(d.activeOperations))
	for opID, active := range d.activeOperations {
		if active == nil {
			continue
		}
		var waitMs uint64
		if active.queueWaitMs != nil {
			waitMs = *active.queueWaitMs
		}
		out = append(out, ActiveOperationSummary{
			OperationID: opID,
			AgentID:     active.identity.AgentID,
			RunnerID:    active.identity.RunnerID,
			RuntimeType: active.identity.RuntimeType,
			TenantID:    active.identity.TenantID,
			QueueWaitMs: waitMs,
		})
	}
	return out
}

// CancelOperationByID cancels an active Operation through the canonical
// handleOperationCancel path and triggers lineage reaping for lingering
// descendants when needed.
func (d *Daemon) CancelOperationByID(opID, reason string) (bool, bridgeproc.ReapReport, error) {
	opID = strings.TrimSpace(opID)
	if d == nil || opID == "" {
		return false, bridgeproc.ReapReport{}, nil
	}
	if strings.TrimSpace(reason) == "" {
		reason = "Stopped from Resource Manager"
	}

	d.activeMu.Lock()
	active := d.activeOperations[opID]
	var identity OperationIdentity
	found := false
	if active != nil {
		identity = active.identity
		found = true
	}
	d.activeMu.Unlock()

	if found {
		payload, _ := json.Marshal(map[string]string{"reason": reason})
		cmd := protocol.Command{
			Type:               protocol.CommandOperationCancel,
			ProtocolVersion:    identity.ProtocolVersion,
			HostAccess:         identity.HostAccess,
			TenantID:           identity.TenantID,
			RunnerID:           identity.RunnerID,
			OwnerActorID:       identity.OwnerActorID,
			RegistrationID:     identity.RegistrationID,
			AssignmentRevision: identity.AssignmentRevision,
			AgentID:            identity.AgentID,
			OperationID:        identity.OperationID,
			ConnectionEpoch:    identity.ConnectionEpoch,
			RunnerRevision:     identity.RunnerRevision,
			Generation:         identity.Generation,
			ExecutionLeaseID:   identity.ExecutionLeaseID,
			WorkspaceGrantID:   identity.WorkspaceGrantID,
			RuntimeType:        identity.RuntimeType,
			Payload:            payload,
		}
		if err := d.handleOperationCancel(cmd); err != nil {
			return true, bridgeproc.ReapReport{}, err
		}
	}

	reap := bridgeproc.ReapOperationLineage(opID, "")
	return found || reap.Matched > 0, reap, nil
}
