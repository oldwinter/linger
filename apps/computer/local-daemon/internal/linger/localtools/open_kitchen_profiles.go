package localtools

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

// OpenKitchenProfileSite represents one website stored in LingerX's isolated
// local browser profile (never including cookie values, tokens, or passwords).
type OpenKitchenProfileSite struct {
	Domain        string `json:"domain"`
	Origin        string `json:"origin"`
	LastVisitedAt string `json:"last_visited_at,omitempty"`
	CookieCount   int    `json:"cookie_count"`
	ActiveSession bool   `json:"active_session"`
}

// OpenKitchenProfileSitesSnapshot summarizes saved site sessions in the
// isolated local browser profile.
type OpenKitchenProfileSitesSnapshot struct {
	EnvID           string                   `json:"env_id,omitempty"`
	ProfileIsolated bool                     `json:"profile_isolated"`
	Sites           []OpenKitchenProfileSite `json:"sites"`
}

type persistedOpenKitchenSites struct {
	Version int                               `json:"version"`
	Sites   map[string]OpenKitchenProfileSite `json:"sites"`
}

func (m *Manager) openKitchenSitesPathForEnv(rawEnvID string) string {
	if m == nil || m.options.StateDirectory == "" {
		return ""
	}
	envID, err := normalizeBrowserEnvID(rawEnvID, true)
	if err != nil || envID == DefaultBrowserEnvironmentID {
		return filepath.Join(m.options.StateDirectory, "computer-tools", "open-kitchen-sites.json")
	}
	return filepath.Join(m.options.StateDirectory, "computer-tools", "open-kitchen-sites-"+envID+".json")
}

func (m *Manager) openKitchenBrowserProfilesRoots() []string {
	if m == nil {
		return nil
	}
	seen := map[string]bool{}
	var roots []string
	addRoot := func(dir string) {
		cleaned := filepath.Clean(strings.TrimSpace(dir))
		if cleaned == "" || cleaned == "." || seen[cleaned] {
			return
		}
		seen[cleaned] = true
		roots = append(roots, cleaned)
	}
	if m.options.StateDirectory != "" {
		addRoot(filepath.Join(m.options.StateDirectory, "computer-tools", "browser-profiles"))
	}
	if home := environmentValue(m.env, "HOME"); home != "" {
		if executable := managedBrowserExecutable(m.env); executable != "" {
			if snap := snapProfileRoot(executable, home); snap != "" {
				addRoot(snap)
			}
		}
		snapBase := filepath.Join(home, "snap")
		if entries, err := os.ReadDir(snapBase); err == nil {
			for _, entry := range entries {
				if !entry.IsDir() {
					continue
				}
				candidate := filepath.Join(snapBase, entry.Name(), "common", "linger-browser-profiles")
				if info, statErr := os.Stat(candidate); statErr == nil && info.IsDir() {
					addRoot(candidate)
				}
			}
		}
	}
	return roots
}

func isValidRFC1123Domain(host string) bool {
	if len(host) == 0 || len(host) > 253 {
		return false
	}
	if !strings.Contains(host, ".") || strings.HasPrefix(host, ".") || strings.HasSuffix(host, ".") {
		return false
	}
	labels := strings.Split(host, ".")
	for i, label := range labels {
		if len(label) == 0 || len(label) > 63 {
			return false
		}
		if label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		allDigits := true
		for j := 0; j < len(label); j++ {
			c := label[j]
			isLower := c >= 'a' && c <= 'z'
			isDigit := c >= '0' && c <= '9'
			if !isLower && !isDigit && c != '-' {
				return false
			}
			if !isDigit {
				allDigits = false
			}
		}
		if i == len(labels)-1 && allDigits {
			return false
		}
	}
	return true
}

func hostMatchesManagedDomain(host, domain string) bool {
	h := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(host)), ".")
	d := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(domain)), ".")
	if h == "" || d == "" {
		return false
	}
	return h == d || strings.HasSuffix(h, "."+d)
}

func (m *Manager) loadPersistedSitesLocked() map[string]OpenKitchenProfileSite {
	return m.loadPersistedSitesForEnvLocked(DefaultBrowserEnvironmentID)
}

func (m *Manager) loadPersistedSitesForEnvLocked(envID string) map[string]OpenKitchenProfileSite {
	path := m.openKitchenSitesPathForEnv(envID)
	if path == "" {
		return map[string]OpenKitchenProfileSite{}
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return map[string]OpenKitchenProfileSite{}
	}
	var doc persistedOpenKitchenSites
	if json.Unmarshal(raw, &doc) != nil || doc.Sites == nil {
		return map[string]OpenKitchenProfileSite{}
	}
	return doc.Sites
}

func (m *Manager) savePersistedSitesForEnvLocked(envID string, sites map[string]OpenKitchenProfileSite) error {
	path := m.openKitchenSitesPathForEnv(envID)
	if path == "" {
		return nil
	}
	encoded, err := json.MarshalIndent(persistedOpenKitchenSites{
		Version: 1,
		Sites:   sites,
	}, "", "  ")
	if err != nil {
		return err
	}
	return writePrivateLocalToolsFile(path, encoded)
}

func (m *Manager) recordOpenKitchenVisitedSite(rawURL string) {
	m.recordOpenKitchenVisitedSiteForEnv(DefaultBrowserEnvironmentID, rawURL)
}

func (m *Manager) recordOpenKitchenVisitedSiteForEnv(envID, rawURL string) {
	if m == nil || isLoopbackOrLocalBrowserURL(rawURL) {
		return
	}
	normalized, err := normalizeBrowserEnvID(envID, true)
	if err != nil {
		return
	}
	if normalized == DefaultBrowserEnvironmentID {
		m.recordOpenKitchenVisitedSiteForEnvHeld(normalized, rawURL)
		return
	}
	envLock := m.browserEnvLifecycleLock(normalized)
	envLock.RLock()
	defer envLock.RUnlock()
	if !m.isBrowserEnvActive(normalized) {
		return
	}
	m.recordOpenKitchenVisitedSiteForEnvHeld(normalized, rawURL)
}

func (m *Manager) recordOpenKitchenVisitedSiteForEnvHeld(envID, rawURL string) {
	if m == nil || isLoopbackOrLocalBrowserURL(rawURL) {
		return
	}
	displayURL, domain := SanitizeOpenKitchenDisplayURL(rawURL)
	if domain == "" {
		return
	}
	origin := "https://" + domain
	if strings.HasPrefix(displayURL, "http://") {
		origin = "http://" + domain
	}
	m.openKitchenSitesMu.Lock()
	defer m.openKitchenSitesMu.Unlock()
	sites := m.loadPersistedSitesForEnvLocked(envID)
	entry := sites[domain]
	entry.Domain = domain
	entry.Origin = origin
	entry.LastVisitedAt = time.Now().UTC().Format(time.RFC3339)
	sites[domain] = entry
	_ = m.savePersistedSitesForEnvLocked(envID, sites)
}

func normalizeManageableSiteDomain(raw string) (string, error) {
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	trimmed = strings.TrimPrefix(trimmed, ".")
	if !isValidRFC1123Domain(trimmed) {
		return "", errors.New("invalid site domain")
	}
	_, domain := SanitizeOpenKitchenDisplayURL("https://" + trimmed)
	if !isValidRFC1123Domain(domain) {
		return "", errors.New("invalid site domain")
	}
	return domain, nil
}

// ListOpenKitchenProfileSites returns sites present in LingerX's default
// isolated local browser profile.
func (m *Manager) ListOpenKitchenProfileSites(ctx context.Context) OpenKitchenProfileSitesSnapshot {
	snap, _ := m.ListOpenKitchenProfileSitesForEnv(ctx, DefaultBrowserEnvironmentID)
	return snap
}

// ListOpenKitchenProfileSitesForEnv returns sites present in one isolated
// browser environment, merging saved metadata, imported manual cookies, live
// cookie domains from running managed browsers in that environment, and
// offline profile Cookie databases in that environment only.
func (m *Manager) ListOpenKitchenProfileSitesForEnv(ctx context.Context, rawEnvID string) (OpenKitchenProfileSitesSnapshot, error) {
	result := OpenKitchenProfileSitesSnapshot{
		EnvID:           DefaultBrowserEnvironmentID,
		ProfileIsolated: true,
		Sites:           []OpenKitchenProfileSite{},
	}
	if m == nil {
		return result, nil
	}
	env, err := m.ResolveBrowserEnvironment(rawEnvID)
	if err != nil {
		return result, err
	}
	result.EnvID = env.ID

	m.openKitchenSitesMu.Lock()
	merged := m.loadPersistedSitesForEnvLocked(env.ID)
	m.openKitchenSitesMu.Unlock()

	// Include manually imported cookies saved for this environment so sites
	// appear immediately even before a managed browser launches.
	for domain, count := range m.importedCookieCountsForEnv(env.ID) {
		entry := merged[domain]
		entry.Domain = domain
		if entry.Origin == "" {
			entry.Origin = "https://" + domain
		}
		if entry.CookieCount < count {
			entry.CookieCount = count
		}
		merged[domain] = entry
	}

	// Collect running managed browsers strictly matching env.ID.
	m.mu.Lock()
	running := make([]*nativeBrowser, 0, len(m.browsers))
	runningProfiles := map[string]bool{}
	for _, b := range m.browsers {
		if b == nil || b.effectiveEnvID() != env.ID {
			continue
		}
		select {
		case <-b.done:
			continue
		default:
			running = append(running, b)
			if b.profile != "" {
				runningProfiles[filepath.Clean(b.profile)] = true
			}
		}
	}
	m.mu.Unlock()

	for _, b := range running {
		if b.endpoint == "" {
			continue
		}
		counts, err := inspectOpenKitchenCookieDomains(ctx, b.endpoint)
		if err != nil {
			continue
		}
		for domain, count := range counts {
			entry := merged[domain]
			entry.Domain = domain
			if entry.Origin == "" {
				entry.Origin = "https://" + domain
			}
			entry.CookieCount += count
			entry.ActiveSession = true
			merged[domain] = entry
		}
	}

	// Inspect stopped isolated profile Cookie DBs read-only for this env only.
	for _, cookieDB := range m.offlineProfileCookieDBsForEnv(env.ID, runningProfiles) {
		counts := inspectSQLiteCookieDomains(ctx, cookieDB)
		for domain, count := range counts {
			entry := merged[domain]
			entry.Domain = domain
			if entry.Origin == "" {
				entry.Origin = "https://" + domain
			}
			entry.CookieCount += count
			merged[domain] = entry
		}
	}

	list := make([]OpenKitchenProfileSite, 0, len(merged))
	for _, site := range merged {
		list = append(list, site)
	}
	slices.SortFunc(list, func(a, b OpenKitchenProfileSite) int {
		if a.ActiveSession != b.ActiveSession {
			if a.ActiveSession {
				return -1
			}
			return 1
		}
		if a.LastVisitedAt != b.LastVisitedAt {
			return strings.Compare(b.LastVisitedAt, a.LastVisitedAt)
		}
		return strings.Compare(a.Domain, b.Domain)
	})
	result.Sites = list
	return result, nil
}

// ClearOpenKitchenSiteSession signs out of one site inside LingerX's default
// isolated local browser profile without affecting other saved sites.
func (m *Manager) ClearOpenKitchenSiteSession(ctx context.Context, rawDomain string) error {
	if m == nil {
		return nil
	}
	domain, err := normalizeManageableSiteDomain(rawDomain)
	if err != nil {
		return err
	}

	m.mu.Lock()
	running := make([]*nativeBrowser, 0, len(m.browsers))
	runningProfiles := map[string]bool{}
	for _, b := range m.browsers {
		if b == nil || b.effectiveEnvID() != DefaultBrowserEnvironmentID {
			continue
		}
		select {
		case <-b.done:
			continue
		default:
			running = append(running, b)
			if b.profile != "" {
				runningProfiles[filepath.Clean(b.profile)] = true
			}
		}
	}
	m.mu.Unlock()

	var errs []error
	for _, b := range running {
		if b.endpoint != "" {
			extraOrigins := discoverProfileOriginsForDomain(b.profile, domain)
			if cErr := clearOpenKitchenSiteViaCDP(ctx, b.endpoint, domain, extraOrigins...); cErr != nil {
				errs = append(errs, cErr)
			}
		}
	}
	for _, profileDir := range m.offlineProfileDirs(runningProfiles) {
		if cErr := clearOfflineProfileSiteStorage(ctx, profileDir, domain); cErr != nil {
			errs = append(errs, cErr)
			continue
		}
		for _, candidate := range profileCookieDBPaths(profileDir) {
			if cErr := deleteDomainFromSQLiteCookies(ctx, candidate, domain); cErr != nil {
				errs = append(errs, cErr)
			}
		}
	}
	if jarErr := m.deleteImportedCookiesDomain(DefaultBrowserEnvironmentID, domain); jarErr != nil {
		errs = append(errs, jarErr)
	}

	if err := errors.Join(errs...); err != nil {
		return err
	}
	m.openKitchenSitesMu.Lock()
	sites := m.loadPersistedSitesForEnvLocked(DefaultBrowserEnvironmentID)
	delete(sites, domain)
	saveErr := m.savePersistedSitesForEnvLocked(DefaultBrowserEnvironmentID, sites)
	m.openKitchenSitesMu.Unlock()
	return saveErr
}

// ClearOpenKitchenSiteSessionForEnv signs out of one site strictly inside the
// selected isolated browser environment without affecting other sites or
// environments.
func (m *Manager) ClearOpenKitchenSiteSessionForEnv(ctx context.Context, rawEnvID, rawDomain string) error {
	if m == nil {
		return nil
	}
	env, err := m.ResolveBrowserEnvironment(rawEnvID)
	if err != nil {
		return err
	}
	if env.ID == DefaultBrowserEnvironmentID {
		return m.ClearOpenKitchenSiteSession(ctx, rawDomain)
	}
	domain, err := normalizeManageableSiteDomain(rawDomain)
	if err != nil {
		return err
	}

	envLock := m.browserEnvLifecycleLock(env.ID)
	envLock.RLock()
	defer envLock.RUnlock()
	if !m.isBrowserEnvActive(env.ID) {
		return codedErrorf("BROWSER_ENV_NOT_FOUND", "browser environment %q not found", env.ID)
	}

	m.mu.Lock()
	running := make([]*nativeBrowser, 0, len(m.browsers))
	runningProfiles := map[string]bool{}
	for _, b := range m.browsers {
		if b == nil || b.effectiveEnvID() != env.ID {
			continue
		}
		select {
		case <-b.done:
			continue
		default:
			running = append(running, b)
			if b.profile != "" {
				runningProfiles[filepath.Clean(b.profile)] = true
			}
		}
	}
	m.mu.Unlock()

	var errs []error
	for _, b := range running {
		if b.endpoint != "" {
			extraOrigins := discoverProfileOriginsForDomain(b.profile, domain)
			if cErr := clearOpenKitchenSiteViaCDP(ctx, b.endpoint, domain, extraOrigins...); cErr != nil {
				errs = append(errs, cErr)
			}
		}
	}
	for _, profileDir := range m.offlineProfileDirsForEnv(env.ID, runningProfiles) {
		if cErr := clearOfflineProfileSiteStorage(ctx, profileDir, domain); cErr != nil {
			errs = append(errs, cErr)
			continue
		}
		for _, candidate := range profileCookieDBPaths(profileDir) {
			if cErr := deleteDomainFromSQLiteCookies(ctx, candidate, domain); cErr != nil {
				errs = append(errs, cErr)
			}
		}
	}
	if jarErr := m.deleteImportedCookiesDomain(env.ID, domain); jarErr != nil {
		errs = append(errs, jarErr)
	}

	if err := errors.Join(errs...); err != nil {
		return err
	}
	if !m.isBrowserEnvActive(env.ID) {
		return codedErrorf("BROWSER_ENV_NOT_FOUND", "browser environment %q not found", env.ID)
	}
	m.openKitchenSitesMu.Lock()
	sites := m.loadPersistedSitesForEnvLocked(env.ID)
	delete(sites, domain)
	saveErr := m.savePersistedSitesForEnvLocked(env.ID, sites)
	m.openKitchenSitesMu.Unlock()
	return saveErr
}

// ClearAllOpenKitchenBrowserSessions stops every active isolated browser
// session, terminates managed browser processes cleanly, and removes all
// isolated browser profile directories and saved site records across all
// environments.
func (m *Manager) ClearAllOpenKitchenBrowserSessions(ctx context.Context) error {
	if m == nil {
		return nil
	}
	if m.openKitchen != nil {
		m.openKitchen.StopAllSessions(ctx)
	}
	var errs []error
	// Close pooled Playwright + CDP proxy sessions first so nothing holds Chrome open.
	m.mu.Lock()
	pooled := make([]*agentBrowserSession, 0, len(m.agentBrowserSessions))
	for key, session := range m.agentBrowserSessions {
		if session.idle != nil {
			session.idle.Stop()
			session.idle = nil
		}
		pooled = append(pooled, session)
		delete(m.agentBrowserSessions, key)
	}
	browsers := make([]struct {
		mapKey  string
		browser *nativeBrowser
	}, 0, len(m.browsers))
	for mapKey, b := range m.browsers {
		browsers = append(browsers, struct {
			mapKey  string
			browser *nativeBrowser
		}{mapKey: mapKey, browser: b})
	}
	m.mu.Unlock()

	var stopErrs []error
	for _, s := range pooled {
		if err := s.close(); err != nil {
			stopErrs = append(stopErrs, err)
			m.mu.Lock()
			m.agentBrowserStray = append(m.agentBrowserStray, s)
			m.mu.Unlock()
		}
	}
	for _, item := range browsers {
		if err := m.stopNativeBrowserByKey(item.mapKey, item.browser); err != nil {
			stopErrs = append(stopErrs, err)
		}
	}
	if stopErr := errors.Join(stopErrs...); stopErr != nil {
		return codedErrorf("ENV_STOP_FAILED", "failed to stop active browser sessions: %w", stopErr)
	}

	for _, root := range m.openKitchenBrowserProfilesRoots() {
		if rmErr := os.RemoveAll(root); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			errs = append(errs, rmErr)
		}
	}
	if m.options.StateDirectory != "" {
		jarRoot := filepath.Join(m.options.StateDirectory, "computer-tools", "browser-env-cookies")
		if rmErr := os.RemoveAll(jarRoot); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			errs = append(errs, rmErr)
		}
	}
	m.openKitchenSitesMu.Lock()
	if m.options.StateDirectory != "" {
		toolsDir := filepath.Join(m.options.StateDirectory, "computer-tools")
		if entries, err := os.ReadDir(toolsDir); err == nil {
			for _, entry := range entries {
				name := entry.Name()
				if name == "open-kitchen-sites.json" || (strings.HasPrefix(name, "open-kitchen-sites-") && strings.HasSuffix(name, ".json")) {
					if rmErr := os.Remove(filepath.Join(toolsDir, name)); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
						errs = append(errs, rmErr)
					}
				}
			}
		}
	}
	m.openKitchenSitesMu.Unlock()
	return errors.Join(errs...)
}

// ClearAllOpenKitchenBrowserSessionsForEnv stops every running browser session
// belonging strictly to envID and deletes that environment's profile dirs,
// imported cookie jar, and saved site metadata without disturbing other
// environments. If stopping any session or browser process fails, no on-disk
// files are deleted.
func (m *Manager) ClearAllOpenKitchenBrowserSessionsForEnv(ctx context.Context, rawEnvID string) error {
	if m == nil {
		return nil
	}
	env, err := m.ResolveBrowserEnvironment(rawEnvID)
	if err != nil {
		return err
	}
	var initialStopErr error
	if m.openKitchen != nil {
		initialStopErr = m.openKitchen.StopSessionsForEnv(ctx, env.ID)
	}
	envLock := m.browserEnvLifecycleLock(env.ID)
	envLock.Lock()
	defer envLock.Unlock()
	if env.ID != DefaultBrowserEnvironmentID && !m.isBrowserEnvActive(env.ID) {
		return codedErrorf("BROWSER_ENV_NOT_FOUND", "browser environment %q not found", env.ID)
	}
	return m.clearAllOpenKitchenBrowserSessionsForEnvLocked(ctx, env.ID, initialStopErr)
}

func (m *Manager) clearAllOpenKitchenBrowserSessionsForEnvLocked(ctx context.Context, envID string, initialStopErr error) error {
	var stopErrs []error
	if initialStopErr != nil {
		stopErrs = append(stopErrs, initialStopErr)
	}
	if m.openKitchen != nil {
		if err := m.openKitchen.StopSessionsForEnv(ctx, envID); err != nil {
			stopErrs = append(stopErrs, err)
		}
	}
	m.mu.Lock()
	pooled := make([]*agentBrowserSession, 0)
	for key, session := range m.agentBrowserSessions {
		if session == nil || session.browser == nil || session.browser.effectiveEnvID() != envID {
			continue
		}
		if session.idle != nil {
			session.idle.Stop()
			session.idle = nil
		}
		pooled = append(pooled, session)
		delete(m.agentBrowserSessions, key)
	}
	browsers := make([]struct {
		mapKey  string
		browser *nativeBrowser
	}, 0)
	seenBrowsers := map[*nativeBrowser]bool{}
	for mapKey, b := range m.browsers {
		if b == nil || b.effectiveEnvID() != envID {
			continue
		}
		seenBrowsers[b] = true
		browsers = append(browsers, struct {
			mapKey  string
			browser *nativeBrowser
		}{mapKey: mapKey, browser: b})
	}
	launching := make([]*nativeBrowser, 0)
	for b, bEnv := range m.launchingBrowsers {
		if b == nil || bEnv != envID || seenBrowsers[b] {
			continue
		}
		launching = append(launching, b)
	}
	m.mu.Unlock()

	for _, s := range pooled {
		if err := s.close(); err != nil {
			stopErrs = append(stopErrs, err)
			m.mu.Lock()
			m.agentBrowserStray = append(m.agentBrowserStray, s)
			m.mu.Unlock()
		}
	}
	for _, item := range browsers {
		if err := m.stopNativeBrowserByKey(item.mapKey, item.browser); err != nil {
			stopErrs = append(stopErrs, err)
		}
	}
	for _, b := range launching {
		if err := b.close(); err != nil {
			stopErrs = append(stopErrs, err)
		}
	}

	if stopErr := errors.Join(stopErrs...); stopErr != nil {
		return codedErrorf("ENV_STOP_FAILED", "failed to stop active browser sessions for environment %q: %w", envID, stopErr)
	}

	var errs []error
	for _, root := range m.openKitchenBrowserProfilesRoots() {
		if envID == DefaultBrowserEnvironmentID {
			entries, readErr := os.ReadDir(root)
			if readErr != nil {
				continue
			}
			for _, entry := range entries {
				if entry.Name() == "envs" {
					continue
				}
				if rmErr := os.RemoveAll(filepath.Join(root, entry.Name())); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
					errs = append(errs, rmErr)
				}
			}
		} else {
			envDir := filepath.Join(root, "envs", envID)
			if rmErr := os.RemoveAll(envDir); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
				errs = append(errs, rmErr)
			}
		}
	}
	if jarErr := m.deleteImportedCookieJar(envID); jarErr != nil {
		errs = append(errs, jarErr)
	}
	m.openKitchenSitesMu.Lock()
	if sitesPath := m.openKitchenSitesPathForEnv(envID); sitesPath != "" {
		if rmErr := os.Remove(sitesPath); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			errs = append(errs, rmErr)
		}
	}
	m.openKitchenSitesMu.Unlock()
	return errors.Join(errs...)
}

func (m *Manager) offlineProfileDirs(runningProfiles map[string]bool) []string {
	return m.offlineProfileDirsForEnv(DefaultBrowserEnvironmentID, runningProfiles)
}

func (m *Manager) offlineProfileDirsForEnv(envID string, runningProfiles map[string]bool) []string {
	var dirs []string
	seen := map[string]bool{}
	for _, root := range m.openKitchenBrowserProfilesRoots() {
		scanRoot := root
		if envID != "" && envID != DefaultBrowserEnvironmentID {
			scanRoot = filepath.Join(root, "envs", envID)
		}
		entries, err := os.ReadDir(scanRoot)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if !entry.IsDir() {
				continue
			}
			if (envID == "" || envID == DefaultBrowserEnvironmentID) && entry.Name() == "envs" {
				continue
			}
			profileDir := filepath.Clean(filepath.Join(scanRoot, entry.Name()))
			if runningProfiles[profileDir] || seen[profileDir] {
				continue
			}
			seen[profileDir] = true
			dirs = append(dirs, profileDir)
		}
	}
	return dirs
}

func profileCookieDBPaths(profileDir string) []string {
	var paths []string
	for _, candidate := range []string{
		filepath.Join(profileDir, "Default", "Cookies"),
		filepath.Join(profileDir, "Default", "Network", "Cookies"),
	} {
		if info, statErr := os.Stat(candidate); statErr == nil && info.Mode().IsRegular() {
			paths = append(paths, candidate)
		}
	}
	return paths
}

func (m *Manager) offlineProfileCookieDBsForEnv(envID string, runningProfiles map[string]bool) []string {
	var paths []string
	for _, profileDir := range m.offlineProfileDirsForEnv(envID, runningProfiles) {
		paths = append(paths, profileCookieDBPaths(profileDir)...)
	}
	return paths
}

func inspectSQLiteCookieDomains(ctx context.Context, dbPath string) map[string]int {
	db, err := sql.Open("sqlite", dbPath+"?mode=ro&_pragma=busy_timeout(500)")
	if err != nil {
		return nil
	}
	defer db.Close()
	rows, err := db.QueryContext(ctx, "SELECT host_key, COUNT(*) FROM cookies GROUP BY host_key")
	if err != nil {
		return nil
	}
	defer rows.Close()
	counts := map[string]int{}
	for rows.Next() {
		var hostKey string
		var n int
		if rows.Scan(&hostKey, &n) != nil {
			continue
		}
		host := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(hostKey)), ".")
		if domain := sanitizeOpenKitchenHost(host); domain != "" {
			counts[domain] += n
		}
	}
	return counts
}

func deleteDomainFromSQLiteCookies(ctx context.Context, dbPath, domain string) error {
	if !isValidRFC1123Domain(domain) {
		return errors.New("invalid site domain")
	}
	db, err := sql.Open("sqlite", dbPath+"?_pragma=busy_timeout(1000)")
	if err != nil {
		return err
	}
	defer db.Close()
	suffix := "." + domain
	_, err = db.ExecContext(
		ctx,
		`DELETE FROM cookies
		 WHERE LOWER(host_key) = ?
		    OR LOWER(host_key) = ?
		    OR (
		        LENGTH(host_key) > LENGTH(?)
		        AND SUBSTR(LOWER(host_key), LENGTH(host_key) - LENGTH(?) + 1) = ?
		    )`,
		domain,
		suffix,
		suffix,
		suffix,
		suffix,
	)
	return err
}

// extractOriginFromStorageEntryName parses Chromium per-origin directory/file
// names such as "https_app.example.com_0.indexeddb.leveldb" or
// "https_example.com_0.localstorage" into (origin, host).
func extractOriginFromStorageEntryName(name string) (origin string, host string) {
	lower := strings.ToLower(strings.TrimSpace(name))
	var scheme, rest string
	switch {
	case strings.HasPrefix(lower, "https_"):
		scheme = "https"
		rest = strings.TrimPrefix(lower, "https_")
	case strings.HasPrefix(lower, "http_"):
		scheme = "http"
		rest = strings.TrimPrefix(lower, "http_")
	default:
		return "", ""
	}
	hostPart, portRest, ok := strings.Cut(rest, "_")
	if !ok || hostPart == "" {
		return "", ""
	}
	portDigits := portRest
	if idx := strings.IndexByte(portDigits, '.'); idx >= 0 {
		portDigits = portDigits[:idx]
	}
	if _, err := strconv.ParseUint(portDigits, 10, 16); err != nil || !isValidRFC1123Domain(hostPart) {
		return "", ""
	}
	return scheme + "://" + formatOriginHostPort(scheme, hostPart, portDigits), hostPart
}

var storageOrigin = regexp.MustCompile(`(?i)https?://[a-z0-9.-]+(?::[0-9]+)?`)

func scanStorageOrigins(data []byte, add func(string, string)) {
	for {
		match := storageOrigin.FindIndex(data)
		if match == nil {
			return
		}
		raw := strings.ToLower(string(data[match[0]:match[1]]))
		data = data[match[1]:]
		scheme, authority, _ := strings.Cut(raw, "://")
		host, port, hasPort := strings.Cut(authority, ":")
		if !isValidRFC1123Domain(host) {
			continue
		}
		if hasPort {
			if _, err := strconv.ParseUint(port, 10, 16); err != nil {
				continue
			}
		}
		add(scheme+"://"+formatOriginHostPort(scheme, host, port), host)
	}
}

var sharedSiteStorageDirs = []string{
	"Default/Local Storage/leveldb",
	"Default/Session Storage",
	"Default/Service Worker",
	"Default/WebStorage",
}

// Closed tabs can leave origin keys in shared storage without any cookies.
// Only read bounded regular files and retain normalized origins, never values.
func discoverProfileOriginsForDomain(profileDir, domain string) []string {
	if profileDir == "" || !isValidRFC1123Domain(domain) {
		return nil
	}
	root, err := os.OpenRoot(profileDir)
	if err != nil {
		return nil
	}
	defer root.Close()
	var origins []string
	seen := map[string]bool{}
	add := func(origin, host string) {
		if hostMatchesManagedDomain(host, domain) && !seen[origin] {
			seen[origin] = true
			origins = append(origins, origin)
		}
	}
	for _, dir := range []string{"Default/IndexedDB", "Default/Local Storage", "Default/WebStorage"} {
		entries, _ := fs.ReadDir(root.FS(), dir)
		for _, entry := range entries {
			add(extractOriginFromStorageEntryName(entry.Name()))
		}
	}
	for _, dir := range sharedSiteStorageDirs {
		remaining := int64(64 << 20)
		_ = fs.WalkDir(root.FS(), dir, func(name string, entry fs.DirEntry, err error) error {
			if remaining <= 0 {
				return fs.SkipAll
			}
			if err != nil || !entry.Type().IsRegular() {
				return nil
			}
			if dir == "Default/Local Storage/leveldb" || dir == "Default/Session Storage" {
				switch filepath.Ext(name) {
				case ".ldb", ".sst", ".log":
				default:
					return nil
				}
			}
			f, err := root.Open(filepath.FromSlash(name))
			if err != nil {
				return nil
			}
			defer f.Close()
			data, err := io.ReadAll(io.LimitReader(f, min(remaining, 8<<20)))
			remaining -= int64(len(data))
			if err == nil {
				scanStorageOrigins(data, add)
			}
			return nil
		})
	}
	return origins
}

var errSharedSiteStorage = errors.New("cannot safely clear shared browser storage offline; open the isolated browser and retry site sign-out")

// LevelDB tables can be compressed and checksummed. Session maps, service
// worker caches and numbered WebStorage buckets use indirect keys. Absence
// of a plaintext host in a bounded discovery scan cannot prove sign-out.
func checkOfflineSharedStorage(ctx context.Context, root *os.Root) error {
	for _, dir := range sharedSiteStorageDirs {
		err := fs.WalkDir(root.FS(), dir, func(name string, entry fs.DirEntry, err error) error {
			if err != nil {
				if name == dir && errors.Is(err, fs.ErrNotExist) {
					return nil
				}
				return err
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			if dir == "Default/WebStorage" && filepath.ToSlash(filepath.Dir(name)) == dir {
				if _, host := extractOriginFromStorageEntryName(entry.Name()); host != "" {
					if entry.IsDir() {
						return fs.SkipDir
					}
					return nil
				}
			}
			if !entry.IsDir() {
				return errSharedSiteStorage
			}
			return nil
		})
		if err != nil {
			return err
		}
	}
	return nil
}

// Offline we can only delete entries whose names identify a single origin.
// Shared LevelDB, Session Storage, Service Worker and opaque WebStorage
// buckets require origin-scoped CDP cleanup while the profile is running.
func clearOfflineProfileSiteStorage(ctx context.Context, profileDir, domain string) error {
	if !isValidRFC1123Domain(domain) {
		return errors.New("invalid site domain")
	}
	root, err := os.OpenRoot(profileDir)
	if err != nil {
		return err
	}
	defer root.Close()
	if err := checkOfflineSharedStorage(ctx, root); err != nil {
		return err
	}
	var errs []error
	for _, dir := range []string{"Default/IndexedDB", "Default/Local Storage", "Default/WebStorage"} {
		if err := ctx.Err(); err != nil {
			return err
		}
		entries, err := fs.ReadDir(root.FS(), dir)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			errs = append(errs, err)
			continue
		}
		for _, entry := range entries {
			if _, host := extractOriginFromStorageEntryName(entry.Name()); hostMatchesManagedDomain(host, domain) {
				if err := root.RemoveAll(filepath.Join(dir, entry.Name())); err != nil {
					errs = append(errs, err)
				}
			}
		}
	}
	return errors.Join(errs...)
}
