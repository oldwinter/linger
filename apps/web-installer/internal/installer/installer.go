package installer

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/web-installer/internal/archive"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/audit"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/downloader"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/manifest"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/mirror"
)

const (
	// ReceiptFilename records the installed version and components inside installDir.
	ReceiptFilename = ".lingerx-install.json"
	// ReceiptSchema identifies the installation receipt format.
	ReceiptSchema = "linger.web-installer-receipt/v1"
)

// ErrCancelled indicates the user declined installation after reviewing the transparent plan.
var ErrCancelled = errors.New("installation cancelled by user")

// ErrDowngradeRejected indicates the manifest version is older than the existing install.
var ErrDowngradeRejected = errors.New("refusing version downgrade")

// Receipt is written atomically inside the staged installation directory.
type Receipt struct {
	Schema           string               `json:"schema"`
	InstallerVersion string               `json:"installerVersion"`
	Version          string               `json:"version"`
	Channel          string               `json:"channel"`
	Mode             manifest.InstallMode `json:"mode"`
	Target           string               `json:"target"`
	InstalledAt      string               `json:"installedAt"`
	Components       []string             `json:"components"`
	AuditFile        string               `json:"auditFile,omitempty"`
}

// Options configures a single bootstrapper installation run.
type Options struct {
	InstallerVersion string
	FeedURL          string
	ManifestURL      string
	SignatureURL     string
	Channel          string
	Mode             manifest.InstallMode
	Components       []string
	MirrorMode       mirror.Mode
	MirrorPrefix     string
	Target           string
	InstallDir       string
	LingerHome       string
	AuditFile        string
	PublicKeyPEM     string
	DryRun           bool
	AutoApprove      bool
	Launch           bool
	SkipShortcuts    bool
	AllowLoopback    bool
	DisableProbe     bool
	Downloader       *downloader.Client

	// Callbacks for transparent UI/CLI rendering and confirmation.
	OnStatus   func(message string)
	OnPlan     func(plan audit.NetworkPlan)
	Confirm    func(plan audit.NetworkPlan) (bool, error)
	OnProgress func(progress downloader.Progress)
	OnFailover func(event downloader.FailoverEvent)
	OnVerified func(comp audit.ComponentAudit)
	// BeforeSwapHook runs after staging and before atomic swap (useful for tests/verification).
	BeforeSwapHook func(stageDir string) error
}

// Result summarizes a completed or dry-run installation.
type Result struct {
	DryRun         bool               `json:"dryRun"`
	Version        string             `json:"version"`
	InstallDir     string             `json:"installDir"`
	AuditFile      string             `json:"auditFile,omitempty"`
	Plan           audit.NetworkPlan  `json:"plan"`
	AuditRecord    audit.Record       `json:"auditRecord"`
	PlatformNotes  []string           `json:"platformNotes,omitempty"`
	Launched       bool               `json:"launched"`
	PreviousBackup string             `json:"-"`
	Receipt        *Receipt           `json:"receipt,omitempty"`
	Verified       *manifest.Verified `json:"-"`
}

// DefaultLingerHome returns ~/.lingerx without reading unregistered custom env vars.
func DefaultLingerHome() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ".lingerx"
	}
	return filepath.Join(home, ".lingerx")
}

// DefaultAuditFile returns ~/.lingerx/installer/install-audit.json.
func DefaultAuditFile(lingerHome string) string {
	if strings.TrimSpace(lingerHome) == "" {
		lingerHome = DefaultLingerHome()
	}
	return filepath.Join(lingerHome, "installer", "install-audit.json")
}

// ReadInstalledReceipt reads the existing receipt inside installDir if present.
func ReadInstalledReceipt(installDir string) (*Receipt, error) {
	if strings.TrimSpace(installDir) == "" {
		return nil, nil
	}
	candidates := []string{
		filepath.Join(installDir, ReceiptFilename),
		filepath.Join(installDir, "Contents", "Resources", ReceiptFilename),
	}
	for _, p := range candidates {
		data, err := os.ReadFile(p)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return nil, err
		}
		var rec Receipt
		if err := json.Unmarshal(data, &rec); err != nil {
			return nil, fmt.Errorf("parse existing install receipt %s: %w", p, err)
		}
		return &rec, nil
	}
	return nil, nil
}

// Run executes the complete transparent bootstrapper lifecycle.
func Run(ctx context.Context, opts Options) (*Result, error) {
	if opts.InstallerVersion == "" {
		opts.InstallerVersion = "dev"
	}
	if opts.Mode == "" {
		opts.Mode = manifest.ModeSimple
	}
	if opts.MirrorMode == "" {
		opts.MirrorMode = mirror.ModeAuto
	}
	if opts.Target == "" {
		opts.Target = manifest.HostTarget()
	}
	if opts.LingerHome == "" {
		opts.LingerHome = DefaultLingerHome()
	}
	if opts.InstallDir == "" {
		opts.InstallDir = DefaultInstallDir()
	}
	if opts.AuditFile == "" {
		opts.AuditFile = DefaultAuditFile(opts.LingerHome)
	}
	if opts.FeedURL == "" {
		opts.FeedURL = manifest.DefaultFeedURL
	}
	if opts.Channel == "" {
		opts.Channel = "stable"
	}

	recorder := audit.NewRecorder(opts.InstallerVersion, opts.Target, opts.Mode, opts.MirrorMode, opts.InstallDir)
	dl := opts.Downloader
	if dl == nil {
		dl = downloader.NewClient(opts.AllowLoopback, recorder)
	} else if dl.Audit == nil {
		dl.Audit = recorder
	}
	dl.OnProgress = opts.OnProgress
	dl.OnFailover = opts.OnFailover

	emitStatus := func(msg string) {
		if opts.OnStatus != nil {
			opts.OnStatus(msg)
		}
	}

	// 1. Resolve feed URLs and fetch signed manifest + signature.
	var feedURLs manifest.FeedURLs
	var err error
	if strings.TrimSpace(opts.ManifestURL) != "" {
		feedURLs, err = manifest.ResolveDirectManifestURLs(opts.ManifestURL, opts.SignatureURL, "")
	} else {
		feedURLs, err = manifest.ResolveFeedURLs(opts.FeedURL, opts.Channel)
	}
	if err != nil {
		return nil, err
	}

	// Apply optional mirror prefix to GitHub release manifest/signature fetches too.
	manifestFetchURL := mirror.ApplyMirrorPrefix(feedURLs.ManifestURL, opts.MirrorPrefix, opts.AllowLoopback)
	sigFetchURL := mirror.ApplyMirrorPrefix(feedURLs.SignatureURL, opts.MirrorPrefix, opts.AllowLoopback)

	emitStatus(fmt.Sprintf("Fetching signed manifest from %s ...", audit.HostOf(manifestFetchURL)))
	rawManifest, err := dl.FetchBytes(ctx, manifestFetchURL, "manifest", manifest.MaxManifestBytes)
	if err != nil {
		return nil, fmt.Errorf("fetch release manifest: %w", err)
	}
	rawSig, err := dl.FetchBytes(ctx, sigFetchURL, "signature", manifest.MaxSignatureBytes)
	if err != nil {
		return nil, fmt.Errorf("fetch manifest signature: %w", err)
	}

	// 2. Cryptographically verify Ed25519 signature over raw manifest bytes.
	verified, err := manifest.VerifyAndParse(rawManifest, string(rawSig), manifest.VerifyOptions{
		PublicKeyPEM:  opts.PublicKeyPEM,
		AllowLoopback: opts.AllowLoopback,
	})
	if err != nil {
		rec := recorder.Finalize("signature_failed", err)
		_ = audit.WriteFile(opts.AuditFile, rec)
		return nil, fmt.Errorf("verify release manifest: %w", err)
	}
	recorder.RecordManifest(audit.ManifestAudit{
		URL:                  manifestFetchURL,
		SignatureURL:         sigFetchURL,
		Domain:               audit.HostOf(manifestFetchURL),
		Schema:               verified.Schema,
		Version:              verified.Version,
		Channel:              verified.Channel,
		SHA256:               verified.ManifestSHA256,
		Ed25519Verified:      true,
		PublicKeyFingerprint: verified.PublicKeyFingerprint,
		UsesBuiltInKey:       verified.UsesBuiltInKey,
	})
	emitStatus(fmt.Sprintf("Ed25519 OK: verified LingerX v%s manifest (schema %d, key fp %s)",
		verified.Version, verified.Schema, audit.ShortDigest(verified.PublicKeyFingerprint)))

	// 3. Enforce anti-downgrade against any existing installation.
	if existing, readErr := ReadInstalledReceipt(opts.InstallDir); readErr == nil && existing != nil && manifest.IsValidVersion(existing.Version) {
		if manifest.CompareVersions(verified.Version, existing.Version) < 0 {
			downgradeErr := fmt.Errorf("%w: installed version v%s is newer than candidate v%s",
				ErrDowngradeRejected, existing.Version, verified.Version)
			rec := recorder.Finalize("downgrade_rejected", downgradeErr)
			_ = audit.WriteFile(opts.AuditFile, rec)
			return nil, downgradeErr
		}
	}

	// 4. Resolve components for target and Simple/Expert profile.
	available, err := verified.AvailableComponents(opts.Target, feedURLs.FeedBase, opts.AllowLoopback)
	if err != nil {
		return nil, err
	}
	selected, err := manifest.SelectComponents(available, opts.Mode, opts.Components)
	if err != nil {
		return nil, err
	}

	// 5. Rank declared mirrors per component based on region/auto latency probe.
	selector := &mirror.Selector{
		Mode:          opts.MirrorMode,
		MirrorPrefix:  opts.MirrorPrefix,
		LingerHome:    opts.LingerHome,
		AllowLoopback: opts.AllowLoopback,
		DisableProbe:  opts.DisableProbe,
	}
	orderedURLs := make(map[string][]string, len(selected))
	for _, comp := range selected {
		orderedURLs[comp.ID] = selector.OrderCandidates(ctx, comp.URL, comp.Mirrors)
	}

	// 6. Build and present the transparent network plan BEFORE downloading payloads.
	plan := audit.BuildPlan(manifestFetchURL, verified, opts.Mode, opts.MirrorMode, opts.Target, opts.InstallDir, selected, orderedURLs)
	if opts.OnPlan != nil {
		opts.OnPlan(plan)
	}
	if opts.DryRun {
		rec := recorder.Finalize("dry_run", nil)
		return &Result{
			DryRun:      true,
			Version:     verified.Version,
			InstallDir:  opts.InstallDir,
			AuditFile:   opts.AuditFile,
			Plan:        plan,
			AuditRecord: rec,
			Verified:    verified,
		}, nil
	}

	if !opts.AutoApprove && opts.Confirm != nil {
		ok, confirmErr := opts.Confirm(plan)
		if confirmErr != nil {
			return nil, confirmErr
		}
		if !ok {
			rec := recorder.Finalize("cancelled", ErrCancelled)
			_ = audit.WriteFile(opts.AuditFile, rec)
			return nil, ErrCancelled
		}
	}

	// 7. Create sibling staging & download workspace on the same filesystem as installDir.
	absInstallDir, err := filepath.Abs(opts.InstallDir)
	if err != nil {
		return nil, fmt.Errorf("resolve install directory: %w", err)
	}
	parentDir := filepath.Dir(absInstallDir)
	if err := os.MkdirAll(parentDir, 0o750); err != nil {
		return nil, fmt.Errorf("create install parent directory: %w", err)
	}

	nonce := randomNonce()
	workDir := filepath.Join(parentDir, ".lingerx-work-"+nonce)
	downloadsDir := filepath.Join(workDir, "downloads")
	stageDir := filepath.Join(workDir, "stage")
	if err := os.MkdirAll(downloadsDir, 0o700); err != nil {
		return nil, fmt.Errorf("create temp downloads directory: %w", err)
	}
	if err := os.MkdirAll(stageDir, 0o750); err != nil {
		_ = os.RemoveAll(workDir)
		return nil, fmt.Errorf("create temp stage directory: %w", err)
	}
	defer func() { _ = os.RemoveAll(workDir) }()

	// 8. Download, SHA-256 verify, and extract every selected component into stageDir.
	installedIDs := make([]string, 0, len(selected))
	for i, comp := range selected {
		candidates := orderedURLs[comp.ID]
		emitStatus(fmt.Sprintf("[%d/%d] Downloading %s (v%s, %s) from %s ...",
			i+1, len(selected), comp.ID, comp.Version, audit.FormatBytes(comp.SizeBytes), audit.HostOf(candidates[0])))

		destFile := filepath.Join(downloadsDir, fmt.Sprintf("%s.%s", comp.ID, comp.Format))
		dlRes, dlErr := dl.DownloadVerified(ctx, downloader.DownloadRequest{
			ComponentID:    comp.ID,
			CandidateURLs:  candidates,
			DestPath:       destFile,
			ExpectedSize:   comp.SizeBytes,
			ExpectedSHA256: comp.SHA256,
		})
		if dlErr != nil {
			recorder.RecordComponent(audit.ComponentAudit{
				ID:             comp.ID,
				Label:          comp.Label,
				Mode:           comp.Mode,
				Required:       comp.Required,
				Version:        comp.Version,
				URL:            candidates[0],
				Domain:         audit.HostOf(candidates[0]),
				SizeBytes:      comp.SizeBytes,
				ExpectedSHA256: comp.SHA256,
				SHA256Verified: false,
				ExtractTo:      comp.ExtractTo,
				Status:         "download_failed",
				Attempts:       dlRes.Attempts,
			})
			rec := recorder.Finalize("failed", dlErr)
			_ = audit.WriteFile(opts.AuditFile, rec)
			return nil, fmt.Errorf("download component %q: %w", comp.ID, dlErr)
		}

		extractDest := stageDir
		if comp.ExtractTo != "." && comp.ExtractTo != "" {
			extractDest = filepath.Join(stageDir, filepath.FromSlash(comp.ExtractTo))
		}
		extractOpts := archive.ExtractOptions{
			Format: comp.Format,
		}
		if comp.ExtractTo == "." || comp.ExtractTo == "" {
			if strings.HasSuffix(strings.ToLower(absInstallDir), ".app") {
				extractOpts.StripPrefix = filepath.Base(absInstallDir)
				extractOpts.UnwrapSingleRoot = true
			} else {
				extractOpts.UnwrapSingleRoot = true
			}
		}

		if _, exErr := archive.Extract(dlRes.FilePath, extractDest, extractOpts); exErr != nil {
			recorder.RecordComponent(audit.ComponentAudit{
				ID:             comp.ID,
				Label:          comp.Label,
				Mode:           comp.Mode,
				Required:       comp.Required,
				Version:        comp.Version,
				URL:            dlRes.FinalURL,
				Domain:         audit.HostOf(dlRes.FinalURL),
				SizeBytes:      comp.SizeBytes,
				ExpectedSHA256: comp.SHA256,
				ActualSHA256:   dlRes.ActualSHA256,
				SHA256Verified: true,
				ResumedBytes:   dlRes.ResumedBytes,
				DurationMs:     dlRes.DurationMs,
				ExtractTo:      comp.ExtractTo,
				Status:         "extract_failed",
				Attempts:       dlRes.Attempts,
			})
			rec := recorder.Finalize("failed", exErr)
			_ = audit.WriteFile(opts.AuditFile, rec)
			return nil, fmt.Errorf("extract component %q: %w", comp.ID, exErr)
		}

		compAudit := audit.ComponentAudit{
			ID:             comp.ID,
			Label:          comp.Label,
			Mode:           comp.Mode,
			Required:       comp.Required,
			Version:        comp.Version,
			URL:            dlRes.FinalURL,
			Domain:         audit.HostOf(dlRes.FinalURL),
			SizeBytes:      comp.SizeBytes,
			ExpectedSHA256: comp.SHA256,
			ActualSHA256:   dlRes.ActualSHA256,
			SHA256Verified: true,
			ResumedBytes:   dlRes.ResumedBytes,
			DurationMs:     dlRes.DurationMs,
			ExtractTo:      comp.ExtractTo,
			Status:         "installed",
			Attempts:       dlRes.Attempts,
		}
		recorder.RecordComponent(compAudit)
		installedIDs = append(installedIDs, comp.ID)
		if opts.OnVerified != nil {
			opts.OnVerified(compAudit)
		}
	}

	// 9. Write installation receipt inside staged directory before atomic swap.
	receipt := &Receipt{
		Schema:           ReceiptSchema,
		InstallerVersion: opts.InstallerVersion,
		Version:          verified.Version,
		Channel:          verified.Channel,
		Mode:             opts.Mode,
		Target:           opts.Target,
		InstalledAt:      time.Now().UTC().Format(time.RFC3339Nano),
		Components:       installedIDs,
		AuditFile:        opts.AuditFile,
	}
	if err := writeReceipt(stageDir, absInstallDir, receipt); err != nil {
		rec := recorder.Finalize("failed", err)
		_ = audit.WriteFile(opts.AuditFile, rec)
		return nil, fmt.Errorf("write install receipt: %w", err)
	}

	if opts.BeforeSwapHook != nil {
		if err := opts.BeforeSwapHook(stageDir); err != nil {
			rec := recorder.Finalize("failed", err)
			_ = audit.WriteFile(opts.AuditFile, rec)
			return nil, err
		}
	}

	// 10. Atomically swap stageDir -> absInstallDir with automatic rollback on failure.
	emitStatus(fmt.Sprintf("Atomically installing LingerX v%s to %s ...", verified.Version, absInstallDir))
	if err := atomicSwapDir(stageDir, absInstallDir, nonce); err != nil {
		rec := recorder.Finalize("rollback_completed", err)
		_ = audit.WriteFile(opts.AuditFile, rec)
		return nil, fmt.Errorf("atomic install swap failed (previous installation preserved): %w", err)
	}

	// 11. Platform shortcuts / desktop entries / per-user uninstall metadata.
	var platformNotes []string
	if !opts.SkipShortcuts {
		notes, platErr := ApplyPlatformIntegration(absInstallDir, verified.Version)
		if platErr != nil {
			platformNotes = append(platformNotes, "platform integration warning: "+platErr.Error())
		} else {
			platformNotes = append(platformNotes, notes...)
		}
	}

	// 12. Persist transparent network audit log.
	finalRecord := recorder.Finalize("installed", nil)
	if err := audit.WriteFile(opts.AuditFile, finalRecord); err != nil {
		return nil, fmt.Errorf("write installation audit log: %w", err)
	}

	launched := false
	if opts.Launch {
		if launchErr := LaunchInstalled(absInstallDir); launchErr != nil {
			platformNotes = append(platformNotes, "launch warning: "+launchErr.Error())
		} else {
			launched = true
		}
	}

	return &Result{
		DryRun:        false,
		Version:       verified.Version,
		InstallDir:    absInstallDir,
		AuditFile:     opts.AuditFile,
		Plan:          plan,
		AuditRecord:   finalRecord,
		PlatformNotes: platformNotes,
		Launched:      launched,
		Receipt:       receipt,
		Verified:      verified,
	}, nil
}

func writeReceipt(stageDir, absInstallDir string, receipt *Receipt) error {
	data, err := json.MarshalIndent(receipt, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	receiptPath := filepath.Join(stageDir, ReceiptFilename)
	if strings.HasSuffix(strings.ToLower(absInstallDir), ".app") {
		resDir := filepath.Join(stageDir, "Contents", "Resources")
		if info, err := os.Stat(resDir); err == nil && info.IsDir() {
			receiptPath = filepath.Join(resDir, ReceiptFilename)
		}
	}
	return os.WriteFile(receiptPath, data, 0o600)
}

// atomicSwapDir replaces targetDir with stageDir on the same filesystem.
// If targetDir exists, it is moved aside to a sibling backup path first and
// automatically restored if promoting stageDir fails.
func atomicSwapDir(stageDir, targetDir, nonce string) error {
	backupDir := filepath.Join(filepath.Dir(targetDir), ".lingerx-backup-"+nonce)
	hadExisting := false
	if _, err := os.Lstat(targetDir); err == nil {
		if err := renameRetrying(targetDir, backupDir); err != nil {
			return fmt.Errorf("move existing installation aside: %w", err)
		}
		hadExisting = true
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}

	if err := renameRetrying(stageDir, targetDir); err != nil {
		if hadExisting {
			if restoreErr := renameRetrying(backupDir, targetDir); restoreErr != nil {
				return fmt.Errorf("promote staged dir (%w); rollback failed (%w)", err, restoreErr)
			}
		}
		return fmt.Errorf("promote staged dir: %w", err)
	}
	if hadExisting {
		_ = os.RemoveAll(backupDir)
	}
	return nil
}

func renameRetrying(src, dst string) error {
	attempts := 1
	if runtime.GOOS == "windows" {
		attempts = 10
	}
	var lastErr error
	for i := 0; i < attempts; i++ {
		err := os.Rename(src, dst)
		if err == nil {
			return nil
		}
		lastErr = err
		if i+1 < attempts {
			time.Sleep(time.Duration(i+1) * 100 * time.Millisecond)
		}
	}
	return lastErr
}

func randomNonce() string {
	var buf [6]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(buf[:])
}
