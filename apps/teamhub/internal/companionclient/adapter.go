package companionclient

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"path"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/wikisync"
)

// SyncFile represents one logical file participating in E2EE Companion sync.
type SyncFile struct {
	Path      string    `json:"path"`
	Content   []byte    `json:"content"`
	UpdatedAt time.Time `json:"updated_at"`
	Deleted   bool      `json:"deleted,omitempty"`
}

// SyncSourceAdapter collects and applies logical files for one syncable domain
// (Agent packages v2.0, Living Wiki assets, or future vaultmirror mounts).
type SyncSourceAdapter interface {
	Name() string
	Collect(ctx context.Context, tenantID, accountID string) ([]SyncFile, error)
	Apply(ctx context.Context, tenantID, accountID string, files []SyncFile) error
}

// VaultMirrorHook is an optional extension alias for mounting future
// vaultmirror adapters without changing the core Companion sync engine.
type VaultMirrorHook = SyncSourceAdapter

// AgentPackageBridge abstracts agentpackage.Service bundle export and import so
// Companion sync reuses the v2.0 portable Agent bundle format directly.
type AgentPackageBridge interface {
	ExportBundleForSponsor(
		ctx context.Context,
		accountID, tenantID string,
		opts agentpackage.BundleExportOptions,
	) (agentpackage.ExportResult, error)
	ImportForSponsor(
		ctx context.Context,
		accountID, tenantID string,
		archiveBytes []byte,
		opts agentpackage.ImportOptions,
	) (agentpackage.ImportOutcome, error)
}

// AgentPackageSyncAdapter syncs portable Agent v2.0 bundle contents (never raw
// credentials or private secrets) under the "agents-bundle/" logical prefix.
type AgentPackageSyncAdapter struct {
	bridge AgentPackageBridge
}

// NewAgentPackageSyncAdapter builds a SyncSourceAdapter backed by agentpackage v2.0.
func NewAgentPackageSyncAdapter(bridge AgentPackageBridge) *AgentPackageSyncAdapter {
	return &AgentPackageSyncAdapter{bridge: bridge}
}

// Name returns the adapter's canonical namespace.
func (a *AgentPackageSyncAdapter) Name() string { return "agentpackage" }

// Collect exports the caller's non-secret Agent v2.0 bundle files for sync.
func (a *AgentPackageSyncAdapter) Collect(ctx context.Context, tenantID, accountID string) ([]SyncFile, error) {
	if a == nil || a.bridge == nil {
		return nil, nil
	}
	opts := agentpackage.DefaultBundleExportOptions()
	opts.IncludePersonalProfile = true
	opts.IncludeMyRules = true
	opts.IncludeAccountSettings = true
	result, err := a.bridge.ExportBundleForSponsor(ctx, accountID, tenantID, opts)
	if err != nil {
		// Empty workspace (no agents yet) is a normal initial state.
		if strings.Contains(strings.ToLower(err.Error()), "at least one agent") {
			return nil, nil
		}
		return nil, err
	}
	if result.Blocked {
		return nil, &SecretScanError{Cause: ErrSecretScanBlocked, Findings: result.Findings}
	}
	if len(result.Archive) == 0 {
		return nil, nil
	}
	zr, err := zip.NewReader(bytes.NewReader(result.Archive), int64(len(result.Archive)))
	if err != nil {
		return nil, fmt.Errorf("read agent bundle archive: %w", err)
	}
	files := make([]SyncFile, 0, len(zr.File))
	for _, zf := range zr.File {
		if zf.FileInfo().IsDir() {
			continue
		}
		rel := normalizeSyncPath(zf.Name)
		clean := normalizeSyncPath("agents-bundle/" + rel)
		if rel == "" || clean == "" {
			continue
		}
		rc, openErr := zf.Open()
		if openErr != nil {
			return nil, openErr
		}
		data, readErr := io.ReadAll(io.LimitReader(rc, 16<<20))
		_ = rc.Close()
		if readErr != nil {
			return nil, readErr
		}
		data = canonicalizeAgentBundleFile(rel, data)
		files = append(files, SyncFile{
			Path:      clean,
			Content:   data,
			UpdatedAt: zf.Modified.UTC(),
		})
	}
	return files, nil
}

// Apply re-packages synced "agents-bundle/" files into a valid v2.0 ZIP archive
// and imports them through agentpackage.Service with overwrite merge semantics.
// When files contains only incremental deltas (for example a single modified
// agents/<slug>/MEMORY.md without bundle.json), Apply overlays those changes
// onto the current locally exported bundle so ParseAndValidateUpload always
// receives a complete, self-consistent v2.0 bundle archive.
func (a *AgentPackageSyncAdapter) Apply(ctx context.Context, tenantID, accountID string, files []SyncFile) error {
	if a == nil || a.bridge == nil {
		return nil
	}
	incoming := make([]SyncFile, 0)
	incomingLive := make(map[string][]byte)
	hasAgentDeletions := false
	for _, f := range files {
		if !strings.HasPrefix(f.Path, "agents-bundle/") {
			continue
		}
		rel := normalizeSyncPath(strings.TrimPrefix(f.Path, "agents-bundle/"))
		if rel == "" || strings.Contains(rel, ".conflict-") {
			continue
		}
		incoming = append(incoming, SyncFile{
			Path:      rel,
			Content:   slices.Clone(f.Content),
			UpdatedAt: f.UpdatedAt,
			Deleted:   f.Deleted,
		})
		if f.Deleted {
			if strings.HasPrefix(rel, "agents/") {
				hasAgentDeletions = true
			}
		} else {
			incomingLive[rel] = f.Content
		}
	}
	if len(incoming) == 0 {
		return nil
	}

	completeIncomingBundle := isCompleteAgentBundleMap(incomingLive)
	merged := make(map[string][]byte, len(incomingLive))
	if !completeIncomingBundle {
		baseline, err := a.Collect(ctx, tenantID, accountID)
		if err != nil {
			return fmt.Errorf("collect local agent bundle baseline for incremental apply: %w", err)
		}
		for _, bf := range baseline {
			if !strings.HasPrefix(bf.Path, "agents-bundle/") {
				continue
			}
			rel := normalizeSyncPath(strings.TrimPrefix(bf.Path, "agents-bundle/"))
			if rel == "" || strings.Contains(rel, ".conflict-") {
				continue
			}
			merged[rel] = slices.Clone(bf.Content)
		}
	}

	for _, f := range incoming {
		if f.Deleted {
			delete(merged, f.Path)
			continue
		}
		merged[f.Path] = slices.Clone(f.Content)
	}

	reconcileMergedAgentBundle(merged)
	if len(merged) == 0 {
		return nil
	}
	if _, hasBundle := merged[agentpackage.BundleManifestFilename]; !hasBundle {
		if _, hasSingle := merged[agentpackage.ManifestFilename]; !hasSingle {
			// All incoming entries were deletions or lacked any bundle/manifest root.
			hasNonDeleted := false
			for _, f := range incoming {
				if !f.Deleted {
					hasNonDeleted = true
					break
				}
			}
			if !hasNonDeleted {
				return nil
			}
			return fmt.Errorf("cannot apply incomplete agent bundle delta without %s", agentpackage.BundleManifestFilename)
		}
	}

	paths := make([]string, 0, len(merged))
	for rel := range merged {
		paths = append(paths, rel)
	}
	slices.Sort(paths)

	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, rel := range paths {
		fw, err := zw.Create(rel)
		if err != nil {
			_ = zw.Close()
			return err
		}
		if _, err := fw.Write(merged[rel]); err != nil {
			_ = zw.Close()
			return err
		}
	}
	if err := zw.Close(); err != nil {
		return err
	}
	opts := agentpackage.DefaultImportOptions()
	opts.ConflictPolicy = agentpackage.ConflictPolicyOverwrite
	opts.PruneAbsentGeneralAgents = completeIncomingBundle || hasAgentDeletions
	_, err := a.bridge.ImportForSponsor(ctx, accountID, tenantID, buf.Bytes(), opts)
	return err
}

const canonicalBundleExportedAt = "2000-01-01T00:00:00Z"

// canonicalizeAgentBundleFile strips non-deterministic exported_at timestamps
// from bundle.json and agents/<slug>/manifest.json so unchanged workspaces hash
// identically across exports and never trigger spurious sync conflicts.
func canonicalizeAgentBundleFile(relPath string, data []byte) []byte {
	isManifest := relPath == agentpackage.BundleManifestFilename ||
		relPath == agentpackage.ManifestFilename ||
		(strings.HasPrefix(relPath, "agents/") && strings.HasSuffix(relPath, "/"+agentpackage.ManifestFilename))
	if !isManifest || len(data) == 0 {
		return data
	}
	var obj map[string]any
	if err := json.Unmarshal(data, &obj); err != nil {
		return data
	}
	if _, hasExportedAt := obj["exported_at"]; !hasExportedAt {
		return data
	}
	obj["exported_at"] = canonicalBundleExportedAt
	encoded, err := json.MarshalIndent(obj, "", "  ")
	if err != nil {
		return data
	}
	return append(encoded, '\n')
}

func isCompleteAgentBundleMap(entries map[string][]byte) bool {
	rawBundle, hasBundle := entries[agentpackage.BundleManifestFilename]
	if !hasBundle || len(rawBundle) == 0 {
		return false
	}
	var manifest agentpackage.BundleManifest
	if err := json.Unmarshal(rawBundle, &manifest); err != nil {
		return false
	}
	for _, item := range manifest.Agents {
		slug := strings.TrimSpace(item.Slug)
		if slug == "" {
			return false
		}
		if _, ok := entries["agents/"+slug+"/"+agentpackage.ManifestFilename]; !ok {
			return false
		}
	}
	return true
}

func reconcileMergedAgentBundle(merged map[string][]byte) {
	rawBundle, hasBundle := merged[agentpackage.BundleManifestFilename]
	if !hasBundle || len(rawBundle) == 0 {
		return
	}
	var manifest agentpackage.BundleManifest
	if err := json.Unmarshal(rawBundle, &manifest); err != nil {
		return
	}

	presentSlugs := map[string]agentpackage.Manifest{}
	for rel, raw := range merged {
		if !strings.HasPrefix(rel, "agents/") || !strings.HasSuffix(rel, "/"+agentpackage.ManifestFilename) {
			continue
		}
		trimmed := strings.TrimPrefix(rel, "agents/")
		trimmed = strings.TrimSuffix(trimmed, "/"+agentpackage.ManifestFilename)
		if trimmed == "" || strings.Contains(trimmed, "/") {
			continue
		}
		var am agentpackage.Manifest
		if err := json.Unmarshal(raw, &am); err == nil {
			presentSlugs[trimmed] = am
		}
	}

	// Prune orphan files under agents/<slug>/... whose manifest.json no longer exists.
	for rel := range merged {
		if !strings.HasPrefix(rel, "agents/") {
			continue
		}
		rest := strings.TrimPrefix(rel, "agents/")
		slug, _, hasSlash := strings.Cut(rest, "/")
		if !hasSlash || slug == "" {
			continue
		}
		if _, exists := presentSlugs[slug]; !exists {
			delete(merged, rel)
		}
	}

	// Keep bundle.json agents index aligned with present agent manifests.
	kept := make([]agentpackage.BundleAgentIndexEntry, 0, len(presentSlugs))
	seen := make(map[string]struct{}, len(presentSlugs))
	changed := false
	for _, entry := range manifest.Agents {
		if _, ok := presentSlugs[entry.Slug]; !ok {
			changed = true
			continue
		}
		kept = append(kept, entry)
		seen[entry.Slug] = struct{}{}
	}
	extraSlugs := make([]string, 0)
	for slug := range presentSlugs {
		if _, ok := seen[slug]; !ok {
			extraSlugs = append(extraSlugs, slug)
		}
	}
	slices.Sort(extraSlugs)
	for _, slug := range extraSlugs {
		am := presentSlugs[slug]
		kept = append(kept, agentpackage.BundleAgentIndexEntry{
			Slug:           slug,
			Name:           am.Agent.Name,
			AgentType:      am.Agent.AgentType,
			Description:    am.Agent.Description,
			AvatarKey:      am.Agent.AvatarKey,
			HasAvatarImage: am.Includes.HasAvatarImage,
		})
		changed = true
	}
	if !changed {
		return
	}
	manifest.Agents = kept
	if encoded, err := json.MarshalIndent(manifest, "", "  "); err == nil {
		merged[agentpackage.BundleManifestFilename] = canonicalizeAgentBundleFile(
			agentpackage.BundleManifestFilename,
			append(encoded, '\n'),
		)
	}
}

// WikiAssetBridge abstracts reading and writing Living Wiki Markdown assets.
type WikiAssetBridge interface {
	ListWikiPages(ctx context.Context, tenantID, accountID string) ([]SyncFile, error)
	WriteWikiPages(ctx context.Context, tenantID, accountID string, files []SyncFile) error
}

// WikiSyncAdapter synchronizes Living Wiki Markdown assets under "wiki/".
type WikiSyncAdapter struct {
	bridge WikiAssetBridge
}

// NewWikiSyncAdapter builds a SyncSourceAdapter for Living Wiki assets.
func NewWikiSyncAdapter(bridge WikiAssetBridge) *WikiSyncAdapter {
	return &WikiSyncAdapter{bridge: bridge}
}

// Name returns the adapter's canonical namespace.
func (w *WikiSyncAdapter) Name() string { return "wiki" }

// Collect reads Living Wiki pages prefixed under "wiki/".
func (w *WikiSyncAdapter) Collect(ctx context.Context, tenantID, accountID string) ([]SyncFile, error) {
	if w == nil || w.bridge == nil {
		return nil, nil
	}
	raw, err := w.bridge.ListWikiPages(ctx, tenantID, accountID)
	if err != nil {
		return nil, err
	}
	out := make([]SyncFile, 0, len(raw))
	for _, f := range raw {
		p := normalizeSyncPath(f.Path)
		if p == "" {
			continue
		}
		if !strings.HasPrefix(p, "wiki/") {
			p = "wiki/" + p
		}
		out = append(out, SyncFile{
			Path:      p,
			Content:   slices.Clone(f.Content),
			UpdatedAt: f.UpdatedAt,
			Deleted:   f.Deleted,
		})
	}
	return out, nil
}

// Apply writes synced "wiki/" files (including lossless .conflict-*.md files)
// back to the Living Wiki bridge.
func (w *WikiSyncAdapter) Apply(ctx context.Context, tenantID, accountID string, files []SyncFile) error {
	if w == nil || w.bridge == nil {
		return nil
	}
	var wikiFiles []SyncFile
	for _, f := range files {
		if !strings.HasPrefix(f.Path, "wiki/") {
			continue
		}
		wikiFiles = append(wikiFiles, SyncFile{
			Path:      strings.TrimPrefix(f.Path, "wiki/"),
			Content:   slices.Clone(f.Content),
			UpdatedAt: f.UpdatedAt,
			Deleted:   f.Deleted,
		})
	}
	if len(wikiFiles) == 0 {
		return nil
	}
	return w.bridge.WriteWikiPages(ctx, tenantID, accountID, wikiFiles)
}

// IsForbiddenSecretPath reports whether a logical path refers to a local
// environment, private key, or credential file that must NEVER be synced.
func IsForbiddenSecretPath(rawPath string) bool {
	cleaned := strings.ToLower(normalizeSyncPath(rawPath))
	if cleaned == "" {
		return true
	}
	base := path.Base(cleaned)
	if base == ".env" || strings.HasPrefix(base, ".env.") || strings.HasSuffix(base, ".env") {
		return true
	}
	for _, ext := range []string{".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".netrc"} {
		if strings.HasSuffix(base, ext) {
			return true
		}
	}
	for _, seg := range strings.Split(cleaned, "/") {
		if seg == ".ssh" || seg == ".aws" || seg == ".gnupg" || seg == "secrets" {
			return true
		}
	}
	for _, needle := range []string{"credentials.json", "oauth_token", "oauth-token", "id_rsa", "id_ed25519", "secret_key", "api_key"} {
		if strings.Contains(base, needle) {
			return true
		}
	}
	return false
}

// FilterAndScanSyncFiles strips forbidden secret files (.env, private key files,
// OAuth token files) and runs the mandatory secret scanner across all remaining
// text files. Any detected credential hard-blocks sync with *SecretScanError.
func FilterAndScanSyncFiles(files []SyncFile) ([]SyncFile, []string, error) {
	kept := make([]SyncFile, 0, len(files))
	excluded := make([]string, 0)
	var findings []wikisync.SecretFinding

	for _, f := range files {
		clean := normalizeSyncPath(f.Path)
		if clean == "" {
			continue
		}
		if IsForbiddenSecretPath(clean) {
			excluded = append(excluded, clean)
			continue
		}
		if !f.Deleted && len(f.Content) > 0 && utf8.Valid(f.Content) {
			hits := wikisync.ScanSecretsForGarden(clean, string(f.Content))
			if len(hits) > 0 {
				findings = append(findings, hits...)
			}
		}
		kept = append(kept, SyncFile{
			Path:      clean,
			Content:   slices.Clone(f.Content),
			UpdatedAt: f.UpdatedAt,
			Deleted:   f.Deleted,
		})
	}
	if len(findings) > 0 {
		return nil, excluded, &SecretScanError{
			Cause:    ErrSecretScanBlocked,
			Findings: findings,
		}
	}
	slices.SortFunc(kept, func(a, b SyncFile) int {
		return strings.Compare(a.Path, b.Path)
	})
	return kept, excluded, nil
}

func normalizeSyncPath(raw string) string {
	trimmed := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
	trimmed = strings.TrimLeft(trimmed, "/")
	if trimmed == "" {
		return ""
	}
	cleaned := path.Clean(trimmed)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return ""
	}
	return cleaned
}
