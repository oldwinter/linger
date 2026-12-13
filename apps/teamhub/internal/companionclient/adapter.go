package companionclient

import (
	"archive/zip"
	"bytes"
	"context"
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
		clean := normalizeSyncPath("agents-bundle/" + zf.Name)
		if clean == "" {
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
		files = append(files, SyncFile{
			Path:      clean,
			Content:   data,
			UpdatedAt: zf.Modified.UTC(),
		})
	}
	return files, nil
}

// Apply re-packages synced "agents-bundle/" files into a v2.0 ZIP archive and
// imports them through agentpackage.Service with safe merge semantics.
func (a *AgentPackageSyncAdapter) Apply(ctx context.Context, tenantID, accountID string, files []SyncFile) error {
	if a == nil || a.bridge == nil {
		return nil
	}
	var bundleEntries []SyncFile
	for _, f := range files {
		if f.Deleted || !strings.HasPrefix(f.Path, "agents-bundle/") {
			continue
		}
		rel := strings.TrimPrefix(f.Path, "agents-bundle/")
		if rel == "" || strings.Contains(rel, ".conflict-") {
			continue
		}
		bundleEntries = append(bundleEntries, SyncFile{Path: rel, Content: f.Content})
	}
	if len(bundleEntries) == 0 {
		return nil
	}
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	slices.SortFunc(bundleEntries, func(x, y SyncFile) int {
		return strings.Compare(x.Path, y.Path)
	})
	for _, entry := range bundleEntries {
		fw, err := zw.Create(entry.Path)
		if err != nil {
			_ = zw.Close()
			return err
		}
		if _, err := fw.Write(entry.Content); err != nil {
			_ = zw.Close()
			return err
		}
	}
	if err := zw.Close(); err != nil {
		return err
	}
	opts := agentpackage.DefaultImportOptions()
	opts.ConflictPolicy = agentpackage.ConflictPolicyOverwrite
	_, err := a.bridge.ImportForSponsor(ctx, accountID, tenantID, buf.Bytes(), opts)
	return err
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
