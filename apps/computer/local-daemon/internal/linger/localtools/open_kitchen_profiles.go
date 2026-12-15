package localtools

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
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
	if !isValidRFC1123Domain(trimmed) {
		return "", errors.New("invalid site domain")
	}
	_, domain := SanitizeOpenKitchenDisplayURL("https://" + trimmed)
	if !isValidRFC1123Domain(domain) {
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
			extraOrigins := discoverProfileOriginsForDomain(b.profile, domain)
			if cErr := clearOpenKitchenSiteViaCDP(ctx, b.endpoint, domain, extraOrigins...); cErr != nil {
				errs = append(errs, cErr)
			}
		}
	}
	for _, profileDir := range m.offlineProfileDirs(runningProfiles) {
		for _, candidate := range profileCookieDBPaths(profileDir) {
			if cErr := deleteDomainFromSQLiteCookies(ctx, candidate, domain); cErr != nil {
				errs = append(errs, cErr)
			}
		}
		if cErr := clearOfflineProfileSiteStorage(ctx, profileDir, domain); cErr != nil {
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

	for _, root := range m.openKitchenBrowserProfilesRoots() {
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

func (m *Manager) offlineProfileDirs(runningProfiles map[string]bool) []string {
	var dirs []string
	seen := map[string]bool{}
	for _, root := range m.openKitchenBrowserProfilesRoots() {
		entries, err := os.ReadDir(root)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if !entry.IsDir() {
				continue
			}
			profileDir := filepath.Clean(filepath.Join(root, entry.Name()))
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

func (m *Manager) offlineProfileCookieDBs(runningProfiles map[string]bool) []string {
	var paths []string
	for _, profileDir := range m.offlineProfileDirs(runningProfiles) {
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
	return scheme + "://" + formatOriginHostPort(scheme, hostPart, portDigits), hostPart
}

func discoverProfileOriginsForDomain(profileDir, domain string) []string {
	if profileDir == "" || !isValidRFC1123Domain(domain) {
		return nil
	}
	defaultDir := filepath.Join(profileDir, "Default")
	var origins []string
	seen := map[string]bool{}
	for _, rel := range []string{"IndexedDB", "Local Storage"} {
		entries, err := os.ReadDir(filepath.Join(defaultDir, rel))
		if err != nil {
			continue
		}
		for _, entry := range entries {
			origin, host := extractOriginFromStorageEntryName(entry.Name())
			if origin != "" && hostMatchesManagedDomain(host, domain) && !seen[origin] {
				seen[origin] = true
				origins = append(origins, origin)
			}
		}
	}
	return origins
}

const maxOfflineStorageScanBytes = 8 * 1024 * 1024

func asciiLowerByte(b byte) byte {
	if b >= 'A' && b <= 'Z' {
		return b + ('a' - 'A')
	}
	return b
}

func isHostLabelChar(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '-'
}

func containsManagedDomainReference(data []byte, domain string) bool {
	nLen := len(domain)
	if nLen == 0 || len(data) < nLen {
		return false
	}
	first := asciiLowerByte(domain[0])
	for pos := 0; pos <= len(data)-nLen; pos++ {
		if asciiLowerByte(data[pos]) != first {
			continue
		}
		if pos > 0 && isHostLabelChar(data[pos-1]) {
			continue
		}
		end := pos + nLen
		if end < len(data) && (isHostLabelChar(data[end]) || data[end] == '.') {
			continue
		}
		matched := true
		for i := 1; i < nLen; i++ {
			if asciiLowerByte(data[pos+i]) != asciiLowerByte(domain[i]) {
				matched = false
				break
			}
		}
		if matched {
			return true
		}
	}
	return false
}

func fileReferencesManagedDomain(path, domain string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, maxOfflineStorageScanBytes))
	if err != nil {
		return false
	}
	return containsManagedDomainReference(raw, domain)
}

func dirReferencesManagedDomain(dir, domain string) bool {
	stack := []string{dir}
	for len(stack) > 0 {
		current := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		entries, err := os.ReadDir(current)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if _, host := extractOriginFromStorageEntryName(entry.Name()); host != "" && hostMatchesManagedDomain(host, domain) {
				return true
			}
			fullPath := filepath.Join(current, entry.Name())
			if entry.IsDir() {
				stack = append(stack, fullPath)
				continue
			}
			if entry.Type().IsRegular() && fileReferencesManagedDomain(fullPath, domain) {
				return true
			}
		}
	}
	return false
}

// clearOfflineProfileSiteStorage removes domain-scoped SPA storage artifacts
// (IndexedDB, Local Storage, Session Storage, Service Workers, WebStorage)
// from a stopped isolated Chromium profile without touching unrelated sites'
// cookies or per-origin directories.
func clearOfflineProfileSiteStorage(ctx context.Context, profileDir, domain string) error {
	if !isValidRFC1123Domain(domain) {
		return errors.New("invalid site domain")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	defaultDir := filepath.Join(profileDir, "Default")
	var errs []error

	// 1. Per-origin IndexedDB directories (e.g. https_app.example.com_0.indexeddb.leveldb).
	idbDir := filepath.Join(defaultDir, "IndexedDB")
	if entries, err := os.ReadDir(idbDir); err == nil {
		for _, entry := range entries {
			if _, host := extractOriginFromStorageEntryName(entry.Name()); host != "" && hostMatchesManagedDomain(host, domain) {
				if rmErr := os.RemoveAll(filepath.Join(idbDir, entry.Name())); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
					errs = append(errs, rmErr)
				}
			}
		}
	}

	// 2. Legacy per-origin Local Storage files + shared LevelDB store when referencing domain.
	localStorageDir := filepath.Join(defaultDir, "Local Storage")
	if entries, err := os.ReadDir(localStorageDir); err == nil {
		for _, entry := range entries {
			if entry.Name() == "leveldb" {
				continue
			}
			if _, host := extractOriginFromStorageEntryName(entry.Name()); host != "" && hostMatchesManagedDomain(host, domain) {
				if rmErr := os.RemoveAll(filepath.Join(localStorageDir, entry.Name())); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
					errs = append(errs, rmErr)
				}
			}
		}
	}
	localStorageLevelDB := filepath.Join(localStorageDir, "leveldb")
	if info, err := os.Stat(localStorageLevelDB); err == nil && info.IsDir() {
		if dirReferencesManagedDomain(localStorageLevelDB, domain) {
			if rmErr := os.RemoveAll(localStorageLevelDB); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
				errs = append(errs, rmErr)
			}
		}
	}

	// 3. Session Storage and Service Worker stores when referencing domain.
	for _, storeDir := range []string{
		filepath.Join(defaultDir, "Session Storage"),
		filepath.Join(defaultDir, "Service Worker", "Database"),
		filepath.Join(defaultDir, "Service Worker", "CacheStorage"),
		filepath.Join(defaultDir, "Service Worker", "ScriptCache"),
	} {
		if info, err := os.Stat(storeDir); err == nil && info.IsDir() {
			if dirReferencesManagedDomain(storeDir, domain) {
				if rmErr := os.RemoveAll(storeDir); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
					errs = append(errs, rmErr)
				}
			}
		}
	}

	// 4. WebStorage bucket subdirectories when referencing domain.
	webStorageDir := filepath.Join(defaultDir, "WebStorage")
	if entries, err := os.ReadDir(webStorageDir); err == nil {
		for _, entry := range entries {
			if !entry.IsDir() {
				continue
			}
			subDir := filepath.Join(webStorageDir, entry.Name())
			if dirReferencesManagedDomain(subDir, domain) {
				if rmErr := os.RemoveAll(subDir); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
					errs = append(errs, rmErr)
				}
			}
		}
	}

	return errors.Join(errs...)
}
