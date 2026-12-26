package daemon

import (
	"net/url"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
)

const runCommunicationWelcomeFeature = "run_communication"

// observeRunCommunicationWelcome records the server identity and any explicit
// welcome feature before provider.prepare can run. A validated capability is
// retained across transient reconnects to the same endpoint, while a different
// endpoint starts cold and must prove the grant again.
func (d *Daemon) observeRunCommunicationWelcome(command protocol.Command) {
	serverID := d.runCommunicationServerIdentity(command)
	d.runCommunicationMu.Lock()
	defer d.runCommunicationMu.Unlock()
	if serverID != d.runCommunicationServerID && (serverID != "" || d.runCommunicationServerID != "") {
		d.runCommunicationServerCapable = false
		d.runCommunicationContextGrants = nil
		d.runCommunicationServerID = serverID
	}
	if serverID == "" && d.runCommunicationServerID == "" && d.runCommunicationServerCapable {
		// An endpoint-less welcome cannot establish that this is the same
		// server after reconnect, so fail closed instead of carrying a grant
		// into an unknown TeamHub instance.
		d.runCommunicationServerCapable = false
		d.runCommunicationContextGrants = nil
	}
	if serverID != "" {
		d.runCommunicationServerID = serverID
	}
	for _, feature := range command.ServiceFeatures {
		if strings.TrimSpace(feature) == runCommunicationWelcomeFeature {
			d.runCommunicationServerCapable = true
			break
		}
	}
}

func (d *Daemon) runCommunicationServerIdentity(command protocol.Command) string {
	if origin := strings.TrimRight(strings.TrimSpace(d.gatewayOrigin), "/"); origin != "" {
		return origin
	}
	if raw := strings.TrimSpace(command.ContextContentURL); raw != "" {
		if parsed, err := url.Parse(raw); err == nil && parsed.Scheme != "" && parsed.Host != "" {
			return strings.ToLower(parsed.Scheme) + "://" + strings.ToLower(parsed.Host)
		}
	}
	return ""
}

// observeRunCommunicationGrant stores the outcome for one Room context. A
// missing grant is explicit for that context, so a later ExternalNonOwner run
// does not inherit shaping from another Room. Non-Room operations are ignored.
func (d *Daemon) observeRunCommunicationGrant(contextKey string, granted bool) {
	if _, _, ok := parseMetaRoomContextKey(contextKey); !ok {
		return
	}
	d.runCommunicationMu.Lock()
	defer d.runCommunicationMu.Unlock()
	if d.runCommunicationContextGrants == nil {
		d.runCommunicationContextGrants = make(map[string]bool)
	}
	if _, exists := d.runCommunicationContextGrants[contextKey]; !exists && len(d.runCommunicationContextGrants) >= 1024 {
		// Context keys are bounded to avoid retaining an unbounded history. A
		// later run can repopulate an evicted context with its next grant.
		d.runCommunicationContextGrants = make(map[string]bool)
	}
	d.runCommunicationContextGrants[contextKey] = granted
	if granted {
		d.runCommunicationServerCapable = true
	}
}

// runCommunicationPrepareAllowed applies the cold-start, reconnect, and
// per-context rules for PrepareOnly shaping. A context explicitly observed
// without a grant stays unshaped even when another Room has proved support.
func (d *Daemon) runCommunicationPrepareAllowed(contextKey string) bool {
	d.runCommunicationMu.Lock()
	defer d.runCommunicationMu.Unlock()
	if granted, observed := d.runCommunicationContextGrants[contextKey]; observed && !granted {
		return false
	}
	return d.runCommunicationServerCapable
}
