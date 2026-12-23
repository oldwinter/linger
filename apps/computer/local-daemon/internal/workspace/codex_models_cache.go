package workspace

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// Codex refetches its model catalog with a blocking GET /models when its home
// has no models_cache.json fetched within the last five minutes. Every Context,
// model session and one-shot model call has its own home, so each would pay
// that fetch on its first thread. A home is instead seeded with the newest
// cache another home of the same account and Codex version holds, stamped as
// fetched now: app-server refreshes the catalog online in the background as
// soon as it starts, so the stamp only spares the blocking fetch. Codex still
// checks the copied cache's client_version and identity itself.
const (
	codexModelsCacheName          = "models_cache.json"
	codexModelsCacheMaxBytes      = 8 << 20
	codexModelsCacheMaxCandidates = 8
	// codexModelsCacheTTL is how long Codex treats a fetched catalog as fresh.
	codexModelsCacheTTL = 5 * time.Minute
	// codexModelsCacheMaxSeedAge caps how old a cache may be and still be
	// re-stamped as fresh; older caches are skipped so Codex refreshes live.
	codexModelsCacheMaxSeedAge = time.Hour
)

// CodexModelsCachePeers names the Codex homes on this Computer whose models
// cache a new home may reuse. The user's source home is always one of them.
type CodexModelsCachePeers struct {
	// Roots hold Codex homes as their direct children.
	Roots []string
	// Homes are single Codex homes.
	Homes []string
}

// CodexRuntimeHomesDir is the directory under a Runtime home root that holds
// every Context's Codex home.
func CodexRuntimeHomesDir(runtimeHomeRoot string) string {
	return filepath.Join(runtimeHomeRoot, "codex")
}

type codexAuthIdentity struct{ mode, account string }

type codexModelsCacheCandidate struct {
	path    string
	modTime time.Time
}

type codexModelsCacheEntry struct {
	data       []byte
	fetchedAt  time.Time
	originTime time.Time
}

type codexModelsCacheReport struct {
	outcome      string
	hasCandidate bool
	cacheAge     time.Duration
	hasOwn       bool
	ownAge       time.Duration
}

// seedCodexModelsCache is best effort. It writes at most one models_cache.json
// into home and logs exactly one record, at Info only when it wrote or failed;
// it never fails the caller.
func seedCodexModelsCache(root projectionDirHandle, home, sourceHome, codexVersion string, peers CodexModelsCachePeers, logger *slog.Logger) {
	if logger == nil {
		logger = slog.Default()
	}
	var report codexModelsCacheReport
	err := planCodexModelsCacheSeed(root, home, sourceHome, codexVersion, peers, time.Now(), &report)
	if err != nil {
		report.outcome = "error"
	}
	attrs := []any{"outcome", report.outcome}
	if report.hasCandidate {
		attrs = append(attrs, "cache_age_ms", report.cacheAge.Milliseconds())
	}
	if report.hasOwn {
		attrs = append(attrs, "own_cache_age_ms", report.ownAge.Milliseconds())
	}
	level := slog.LevelDebug
	if err != nil {
		attrs = append(attrs, "error", err.Error())
		level = slog.LevelInfo
	}
	if report.outcome == "seeded" || report.outcome == "renewed" {
		level = slog.LevelInfo
	}
	logger.Log(context.Background(), level, "codex models cache seed", attrs...)
}

func planCodexModelsCacheSeed(root projectionDirHandle, home, sourceHome, codexVersion string, peers CodexModelsCachePeers, now time.Time, report *codexModelsCacheReport) error {
	identity, ok := readCodexAuthIdentityFromHandle(root, home)
	if !ok {
		report.outcome = "no_auth"
		return nil
	}
	version := codexClientVersion(codexVersion)
	own, ownOK := readCodexModelsCache(openOwnCodexModelsCache(root, home), version)
	ownReusable := false
	if ownOK {
		report.hasOwn, report.ownAge = true, now.Sub(own.fetchedAt)
		if report.ownAge < codexModelsCacheTTL {
			report.outcome = "own_fresh"
			return nil
		}
		ownReusable = now.Sub(own.originTime) <= codexModelsCacheMaxSeedAge
	}
	if sourceHome != "" {
		peers.Homes = append(slices.Clone(peers.Homes), sourceHome)
	}
	// Candidates are newest first by mtime, which Codex sets when it writes the
	// cache and seeding preserves from originTime; the first usable one within
	// the seed age cap wins and the rest are never read.
	var best *codexModelsCacheEntry
	for _, candidate := range listCodexModelsCacheCandidates(home, peers) {
		entry, ok := readPeerCodexModelsCache(filepath.Dir(candidate.path), identity, version, now)
		if ok {
			best = &entry
			break
		}
	}
	outcome := "seeded"
	switch {
	case best != nil:
		report.hasCandidate, report.cacheAge = true, now.Sub(best.originTime)
		if ownReusable && own.originTime.After(best.originTime) {
			best, outcome = &own, "renewed"
		}
	case ownReusable:
		best, outcome = &own, "renewed"
	default:
		report.outcome = "no_candidate"
		return nil
	}
	data, err := stampCodexModelsCache(best.data, now)
	if err != nil {
		return err
	}
	if err := replaceProjectionFile(root, codexModelsCacheName, data); err != nil {
		return err
	}
	// Preserve the upstream origin timestamp in file mtime so re-stamped copies
	// neither renew indefinitely past codexModelsCacheMaxSeedAge nor outrank
	// fresher caches written directly by Codex.
	if err := root.Chtimes(codexModelsCacheName, best.originTime, best.originTime); err != nil {
		return err
	}
	report.outcome = outcome
	return nil
}

// stampCodexModelsCache returns the cache with fetched_at set to now and every
// other field kept as it was.
func stampCodexModelsCache(data []byte, now time.Time) ([]byte, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return nil, err
	}
	stamp, err := json.Marshal(now.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return nil, err
	}
	fields["fetched_at"] = stamp
	return json.Marshal(fields)
}

// codexClientVersion is the bare X.Y.Z version Codex writes and validates as a
// cache's client_version; a probed version may carry the "codex-cli " banner
// and prerelease or build suffixes.
func codexClientVersion(version string) string {
	version = strings.TrimPrefix(strings.TrimSpace(version), "codex-cli ")
	if i := strings.IndexAny(version, "-+"); i > 0 {
		version = version[:i]
	}
	return version
}

func openOwnCodexModelsCache(root projectionDirHandle, home string) func() (*os.File, error) {
	if pdir, ok := root.(*pinnedDir); ok {
		return func() (*os.File, error) { return pdir.Open(codexModelsCacheName) }
	}
	return func() (*os.File, error) { return openFileReadNonBlocking(filepath.Join(home, codexModelsCacheName)) }
}

func readCodexAuthIdentityFromHandle(root projectionDirHandle, home string) (codexAuthIdentity, bool) {
	if pdir, ok := root.(*pinnedDir); ok {
		return readCodexAuthIdentityOpener(func() (*os.File, error) {
			return pdir.openChildReadFollowNonBlocking("auth.json")
		})
	}
	return readCodexAuthIdentityOpener(func() (*os.File, error) {
		return openFileReadNonBlocking(filepath.Join(home, "auth.json"))
	})
}

func readPeerCodexModelsCache(peerDirPath string, wantIdentity codexAuthIdentity, version string, now time.Time) (codexModelsCacheEntry, bool) {
	peerDir, err := openPinnedDirFresh(peerDirPath)
	if err != nil {
		return codexModelsCacheEntry{}, false
	}
	defer peerDir.Close()
	peerID, ok := readCodexAuthIdentityOpener(func() (*os.File, error) {
		return peerDir.openChildReadFollowNonBlocking("auth.json")
	})
	if !ok || peerID != wantIdentity {
		return codexModelsCacheEntry{}, false
	}
	entry, ok := readCodexModelsCache(func() (*os.File, error) {
		return peerDir.Open(codexModelsCacheName)
	}, version)
	if !ok || now.Sub(entry.originTime) > codexModelsCacheMaxSeedAge {
		return codexModelsCacheEntry{}, false
	}
	return entry, true
}

// readCodexAuthIdentityOpener returns the account identity of a Codex auth.json
// using a non-blocking opener. Its contents are never logged.
func readCodexAuthIdentityOpener(open func() (*os.File, error)) (codexAuthIdentity, bool) {
	data, _, err := readCappedFile(open, codexModelsCacheMaxBytes)
	if err != nil {
		return codexAuthIdentity{}, false
	}
	var auth struct {
		AuthMode string `json:"auth_mode"`
		Tokens   struct {
			AccountID string `json:"account_id"`
		} `json:"tokens"`
	}
	if json.Unmarshal(data, &auth) != nil || auth.AuthMode == "" || auth.Tokens.AccountID == "" {
		return codexAuthIdentity{}, false
	}
	return codexAuthIdentity{mode: auth.AuthMode, account: auth.Tokens.AccountID}, true
}

// listCodexModelsCacheCandidates stats the peer homes and keeps the newest few
// by mtime. Symlinks and non-directories are not homes, and home itself is
// never its own candidate. Uses non-blocking directory opens so write-less
// FIFOs never hang seeding (P1-6).
func listCodexModelsCacheCandidates(home string, peers CodexModelsCachePeers) []codexModelsCacheCandidate {
	homes := slices.Clone(peers.Homes)
	for _, parent := range peers.Roots {
		f, err := openDirNonBlocking(parent)
		if err != nil {
			continue
		}
		entries, readErr := f.ReadDir(-1)
		_ = f.Close()
		if readErr != nil {
			continue
		}
		for _, entry := range entries {
			if entry.IsDir() {
				homes = append(homes, filepath.Join(parent, entry.Name()))
			}
		}
	}
	seen := map[string]bool{filepath.Clean(home): true}
	var found []codexModelsCacheCandidate
	for _, peer := range homes {
		peer = filepath.Clean(peer)
		if peer == "" || seen[peer] {
			continue
		}
		seen[peer] = true
		path := filepath.Join(peer, codexModelsCacheName)
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		found = append(found, codexModelsCacheCandidate{path: path, modTime: info.ModTime()})
	}
	slices.SortFunc(found, func(a, b codexModelsCacheCandidate) int { return b.modTime.Compare(a.modTime) })
	if len(found) > codexModelsCacheMaxCandidates {
		found = found[:codexModelsCacheMaxCandidates]
	}
	return found
}

func readCodexModelsCache(open func() (*os.File, error), version string) (codexModelsCacheEntry, bool) {
	data, modTime, err := readCappedFile(open, codexModelsCacheMaxBytes)
	if err != nil {
		return codexModelsCacheEntry{}, false
	}
	fetchedAt, ok := validCodexModelsCache(data, version)
	if !ok {
		return codexModelsCacheEntry{}, false
	}
	originTime := fetchedAt
	if !modTime.IsZero() && modTime.Before(fetchedAt) {
		originTime = modTime
	}
	return codexModelsCacheEntry{data: data, fetchedAt: fetchedAt, originTime: originTime}, true
}

// validCodexModelsCache checks only the fields that select a cache. An empty
// version accepts any client_version.
func validCodexModelsCache(data []byte, version string) (time.Time, bool) {
	var header struct {
		FetchedAt     string `json:"fetched_at"`
		ClientVersion string `json:"client_version"`
	}
	if json.Unmarshal(data, &header) != nil || header.ClientVersion == "" {
		return time.Time{}, false
	}
	if version != "" && header.ClientVersion != version {
		return time.Time{}, false
	}
	fetchedAt, err := time.Parse(time.RFC3339Nano, header.FetchedAt)
	if err != nil {
		return time.Time{}, false
	}
	return fetchedAt, true
}

// readCappedFile reads a regular file no larger than limit bytes and returns
// its modification time. The opener decides whether links are followed;
// projected auth.json is a link.
func readCappedFile(open func() (*os.File, error), limit int64) ([]byte, time.Time, error) {
	file, err := open()
	if err != nil {
		return nil, time.Time{}, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, time.Time{}, err
	}
	if !info.Mode().IsRegular() {
		return nil, time.Time{}, errors.New("not a regular file")
	}
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil {
		return nil, time.Time{}, err
	}
	if int64(len(data)) > limit {
		return nil, time.Time{}, errors.New("file exceeds size limit")
	}
	return data, info.ModTime(), nil
}
