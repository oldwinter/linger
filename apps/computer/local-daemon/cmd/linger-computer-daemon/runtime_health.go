package main

import (
	"context"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/assignment"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

// Installation and update refresh the same inventory as runtime selection.
// Coalesce refreshes in one background reader, off the provider startup path.
type healthIdentity struct {
	kind, version, path, account, status string
	preferred, catalog                   bool
}

func diagnosticIdentity(d provider.RuntimeDiagnostic) healthIdentity {
	return healthIdentity{d.Type, d.Version, d.ExecutionPath, d.AccountKeyHash, d.Status, d.Preferred, len(d.Models) > 0}
}

func (c *controlController) queueHealth() {
	select {
	case c.healthRefresh <- struct{}{}:
	default:
	}
}

// An accepted Runner change can select an already-installed Runtime without
// changing discovery. Coalesce validated assignments; no Runner payload or
// identity crosses into the probe. Never block a Runner on a local check.
type healthAssignments struct {
	assignment.Store
	changed chan<- struct{}
}

func (s *healthAssignments) Apply(ctx context.Context, command assignment.Command, pid int) (assignment.Record, error) {
	record, err := s.Store.Apply(ctx, command, pid)
	if err == nil && record.State == "ready" {
		select {
		case s.changed <- struct{}{}:
		default:
		}
	}
	return record, err
}

func (c *controlController) monitorHealth(ctx context.Context, selectionChanged <-chan struct{}) {
	for {
		trigger := provider.HealthTriggerAutomatic
		select {
		case <-ctx.Done():
			return
		case <-c.healthRefresh:
		case <-c.manualHealthRefresh:
			trigger = provider.HealthTriggerManual
			c.diagnosticsMu.Lock()
			c.health = nil
			c.diagnosticsMu.Unlock()
		case <-selectionChanged:
			trigger = provider.HealthTriggerRuntimeSwitch
			c.diagnosticsMu.Lock()
			c.health = nil
			c.diagnosticsMu.Unlock()
		}
		for _, d := range c.diagnosticsSnapshot() {
			if ctx.Err() != nil {
				return
			}
			key := diagnosticIdentity(d)
			c.diagnosticsMu.RLock()
			_, cached := c.health[key]
			c.diagnosticsMu.RUnlock()
			if cached {
				continue
			}
			h := provider.OfflineRuntimeHealth(ctx, d)
			h.Trigger = trigger
			if ctx.Err() != nil {
				return
			}
			c.diagnosticsMu.Lock()
			for _, latest := range c.diagnostics {
				if diagnosticIdentity(latest) == key {
					if c.health == nil {
						c.health = make(map[healthIdentity]provider.RuntimeHealth)
					}
					c.health[key] = h
					break
				}
			}
			c.diagnosticsMu.Unlock()
		}
		if c.healthUpdated != nil && ctx.Err() == nil {
			c.healthUpdated(c.diagnosticsSnapshot())
		}
	}
}

// Only coarse evidence codes leave the Daemon over its local control API.
func (c *controlController) healthSnapshot() map[string]provider.RuntimeHealth {
	c.diagnosticsMu.RLock()
	defer c.diagnosticsMu.RUnlock()
	snapshot := map[string]provider.RuntimeHealth{}
	for _, d := range c.diagnostics {
		if h, ok := c.health[diagnosticIdentity(d)]; ok {
			snapshot[d.Type] = c.daemon.ProjectRuntimeHealth(h)
		}
	}
	return snapshot
}
