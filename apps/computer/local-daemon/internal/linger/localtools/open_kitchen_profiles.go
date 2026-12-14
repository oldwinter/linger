package localtools

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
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
	ProfileIsolated bool                     `json:"profile_isolated"`
	Sites           []OpenKitchenProfileSite `json:"sites"`
}

type persistedOpenKitchenSites struct {
	Version int                               `json:"version"`
	Sites   map[string]OpenKitchenProfileSite `json:"sites"`
}

func (m *Manager) openKitchenSitesPath() string {
	if m == nil || m.options.StateDirectory == "" {
		return ""
	}
	return filepath.Join(m.options.StateDirectory, "computer-tools", "open-kitchen-sites.json")
}

func (m *Manager) openKitchenBrowserProfilesRoot() string {
	if m == nil || m.options.StateDirectory == "" {
		return ""
	}
	return filepath.Join(m.options.StateDirectory, "computer-tools", "browser-profiles")
}

func (m *Manager) loadPersistedSitesLocked() map[string]OpenKitchenProfileSite {
	path := m.openKitchenSitesPath()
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

func (m *Manager) savePersistedSitesLocked(sites map[string]OpenKitchenProfileSite) error {
	path := m.openKitchenSitesPath()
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
	sites := m.loadPersistedSitesLocked()
	entry := sites[domain]
	entry.Domain = domain
	entry.Origin = origin
	entry.LastVisitedAt = time.Now().UTC().Format(time.RFC3339)
	sites[domain] = entry
	_ = m.savePersistedSitesLocked(sites)
}

func normalizeManageableSiteDomain(raw string) (string, error) {
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	trimmed = strings.TrimPrefix(trimmed, ".")
	if trimmed == "" || len(trimmed) > 253 || strings.ContainsAny(trimmed, "/\\?#@ \t\r\n") {
		return "", errors.New("invalid site domain")
	}
	_, domain := SanitizeOpenKitchenDisplayURL("https://" + trimmed)
	if domain == "" {
		return "", errors.New("invalid site domain")
	}
	return domain, nil
}

// ListOpenKitchenProfileSites returns sites present in LingerX's isolated local
// browser profile, merging saved metadata with live cookie domains from running
// managed browsers and offline profile Cookie databases.
func (m *Manager) ListOpenKitchenProfileSites(ctx context.Context) OpenKitchenProfileSitesSnapshot {
	result := OpenKitchenProfileSitesSnapshot{
		ProfileIsolated: true,
		Sites:           []OpenKitchenProfileSite{},
	}
	if m == nil {
		return result
	}
	m.openKitchenSitesMu.Lock()
	merged := m.loadPersistedSitesLocked()
	m.openKitchenSitesMu.Unlock()

	// Collect running managed browsers (snapshot slice without holding m.mu across I/O).
	m.mu.Lock()
	running := make([]*nativeBrowser, 0, len(m.browsers))
	runningProfiles := map[string]bool{}
	for _, b := range m.browsers {
		if b == nil {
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

	// Inspect stopped isolated profile Cookie DBs read-only so users can still
	// see and sign out of persisted sites after closing the browser.
	for _, cookieDB := range m.offlineProfileCookieDBs(runningProfiles) {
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
	return result
}

// ClearOpenKitchenSiteSession signs out of one site inside LingerX's isolated
// local browser profile without affecting other saved sites.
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
		if b == nil {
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
			if cErr := clearOpenKitchenSiteViaCDP(ctx, b.endpoint, domain); cErr != nil {
				errs = append(errs, cErr)
			}
		}
	}
	for _, cookieDB := range m.offlineProfileCookieDBs(runningProfiles) {
		if cErr := deleteDomainFromSQLiteCookies(ctx, cookieDB, domain); cErr != nil {
			errs = append(errs, cErr)
		}
	}

	m.openKitchenSitesMu.Lock()
	sites := m.loadPersistedSitesLocked()
	delete(sites, domain)
	saveErr := m.savePersistedSitesLocked(sites)
	m.openKitchenSitesMu.Unlock()
	if saveErr != nil {
		errs = append(errs, saveErr)
	}
	return errors.Join(errs...)
}

// ClearAllOpenKitchenBrowserSessions stops every active isolated browser
// session, terminates managed browser processes cleanly, and removes all
// isolated browser profile directories and saved site records.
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
		agentID string
		browser *nativeBrowser
	}, 0, len(m.browsers))
	for agentID, b := range m.browsers {
		browsers = append(browsers, struct {
			agentID string
			browser *nativeBrowser
		}{agentID: agentID, browser: b})
	}
	m.mu.Unlock()

	for _, s := range pooled {
		errs = append(errs, s.close())
	}
	for _, item := range browsers {
		errs = append(errs, m.stopNativeBrowser(item.agentID, item.browser))
	}

	if root := m.openKitchenBrowserProfilesRoot(); root != "" {
		if rmErr := os.RemoveAll(root); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			errs = append(errs, rmErr)
		}
	}
	m.openKitchenSitesMu.Lock()
	if sitesPath := m.openKitchenSitesPath(); sitesPath != "" {
		if rmErr := os.Remove(sitesPath); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			errs = append(errs, rmErr)
		}
	}
	m.openKitchenSitesMu.Unlock()
	return errors.Join(errs...)
}

func (m *Manager) offlineProfileCookieDBs(runningProfiles map[string]bool) []string {
	root := m.openKitchenBrowserProfilesRoot()
	if root == "" {
		return nil
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil
	}
	var paths []string
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		profileDir := filepath.Clean(filepath.Join(root, entry.Name()))
		if runningProfiles[profileDir] {
			continue
		}
		for _, candidate := range []string{
			filepath.Join(profileDir, "Default", "Cookies"),
			filepath.Join(profileDir, "Default", "Network", "Cookies"),
		} {
			if info, statErr := os.Stat(candidate); statErr == nil && info.Mode().IsRegular() {
				paths = append(paths, candidate)
			}
		}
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
	db, err := sql.Open("sqlite", dbPath+"?_pragma=busy_timeout(1000)")
	if err != nil {
		return err
	}
	defer db.Close()
	_, err = db.ExecContext(
		ctx,
		"DELETE FROM cookies WHERE LOWER(host_key) = ? OR LOWER(host_key) = ? OR LOWER(host_key) LIKE ?",
		domain,
		"."+domain,
		"%."+domain,
	)
	return err
}
