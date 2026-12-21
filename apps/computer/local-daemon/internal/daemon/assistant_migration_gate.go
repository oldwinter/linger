package daemon

import (
	"strings"
	"sync"
)

// TryAcquireAgentMigrationLock acquires a per-agent mutual-exclusion gate shared
// with handleOperationStart. It acquires admissionMu then activeMu (matching
// handleOperationStart's lock ordering), rejects if any Operation for agentID
// is already active or another migration for agentID is in flight, and releases
// admissionMu immediately once the migration claim is recorded so unrelated
// assistants are never stalled during file copies.
func (d *Daemon) TryAcquireAgentMigrationLock(agentID string) (func(), bool) {
	if d == nil {
		return func() {}, true
	}
	trimmed := strings.TrimSpace(agentID)
	if trimmed == "" {
		return nil, false
	}
	d.admissionMu.Lock()
	d.activeMu.Lock()
	for _, active := range d.activeOperations {
		if active != nil && strings.TrimSpace(active.identity.AgentID) == trimmed {
			d.activeMu.Unlock()
			d.admissionMu.Unlock()
			return nil, false
		}
	}
	if d.migratingAgents[trimmed] > 0 {
		d.activeMu.Unlock()
		d.admissionMu.Unlock()
		return nil, false
	}
	if d.migratingAgents == nil {
		d.migratingAgents = make(map[string]int)
	}
	d.migratingAgents[trimmed]++
	d.activeMu.Unlock()
	d.admissionMu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			d.activeMu.Lock()
			if d.migratingAgents != nil {
				if d.migratingAgents[trimmed] <= 1 {
					delete(d.migratingAgents, trimmed)
				} else {
					d.migratingAgents[trimmed]--
				}
			}
			d.activeMu.Unlock()
		})
	}, true
}
