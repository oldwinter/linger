package plugins

import (
	"context"
	"encoding/json"
	"log/slog"
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// Only local stdio servers can advertise this extension. The browser URL
// and device code never enter an Agent's tool list or the control plane.
func browserAuthorizationState(raw json.RawMessage) string {
	var init struct {
		Capabilities struct {
			Experimental struct {
				Authorization struct {
					State string `json:"state"`
				} `json:"io.linger/authorization"`
			} `json:"experimental"`
		} `json:"capabilities"`
	}
	if json.Unmarshal(raw, &init) == nil {
		state := init.Capabilities.Experimental.Authorization.State
		switch state {
		case "required", "partial", "ready":
			return state
		}
	}
	return ""
}

// An empty connector names the plugin's own runtime.
type connectorKey struct{ plugin, connector string }
type browserAuthorization struct {
	grant      uint64
	cancel     context.CancelFunc
	failed     bool
	http       bool
	reaped     chan struct{}
	mu         sync.Mutex
	session    *stdioRPCSession
	stopping   bool
	cleanupErr error
}

func (j *browserAuthorization) attachSession(s *stdioRPCSession) {
	j.mu.Lock()
	j.session = s
	stopping := j.stopping
	j.mu.Unlock()
	if stopping && s != nil {
		s.stop()
	}
}

func (j *browserAuthorization) stop() {
	j.mu.Lock()
	j.stopping = true
	s := j.session
	j.mu.Unlock()
	j.cancel()
	if s != nil {
		s.stop()
	}
}

func (j *browserAuthorization) isStopping() bool {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.stopping
}

func (j *browserAuthorization) setCleanupErr(err error) {
	j.mu.Lock()
	j.cleanupErr = err
	j.mu.Unlock()
}

func (j *browserAuthorization) getCleanupErr() error {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.cleanupErr
}

func (j *browserAuthorization) getSession() *stdioRPCSession {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.session
}

// Close stops outstanding sign-ins when this Computer exits.
func (m *Manager) Close() {
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	m.pruneChannels(nil)
	m.wrappingKey = nil
	m.oauthClient.CloseIdleConnections()
	for key, job := range m.authorizations {
		_ = m.stopAuthorizationLocked(key, job)
	}
	for id, job := range m.installs {
		job.cancel()
		delete(m.installs, id)
	}
	for key, job := range m.drainingAuths {
		job.stop()
		if !job.http {
			select {
			case <-job.reaped:
				if s := job.getSession(); s != nil {
					select {
					case <-s.reaped:
						delete(m.drainingAuths, key)
					case <-time.After(2 * time.Second):
					}
				} else if job.getCleanupErr() == nil {
					delete(m.drainingAuths, key)
				}
			case <-time.After(2 * time.Second):
			}
		} else {
			delete(m.drainingAuths, key)
		}
	}
}

func (m *Manager) hasAuthorizationProcess(pluginID string) bool {
	for key := range m.drainingAuths {
		if key.plugin == pluginID {
			return true
		}
	}
	return false
}

func (m *Manager) stopAuthorizationLocked(key connectorKey, job *browserAuthorization) error {
	if job == nil {
		return nil
	}
	job.stop()
	if m.authorizations[key] == job {
		delete(m.authorizations, key)
	}
	if job.http {
		return nil
	}
	m.drainingAuths[key] = job
	select {
	case <-job.reaped:
		if err := job.getCleanupErr(); err != nil {
			m.watchDrainingAuthorization(key, job)
			return err
		}
		if m.drainingAuths[key] == job {
			delete(m.drainingAuths, key)
		}
		return nil
	case <-time.After(2 * time.Second):
		m.watchDrainingAuthorization(key, job)
		return mcpproxy.ErrCleanupUnconfirmed
	}
}

func (m *Manager) watchDrainingAuthorization(key connectorKey, job *browserAuthorization) {
	go func() {
		<-job.reaped
		if s := job.getSession(); s != nil {
			<-s.reaped
		}
		m.writeMu.Lock()
		if m.drainingAuths[key] == job {
			delete(m.drainingAuths, key)
		}
		m.writeMu.Unlock()
	}()
}

// Called under writeMu after matching the installed package fingerprint.
func (m *Manager) authorizeConnector(p resolvedPlugin, id string, allow bool) (wire.PluginDiagnostic, error) {
	if p.diagnostic.Enabled {
		for _, c := range p.connectors {
			if c.spec.ID != id || c.diagnostic.Authorization == "" {
				continue
			}
			isHTTP := c.spec.Transport == "http"
			if (isHTTP && c.spec.AuthEnv != "") || (!isHTTP && !p.spec.mayRunLocally(allow)) {
				continue
			}
			key := connectorKey{p.spec.ID, id}
			if !isHTTP && m.drainingAuths[key] != nil {
				return wire.PluginDiagnostic{}, &PluginError{
					Code:      CodeProbeFailed,
					Message:   "Previous connector sign-in cleanup is still pending. Retry shortly.",
					Retryable: true,
				}
			}
			if job := m.authorizations[key]; job == nil || job.failed {
				// A first HTTP login will need to save a grant even when the
				// connector has no credentials yet. Stdio handles its own login.
				if isHTTP && m.vaultUnavailable {
					if _, err := m.retryVault(); err != nil {
						return wire.PluginDiagnostic{}, err
					}
					if m.vaultUnavailable {
						return wire.PluginDiagnostic{}, lockedCredentialsError()
					}
				}
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
				job = &browserAuthorization{grant: p.grant, cancel: cancel, http: isHTTP, reaped: make(chan struct{})}
				m.authorizations[key] = job
				m.mutationSeq++
				go m.runAuthorization(ctx, key, job, c, p.localGrant)
			}
			m.publishAttempt(key.plugin)
			return m.ownerDiagnostic(m.active[key.plugin]), nil
		}
	}
	return wire.PluginDiagnostic{}, &PluginError{Code: CodeInvalidConfig, Message: "Enable a connector that supports browser authorization first."}
}

func (m *Manager) runAuthorization(ctx context.Context, key connectorKey, job *browserAuthorization, c resolvedConnector, localGrant uint64) {
	var grant oauthGrant
	var closeErr error
	ok := false
	if job.http {
		if c.diagnostic.Authorization == "ready" {
			c.challenge = probeHTTPMCP(ctx, c.spec, "").challenge
		}
		var err error
		grant, err = m.browserLogin(ctx, c.spec.URL, c.challenge)
		if err == nil {
			result := probeHTTPMCP(ctx, c.spec, grant.Access)
			ok = result.status == "ready" && len(result.tools) > 0
		}
	} else if m.canLaunch(key.plugin, localGrant) {
		session, initErr, initCloseErr := startStdioMCPSessionAttached(ctx, c.executablePath, c.spec.Args, c.env, job.attachSession)
		if initErr != nil {
			closeErr = initCloseErr
			if closeErr != nil {
				job.setCleanupErr(closeErr)
				slog.Warn("local_plugin.authorization_cleanup_unconfirmed", "plugin_id", key.plugin, "connector_id", key.connector, "error", closeErr)
			}
		} else {
			if session.authorization != "" && ctx.Err() == nil && !job.isStopping() {
				_, err := session.call(ctx, "io.linger/authorize", struct{}{})
				ok = err == nil
			}
			closeErr = session.close()
			if closeErr != nil {
				ok = false
				job.setCleanupErr(closeErr)
				slog.Warn("local_plugin.authorization_cleanup_unconfirmed", "plugin_id", key.plugin, "connector_id", key.connector, "error", closeErr)
			}
		}
	}
	defer job.cancel()
	// Signal cleanup completion before acquiring writeMu so stopAuthorizationLocked
	// can wait on job.reaped without deadlocking.
	close(job.reaped)
	m.writeMu.Lock()
	if closeErr != nil && !job.http && m.drainingAuths[key] == nil {
		m.drainingAuths[key] = job
		m.watchDrainingAuthorization(key, job)
	}
	if m.authorizations[key] != job {
		m.writeMu.Unlock()
		return
	}
	if ok && ctx.Err() == nil && !job.http {
		state, err := m.loadGrants()
		entry := state.Plugins[key.plugin]
		ok = err == nil && entry.enabled() && m.active[key.plugin].grant == job.grant && m.authorizations[key] == job
		if ok && len(entry.AccessIssues[key.connector].Tools) > 0 {
			delete(entry.AccessIssues, key.connector)
			ok = m.writeStore(state) == nil
		}
	}
	if ok && ctx.Err() == nil && (!job.http || m.saveOAuth(key, job, grant)) {
		delete(m.authorizations, key)
	} else {
		job.failed = true
	}
	m.publishAttempt(key.plugin)
	m.invalidateConnectorProbes(key.plugin)
	m.writeMu.Unlock()
	if m.onChanged != nil {
		refresh, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		m.onChanged(refresh)
	}
}

// A stored grant can change before it appears in the live inventory. Fence
// outstanding listings even when no active session matches the stored one.
func (m *Manager) invalidateConnectorProbes(pluginID string) {
	m.mutationSeq++
	m.probes.forget(pluginID)
	m.lastScan = time.Time{}
}

func (m *Manager) reconcileAuthorizations(next map[string]resolvedPlugin, allow bool) {
	for key, job := range m.authorizations {
		p := next[key.plugin]
		// A runtime signs in before it is enabled.
		if (!p.spec.mayRunLocally(allow) && !job.http) || (!p.diagnostic.Enabled && key.connector != "") || p.grant != job.grant {
			_ = m.stopAuthorizationLocked(key, job)
		}
	}
	for id, job := range m.installs {
		if spec := next[id].spec; !spec.mayRunLocally(allow) || spec.fingerprint != job.fingerprint {
			job.cancel()
			delete(m.installs, id)
		}
	}
	for id, p := range next {
		m.projectAuthorization(&p)
		next[id] = p
	}
}

// Update live bridges immediately without waiting for another tools/list.
func (m *Manager) publishAttempt(id string) {
	p, ok := m.active[id]
	if !ok {
		return
	}
	m.projectAuthorization(&p)
	next := maps.Clone(m.active)
	next[id] = p
	m.cacheMu.Lock()
	m.active = next
	// A fast status push reads this same immutable publication before the next probe.
	if snapshot := m.inventory.PluginInventory; snapshot != nil {
		for i, diag := range snapshot.Plugins {
			if diag.ID == id {
				inv := *snapshot
				inv.Plugins = slices.Clone(snapshot.Plugins)
				inv.Plugins[i].Connectors = p.diagnostic.Connectors
				inv.Plugins[i].SignIn = p.diagnostic.SignIn
				inv.Plugins[i].Install = p.diagnostic.Install
				m.inventory.PluginInventory = &inv
				break
			}
		}
	}
	m.cacheMu.Unlock()
}

func (m *Manager) projectAuthorization(p *resolvedPlugin) {
	p.diagnostic.SignIn = m.signInState(*p)
	p.diagnostic.Install = m.installState(*p)
	p.diagnostic.Connectors = slices.Clone(p.diagnostic.Connectors)
	p.connectors = slices.Clone(p.connectors)
	for i := range p.connectors {
		p.connectors[i].failedAttempt = nil
		c := &p.diagnostic.Connectors[i]
		c.AuthorizationAttempt = ""
		if job := m.authorizations[connectorKey{p.spec.ID, c.ID}]; job != nil {
			c.AuthorizationAttempt = "pending"
			if job.failed {
				c.AuthorizationAttempt = "failed"
				p.connectors[i].failedAttempt = job
			}
		}
	}
}
