package daemon

import (
	"log/slog"
	"sync"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/gitgateway"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

// GitGatewayServiceOptions configures the host-side scoped Git/GitHub gateway
// coordinator owned by the Local Computer Daemon.
type GitGatewayServiceOptions struct {
	Policy gitgateway.Policy
	Tokens gitgateway.TokenSource
	Logger *slog.Logger
}

// GitGatewayService lazily starts and manages the host-side loopback
// gitgateway.Proxy and mints per-Operation provider.GitGatewayBinding leases.
// It remains fail-closed (disabled) unless explicitly enabled by host Sponsor
// policy, and never exposes host credentials or policy toggles to Agent CLIs.
type GitGatewayService struct {
	mu     sync.Mutex
	policy gitgateway.Policy
	tokens gitgateway.TokenSource
	logger *slog.Logger
	proxy  *gitgateway.Proxy
	closed bool
}

// NewGitGatewayService constructs a host-side GitGatewayService.
func NewGitGatewayService(opts GitGatewayServiceOptions) *GitGatewayService {
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &GitGatewayService{
		policy: opts.Policy.Normalized(),
		tokens: opts.Tokens,
		logger: logger,
	}
}

// UpdatePolicy updates the normalized gateway policy and propagates it to any
// running loopback proxy.
func (s *GitGatewayService) UpdatePolicy(policy gitgateway.Policy) {
	if s == nil {
		return
	}
	norm := policy.Normalized()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.policy = norm
	s.proxy.UpdatePolicy(norm)
}

// AllowedRepos returns the allowlisted canonical "owner/repo" entries when the
// gateway is enabled, or nil when disabled (for read-only SandboxPassport).
func (s *GitGatewayService) AllowedRepos() []string {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || !s.policy.Enabled || airgap.Enabled() {
		return nil
	}
	return append([]string(nil), s.policy.AllowedRepos...)
}

// ProjectRuntimeHealth adds the current host allowlist to an offline snapshot.
// This is policy scope, never evidence of a live lease or sandbox enforcement.
func (d *Daemon) ProjectRuntimeHealth(h provider.RuntimeHealth) provider.RuntimeHealth {
	if h.SandboxPassport == nil {
		return h
	}
	p := *h.SandboxPassport
	p.GitGatewayRepos = nil
	if d != nil {
		p.GitGatewayRepos = d.gitGateway.AllowedRepos()
	}
	if p.Enforced {
		p.Enforced = false
		p.DegradedReason = "enforcement_unverified"
	}
	if airgap.Enabled() {
		p.NetworkMode = string(sandbox.NetworkModeAirgapBlocked)
	}
	p = sandbox.SanitizePassport(p)
	h.SandboxPassport = &p
	return h
}

// BindOperation mints an ephemeral per-Operation GitGatewayBinding when the
// gateway is enabled, or returns (nil, nil) when disabled.
func (s *GitGatewayService) BindOperation(operationID, agentID string, readOnlySweep bool) (*provider.GitGatewayBinding, error) {
	if s == nil {
		return nil, nil
	}
	s.mu.Lock()
	if s.closed || !s.policy.Enabled || len(s.policy.AllowedRepos) == 0 || airgap.Enabled() {
		s.mu.Unlock()
		return nil, nil
	}
	proxy := s.proxy
	if proxy == nil {
		created, err := gitgateway.NewProxy(gitgateway.ProxyOptions{
			Policy: s.policy,
			Tokens: s.tokens,
			Logger: s.logger,
		})
		if err != nil {
			s.mu.Unlock()
			return nil, err
		}
		s.proxy = created
		proxy = created
	}
	s.mu.Unlock()

	lease, err := proxy.MintLease(gitgateway.OperationLeaseSpec{
		OperationID:   operationID,
		AgentID:       agentID,
		ReadOnlySweep: readOnlySweep,
	})
	if err != nil {
		return nil, err
	}
	return &provider.GitGatewayBinding{
		GitBaseURL:       lease.GitBaseURL,
		APIBaseURL:       lease.APIBaseURL,
		CapabilityToken:  lease.CapabilityToken,
		ReadOnlySweep:    lease.ReadOnlySweep,
		AllowedRepos:     lease.AllowedRepos,
		GlobalConfigPath: lease.GlobalConfigPath,
		AuthHeaderPath:   lease.AuthHeaderPath,
		LeaseDir:         lease.LeaseDir,
		Release:          lease.Release,
	}, nil
}

// Close shuts down the loopback proxy and revokes all active capability leases.
func (s *GitGatewayService) Close() {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.closed = true
	proxy := s.proxy
	s.proxy = nil
	s.mu.Unlock()
	if proxy != nil {
		_ = proxy.Close()
	}
}
