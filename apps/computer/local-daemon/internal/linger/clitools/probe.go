package clitools

import (
	"context"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

// Status is the catalog snapshot for a Computer at the last scan.
type Status struct {
	CheckedAt     time.Time     `json:"checked_at"`
	OS            string        `json:"os"`
	AirgapEnabled bool          `json:"airgap_enabled"`
	Prerequisites Prerequisites `json:"prerequisites"`
	Tools         []Entry       `json:"tools"`
}

// Status serializes scans per Computer and invalidates cached results when
// Airgap changes or a tool installation completes during a scan.
func (m *Manager) Status(ctx context.Context, refresh bool) (Status, error) {
	select {
	case m.scan <- struct{}{}:
		defer func() { <-m.scan }()
	case <-ctx.Done():
		return Status{}, ctx.Err()
	}
	// A successful job can finish while the version probes are running.
	// Never pair pre-install binaries with post-install job IDs. Retries
	// share the original scan budget, including when several jobs finish.
	scanCtx, cancel := context.WithTimeout(ctx, 7*time.Second)
	defer cancel()
	m.mu.Lock()
	for refresh || m.cached == nil || time.Since(m.cached.CheckedAt) > 30*time.Second || m.cached.AirgapEnabled != airgap.Enabled() {
		generation := m.generation
		m.mu.Unlock()
		snapshot := m.inspect(scanCtx)
		m.mu.Lock()
		// Slow optional probes may time out without invalidating the
		// installed-tool inventory. Only retry an obsolete snapshot.
		if ctx.Err() == nil && generation == m.generation && snapshot.AirgapEnabled == airgap.Enabled() {
			m.cached = &snapshot
			break
		}
		if err := scanCtx.Err(); err != nil {
			m.mu.Unlock()
			return Status{}, err
		}
	}
	defer m.mu.Unlock()
	result := *m.cached
	result.Tools = slices.Clone(result.Tools)
	for i := range result.Tools {
		e := &result.Tools[i]
		e.ActiveJobID = m.active[e.ID]
	}
	return result, ctx.Err()
}

func (m *Manager) inspect(ctx context.Context) Status {
	path := m.opts.Path()
	s := Status{CheckedAt: time.Now().UTC(), OS: runtime.GOOS, AirgapEnabled: airgap.Enabled(), Tools: make([]Entry, len(catalog))}
	pre := &s.Prerequisites
	pre.Brew.Path = find(path, "brew")
	pre.NPM.Path = find(path, "npm")
	pre.Brew.Installed = pre.Brew.Path != ""
	pre.NPM.Installed = pre.NPM.Path != ""
	var wg sync.WaitGroup
	prePath := path
	wg.Go(func() { pre.Brew.Version = m.version(ctx, prePath, pre.Brew.Path, "brew") })
	wg.Go(func() { pre.NPM.Version = m.version(ctx, prePath, pre.NPM.Path, "npm") })
	pre.NPM.GlobalBin = m.npmBin(ctx, path)
	if pre.NPM.GlobalBin != "" {
		path += string(os.PathListSeparator) + pre.NPM.GlobalBin
		if m.opts.CacheNPMBin != nil {
			m.opts.CacheNPMBin(pre.NPM.GlobalBin)
		}
	}
	for i, r := range catalog {
		e := Entry{ID: r.id, Binary: r.id, DisplayName: r.name, Category: r.category, Featured: r.featured, LoginCommand: r.login, SandboxLoginCommand: r.sandboxLogin, ContextSource: "native", AuthState: "unknown", SandboxReachability: "not_installed", SupportedInstallers: r.installers()}
		if r.login == "" {
			e.AuthState = "not_applicable"
		}
		e.BinaryPath = find(path, r.id)
		e.Installed = e.BinaryPath != ""
		for _, installer := range e.SupportedInstallers {
			if (installer == "brew" && pre.Brew.Installed) || (installer == "npm" && pre.NPM.Installed) {
				e.PreferredInstaller = installer
				break
			}
		}
		e.InstallBlockedReason = e.installBlockedReason(s.AirgapEnabled)
		e.CanInstall = e.InstallBlockedReason == ""
		if e.PreferredInstaller == "" && len(e.SupportedInstallers) > 0 {
			e.PreferredInstaller = e.SupportedInstallers[0]
		}
		s.Tools[i] = e
	}
	home, _ := os.UserHomeDir()
	var installed []string
	for i, r := range catalog {
		e := &s.Tools[i]
		if !e.Installed {
			continue
		}
		installed = append(installed, r.id)
		wg.Go(func() { e.Version = m.version(ctx, path, e.BinaryPath, e.ID) })
		wg.Go(func() { m.authenticate(ctx, path, home, r, e, s.AirgapEnabled) })
		if e.ID == "all-cli" {
			pre.AllCLI = Prerequisite{Installed: true, Path: e.BinaryPath, Active: new(false)}
		}
	}
	var contexts map[string]map[string]string
	if pre.AllCLI.Installed {
		bridge := m.opts.Enricher
		if bridge == nil {
			bridge = allCLIBridge{probe: m.probe}
		}
		wg.Go(func() { contexts = bridge.Enrich(ctx, path, pre.AllCLI.Path, installed, s.AirgapEnabled) })
	}
	wg.Wait()
	if contexts != nil {
		pre.AllCLI.SchemaVersion = "v0.1"
		pre.AllCLI.Active = new(true)
	}
	for i := range s.Tools {
		e := &s.Tools[i]
		if e.ID == "all-cli" {
			pre.AllCLI.Version = e.Version
		}
		for key, value := range contexts[e.ID] {
			if e.put(key, value) {
				e.ContextSource = "all_cli"
			}
		}
	}
	return s
}

func (e *Entry) installBlockedReason(airgapEnabled bool) string {
	switch {
	case len(e.SupportedInstallers) == 0:
		return "unsupported_os"
	case airgapEnabled:
		return "airgap"
	case e.PreferredInstaller == "":
		return "missing_installer"
	default:
		return ""
	}
}

var versionNumber = regexp.MustCompile(`\b[vV]?[0-9]+\.[0-9]+(?:\.[0-9]+){0,2}\b`)

func (m *Manager) version(ctx context.Context, path, bin, id string) string {
	if bin == "" {
		return ""
	}
	args := []string{"--version"}
	switch id {
	case "all-cli":
		args = []string{"version"}
	case "kubectl":
		args = []string{"version", "--client"}
	}
	out, err := m.local(ctx, path, bin, args...)
	if err != nil {
		return ""
	}
	return versionNumber.FindString(out)
}
func (m *Manager) local(parent context.Context, path, bin string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(parent, 2*time.Second)
	defer cancel()
	return m.probe(ctx, command{path: bin, searchPath: path, args: args})
}
func (m *Manager) npmBin(ctx context.Context, path string) string {
	npm := find(path, "npm")
	if npm == "" {
		return ""
	}
	prefix, err := m.local(ctx, path, npm, "prefix", "-g")
	if err != nil || !filepath.IsAbs(prefix) || strings.ContainsAny(prefix, "\x00\r\n"+string(os.PathListSeparator)) {
		return ""
	}
	if runtime.GOOS == "windows" {
		return prefix
	}
	return filepath.Join(prefix, "bin")
}
