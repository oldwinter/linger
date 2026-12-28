package localtools

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
)

const (
	maxDarwinAppScanEntries  = 512
	maxDarwinLprojPerBundle  = 64
	maxDarwinLprojReadsTotal = 256
)

type explicitDarwinAppBundlePathKey struct{}

var (
	// darwinBundleLookupGOOS defaults to runtime.GOOS and may be overridden in
	// non-darwin tests that exercise the macOS bundle lookup path using temp dirs.
	darwinBundleLookupGOOS = runtime.GOOS

	// darwinUserHomeDir returns the current user's home directory for ~/Applications
	// resolution and may be overridden in tests.
	darwinUserHomeDir = func() string {
		home, err := os.UserHomeDir()
		if err != nil {
			return ""
		}
		return home
	}

	// darwinAppSearchDirs returns standard macOS application bundle directories
	// searched when Launch Services or Spotlight metadata is unavailable.
	darwinAppSearchDirs = defaultDarwinAppSearchDirs

	// lookupRunningAppPIDByName queries Launch Services for a running macOS app
	// PID by canonical name.
	lookupRunningAppPIDByName = func(ctx context.Context, name string) (int, error) {
		if runtime.GOOS != "darwin" {
			return 0, errors.New("darwin launch services unavailable")
		}
		return lsappPID(ctx, name)
	}

	// lookupBundleIDByMDLS queries Spotlight metadata for kMDItemCFBundleIdentifier.
	lookupBundleIDByMDLS = defaultLookupBundleIDByMDLS
)

func darwinBundleLookupEnabled() bool {
	return darwinBundleLookupGOOS == "darwin"
}

func defaultDarwinAppSearchDirs() []string {
	dirs := []string{
		"/Applications",
		"/System/Applications",
		"/System/Applications/Utilities",
		"/Applications/Utilities",
		"/System/Volumes/Preboot/Cryptexes/App/System/Applications",
	}
	if home := strings.TrimSpace(darwinUserHomeDir()); home != "" && filepath.IsAbs(home) {
		dirs = append(dirs, filepath.Join(home, "Applications"))
	}
	return dirs
}

func defaultLookupBundleIDByMDLS(ctx context.Context, bundlePath string) string {
	if runtime.GOOS != "darwin" || bundlePath == "" {
		return ""
	}
	ctx, cancel := context.WithTimeout(ctx, macLookupTimeout)
	defer cancel()
	out, err := runBoundedCommandOutput(ctx, 64*1024, "/usr/bin/mdls", "-name", "kMDItemCFBundleIdentifier", "-raw", "--", bundlePath)
	if err != nil {
		return ""
	}
	bundle := strings.TrimSpace(string(out))
	if bundle == "" || bundle == "(null)" {
		return ""
	}
	return bundle
}

func withExplicitDarwinAppBundlePath(ctx context.Context, bundlePath string) context.Context {
	if bundlePath == "" {
		return ctx
	}
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, explicitDarwinAppBundlePathKey{}, bundlePath)
}

func explicitDarwinAppBundlePathFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	path, _ := ctx.Value(explicitDarwinAppBundlePathKey{}).(string)
	return path
}

// explicitDarwinAppBundlePath returns a cleaned, validated absolute .app bundle
// path when raw explicitly names a bundle path (including ~/Applications/...),
// or "" for bare app names, relative names, or unsafe paths.
func explicitDarwinAppBundlePath(raw string) string {
	trimmed := strings.TrimSpace(strings.Trim(strings.TrimSpace(raw), `"'`))
	if trimmed == "" {
		return ""
	}
	if rest, ok := strings.CutPrefix(trimmed, "~/"); ok {
		home := strings.TrimSpace(darwinUserHomeDir())
		if home == "" || !filepath.IsAbs(home) {
			return ""
		}
		for _, r := range rest {
			if r < 0x20 || r == 0x7f {
				return ""
			}
		}
		for seg := range strings.SplitSeq(filepath.ToSlash(rest), "/") {
			if seg == ".." {
				return ""
			}
		}
		trimmed = filepath.Join(home, rest)
	}
	cleaned := sanitizeMacAppBundlePath(trimmed)
	if cleaned == "" {
		return ""
	}
	if stripMacAppSuffix(filepath.Base(cleaned)) == "" {
		return ""
	}
	return cleaned
}

func isUnderDarwinAppSearchDir(bundlePath string) bool {
	if bundlePath == "" {
		return false
	}
	dir := filepath.Clean(filepath.Dir(bundlePath))
	for _, root := range darwinAppSearchDirs() {
		cleanedRoot := filepath.Clean(strings.TrimSpace(root))
		if cleanedRoot != "" && dir == cleanedRoot {
			return true
		}
	}
	return false
}

func darwinPathLstatExists(bundlePath string) bool {
	if !darwinBundleLookupEnabled() || bundlePath == "" {
		return false
	}
	_, err := os.Lstat(bundlePath)
	return err == nil
}

// lookupAppBundleByNameCachedWithExplicit performs deduplicated per-request
// lookup while honoring explicit validated .app bundle paths without issuing
// a second lookupAppBundleByName call for the same canonical stem.
func lookupAppBundleByNameCachedWithExplicit(ctx context.Context, name string) (bundleID, appName string, ok bool) {
	query := canonicalDarwinAppLookupName(name)
	if query == "" {
		return "", "", false
	}
	explicitPath := explicitDarwinAppBundlePath(name)
	key := strings.ToLower(query)
	var cache *darwinAppBundleLookupCache
	if ctx != nil {
		cache, _ = ctx.Value(darwinAppBundleCacheKey{}).(*darwinAppBundleLookupCache)
	}
	if cache != nil {
		cache.mu.Lock()
		if explicitPath != "" {
			if cached, hit := cache.pathEntries[explicitPath]; hit {
				cache.mu.Unlock()
				return cached.bundleID, cached.appName, cached.ok
			}
		}
		cached, hit := cache.entries[key]
		cache.mu.Unlock()
		if hit {
			if explicitPath == "" {
				return cached.bundleID, cached.appName, cached.ok
			}
			// A canonical lookup already ran for this stem; inspect only the
			// explicit bundle on disk so mixed payloads never double-lookup.
			res := cached
			if b, n, found := resolveDarwinAppBundleAtPath(ctx, explicitPath); found {
				res = darwinAppBundleLookupResult{bundleID: b, appName: n, ok: true}
			} else if darwinPathLstatExists(explicitPath) {
				res = darwinAppBundleLookupResult{}
			}
			cache.mu.Lock()
			if cache.pathEntries == nil {
				cache.pathEntries = make(map[string]darwinAppBundleLookupResult, 2)
			}
			cache.pathEntries[explicitPath] = res
			cache.mu.Unlock()
			return res.bundleID, res.appName, res.ok
		}
	}
	lookupCtx := ctx
	if explicitPath != "" {
		lookupCtx = withExplicitDarwinAppBundlePath(ctx, explicitPath)
	}
	bundleID, appName, ok = lookupAppBundleByName(lookupCtx, query)
	if cache != nil {
		res := darwinAppBundleLookupResult{
			bundleID: bundleID,
			appName:  appName,
			ok:       ok,
		}
		cache.mu.Lock()
		if explicitPath != "" {
			if cache.pathEntries == nil {
				cache.pathEntries = make(map[string]darwinAppBundleLookupResult, 2)
			}
			cache.pathEntries[explicitPath] = res
			if isUnderDarwinAppSearchDir(explicitPath) || !darwinPathLstatExists(explicitPath) {
				cache.entries[key] = res
			}
		} else {
			cache.entries[key] = res
		}
		cache.mu.Unlock()
	}
	return bundleID, appName, ok
}

// lookupDarwinAppBundleByName resolves a macOS application display name or
// explicit .app bundle path to its bundle ID and display name without
// requiring Spotlight indexing.
func lookupDarwinAppBundleByName(ctx context.Context, name string) (bundleID, appName string, ok bool) {
	if !darwinBundleLookupEnabled() || strings.TrimSpace(name) == "" {
		return "", "", false
	}
	explicitPath := explicitDarwinAppBundlePathFromContext(ctx)
	if explicitPath == "" {
		explicitPath = explicitDarwinAppBundlePath(name)
	}
	if explicitPath != "" {
		if b, n, found := resolveDarwinAppBundleAtPath(ctx, explicitPath); found {
			return b, n, true
		}
		// If an explicit bundle path exists on disk but failed Info.plist or
		// symlink validation, fail closed instead of resolving a different app
		// that shares its filename stem.
		if darwinPathLstatExists(explicitPath) {
			return "", "", false
		}
	}
	query := canonicalDarwinAppLookupName(name)
	if query == "" {
		return "", "", false
	}
	if pid, err := lookupRunningAppPIDByName(ctx, query); err == nil && pid > 0 {
		if b, n, found := pidAppIdentity(ctx, pid); found {
			return b, n, true
		}
	}
	if b, n, found := resolveDarwinAppBundleDirectByName(ctx, query); found {
		return b, n, true
	}
	if path := sanitizeMacAppBundlePath(appPathByName(ctx, query)); path != "" {
		if b, n, found := resolveDarwinAppBundleAtPath(ctx, path); found {
			return b, n, true
		}
		if bundle := lookupBundleIDByMDLS(ctx, path); bundle != "" {
			return bundle, query, true
		}
	}
	return resolveDarwinAppBundleScanByName(ctx, query)
}

type darwinAppBundleInfo struct {
	bundleID    string
	displayName string
	name        string
	executable  string
	stem        string
	aliases     []string
}

func (info darwinAppBundleInfo) preferredDisplayName() string {
	if info.displayName != "" {
		return info.displayName
	}
	if info.name != "" {
		return info.name
	}
	return info.stem
}

func (info darwinAppBundleInfo) matchesQuery(query string) bool {
	for _, candidate := range info.aliases {
		if candidate != "" && strings.EqualFold(candidate, query) {
			return true
		}
	}
	return false
}

// resolveValidMacAppBundleRoot validates bundlePath and resolves bundle-level
// symlinks (such as Cryptex Safari under /Applications/Safari.app), requiring
// the resolved target to remain an existing absolute .app directory.
func resolveValidMacAppBundleRoot(bundlePath string) (string, bool) {
	cleaned := sanitizeMacAppBundlePath(bundlePath)
	if cleaned == "" || stripMacAppSuffix(filepath.Base(cleaned)) == "" {
		return "", false
	}
	resolved, err := filepath.EvalSymlinks(cleaned)
	if err != nil {
		return "", false
	}
	resolved = sanitizeMacAppBundlePath(resolved)
	if resolved == "" || stripMacAppSuffix(filepath.Base(resolved)) == "" {
		return "", false
	}
	fi, err := os.Stat(resolved)
	if err != nil || !fi.IsDir() {
		return "", false
	}
	return resolved, true
}

func readBoundedRegularFileInRoot(root *os.Root, relPath string, maxBytes int64) ([]byte, bool) {
	if root == nil || relPath == "" || maxBytes <= 0 {
		return nil, false
	}
	f, err := root.Open(relPath)
	if err != nil {
		return nil, false
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() {
		return nil, false
	}
	if fi.Size() < 0 || fi.Size() > maxBytes {
		return nil, false
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil || int64(len(data)) > maxBytes {
		return nil, false
	}
	return data, true
}

func readDarwinAppBundleInfo(ctx context.Context, bundlePath string) (darwinAppBundleInfo, bool) {
	resolvedRoot, ok := resolveValidMacAppBundleRoot(bundlePath)
	if !ok {
		return darwinAppBundleInfo{}, false
	}
	root, err := os.OpenRoot(resolvedRoot)
	if err != nil {
		return darwinAppBundleInfo{}, false
	}
	defer root.Close()
	return readDarwinAppBundleInfoFromRoot(ctx, root, resolvedRoot, stripMacAppSuffix(filepath.Base(bundlePath)))
}

func readDarwinAppBundleInfoFromRoot(ctx context.Context, root *os.Root, resolvedRoot, fallbackStem string) (darwinAppBundleInfo, bool) {
	data, ok := readBoundedRegularFileInRoot(root, "Contents/Info.plist", maxDarwinInfoPlistBytes)
	if !ok {
		return darwinAppBundleInfo{}, false
	}
	values, ok := parseDarwinPlistStringMap(data)
	if !ok && runtime.GOOS == "darwin" && needsDarwinPlutilFallback(data) {
		safePlistPath := filepath.Join(resolvedRoot, "Contents", "Info.plist")
		plCtx, cancel := context.WithTimeout(ctx, macLookupTimeout)
		xmlOut, execErr := runBoundedCommandOutput(plCtx, maxDarwinInfoPlistBytes, "/usr/bin/plutil", "-convert", "xml1", "-o", "-", "--", safePlistPath)
		cancel()
		if execErr == nil {
			values, ok = parseDarwinXMLPlistStringMap(xmlOut)
		}
	}
	if !ok {
		return darwinAppBundleInfo{}, false
	}
	bundleID := sanitizeDarwinPlistString(values["CFBundleIdentifier"])
	if bundleID == "" {
		return darwinAppBundleInfo{}, false
	}
	stem := sanitizeDarwinPlistString(fallbackStem)
	if stem == "" {
		stem = sanitizeDarwinPlistString(stripMacAppSuffix(filepath.Base(resolvedRoot)))
	}
	displayNameMac := sanitizeDarwinPlistString(values["CFBundleDisplayName-macos"])
	displayNameBase := sanitizeDarwinPlistString(values["CFBundleDisplayName"])
	nameMac := sanitizeDarwinPlistString(values["CFBundleName-macos"])
	nameBase := sanitizeDarwinPlistString(values["CFBundleName"])
	executable := sanitizeDarwinPlistString(values["CFBundleExecutable"])

	displayName := displayNameMac
	if displayName == "" {
		displayName = displayNameBase
	}
	bundleName := nameMac
	if bundleName == "" {
		bundleName = nameBase
	}
	return darwinAppBundleInfo{
		bundleID:    bundleID,
		displayName: displayName,
		name:        bundleName,
		executable:  executable,
		stem:        stem,
		aliases: []string{
			displayNameMac,
			displayNameBase,
			nameMac,
			nameBase,
			executable,
			stem,
		},
	}, true
}

func resolveDarwinAppBundleAtPath(ctx context.Context, bundlePath string) (bundleID, appName string, ok bool) {
	if !darwinBundleLookupEnabled() || bundlePath == "" {
		return "", "", false
	}
	info, found := readDarwinAppBundleInfo(ctx, bundlePath)
	if !found {
		return "", "", false
	}
	return info.bundleID, info.preferredDisplayName(), true
}

func isSafeDarwinAppStem(stem string) bool {
	if stem == "" || stem == "." || stem == ".." {
		return false
	}
	if strings.ContainsAny(stem, `/\`) {
		return false
	}
	for _, r := range stem {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

func resolveDarwinAppBundleDirectByName(ctx context.Context, query string) (bundleID, appName string, ok bool) {
	if !isSafeDarwinAppStem(query) {
		return "", "", false
	}
	seenDirs := make(map[string]bool, 8)
	for _, dir := range darwinAppSearchDirs() {
		cleanedDir := filepath.Clean(strings.TrimSpace(dir))
		if cleanedDir == "" || !filepath.IsAbs(cleanedDir) || seenDirs[cleanedDir] {
			continue
		}
		seenDirs[cleanedDir] = true
		candidate := filepath.Join(cleanedDir, query+".app")
		if filepath.Dir(candidate) != cleanedDir {
			continue
		}
		if b, n, found := resolveDarwinAppBundleAtPath(ctx, candidate); found {
			return b, n, true
		}
	}
	return "", "", false
}

type scannedDarwinAppCandidate struct {
	bundlePath string
	stem       string
}

func collectTopLevelDarwinAppBundles() []scannedDarwinAppCandidate {
	var candidates []scannedDarwinAppCandidate
	seenDirs := make(map[string]bool, 8)
	for _, dir := range darwinAppSearchDirs() {
		cleanedDir := filepath.Clean(strings.TrimSpace(dir))
		if cleanedDir == "" || !filepath.IsAbs(cleanedDir) || seenDirs[cleanedDir] {
			continue
		}
		seenDirs[cleanedDir] = true
		entries, err := os.ReadDir(cleanedDir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if len(candidates) >= maxDarwinAppScanEntries {
				return candidates
			}
			entryName := entry.Name()
			if len(entryName) <= 4 || !strings.EqualFold(entryName[len(entryName)-4:], ".app") {
				continue
			}
			stem := stripMacAppSuffix(entryName)
			if !isSafeDarwinAppStem(stem) {
				continue
			}
			bundlePath := filepath.Join(cleanedDir, entryName)
			if filepath.Dir(bundlePath) != cleanedDir {
				continue
			}
			candidates = append(candidates, scannedDarwinAppCandidate{
				bundlePath: bundlePath,
				stem:       stem,
			})
		}
	}
	return candidates
}

func resolveDarwinAppBundleScanByName(ctx context.Context, query string) (bundleID, appName string, ok bool) {
	if strings.TrimSpace(query) == "" {
		return "", "", false
	}
	candidates := collectTopLevelDarwinAppBundles()
	if len(candidates) == 0 {
		return "", "", false
	}
	// Pass 1: case-insensitive filename stem match handles case-sensitive
	// filesystems without parsing unrelated bundles.
	for _, cand := range candidates {
		if strings.EqualFold(cand.stem, query) {
			if b, n, found := resolveDarwinAppBundleAtPath(ctx, cand.bundlePath); found {
				return b, n, true
			}
		}
	}
	// Pass 2: match Info.plist display/bundle/executable names across bounded
	// top-level bundles while collecting valid roots for optional .lproj checks.
	type parsedCandidate struct {
		resolvedRoot string
		info         darwinAppBundleInfo
	}
	parsed := make([]parsedCandidate, 0, len(candidates))
	for _, cand := range candidates {
		if ctx != nil && ctx.Err() != nil {
			return "", "", false
		}
		resolvedRoot, valid := resolveValidMacAppBundleRoot(cand.bundlePath)
		if !valid {
			continue
		}
		root, err := os.OpenRoot(resolvedRoot)
		if err != nil {
			continue
		}
		info, found := readDarwinAppBundleInfoFromRoot(ctx, root, resolvedRoot, cand.stem)
		_ = root.Close()
		if !found {
			continue
		}
		if info.matchesQuery(query) {
			return info.bundleID, info.preferredDisplayName(), true
		}
		parsed = append(parsed, parsedCandidate{resolvedRoot: resolvedRoot, info: info})
	}
	// Pass 3: match localized Contents/Resources/*.lproj/InfoPlist.strings
	// entries with strict read budgets and os.Root symlink confinement.
	lprojReads := 0
	for _, item := range parsed {
		if lprojReads >= maxDarwinLprojReadsTotal {
			break
		}
		if ctx != nil && ctx.Err() != nil {
			return "", "", false
		}
		if matchedName, matched := matchDarwinLocalizedBundleStrings(item.resolvedRoot, query, &lprojReads); matched {
			displayName := matchedName
			if displayName == "" {
				displayName = item.info.preferredDisplayName()
			}
			return item.info.bundleID, displayName, true
		}
	}
	return "", "", false
}

func matchDarwinLocalizedBundleStrings(resolvedRoot, query string, totalReads *int) (string, bool) {
	root, err := os.OpenRoot(resolvedRoot)
	if err != nil {
		return "", false
	}
	defer root.Close()
	resDir, err := root.Open("Contents/Resources")
	if err != nil {
		return "", false
	}
	entries, err := resDir.ReadDir(maxDarwinLprojPerBundle * 4)
	_ = resDir.Close()
	if err != nil && !errors.Is(err, io.EOF) {
		return "", false
	}
	lprojNames := make([]string, 0, min(len(entries), maxDarwinLprojPerBundle))
	for _, entry := range entries {
		name := entry.Name()
		if len(name) <= 6 || !strings.EqualFold(name[len(name)-6:], ".lproj") {
			continue
		}
		if strings.ContainsAny(name, `/\`) {
			continue
		}
		lprojNames = append(lprojNames, name)
		if len(lprojNames) >= maxDarwinLprojPerBundle {
			break
		}
	}
	sort.Strings(lprojNames)
	for _, lproj := range lprojNames {
		if *totalReads >= maxDarwinLprojReadsTotal {
			return "", false
		}
		rel := "Contents/Resources/" + lproj + "/InfoPlist.strings"
		data, ok := readBoundedRegularFileInRoot(root, rel, maxDarwinStringsFileBytes)
		if !ok {
			continue
		}
		*totalReads++
		values := parseDarwinStringsFile(data)
		for _, key := range []string{"CFBundleDisplayName-macos", "CFBundleDisplayName", "CFBundleName-macos", "CFBundleName"} {
			val := sanitizeDarwinPlistString(values[key])
			if val != "" && strings.EqualFold(val, query) {
				return val, true
			}
		}
	}
	return "", false
}
