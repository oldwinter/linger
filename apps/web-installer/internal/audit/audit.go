package audit

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/web-installer/internal/manifest"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/mirror"
)

// AuditSchema identifies the durable installation audit file format written for
// user inspection and LingerX's Network Activity panel.
const AuditSchema = "linger.web-installer-audit/v1"

// PlannedComponent describes one artifact in the pre-download transparency plan.
type PlannedComponent struct {
	ID            string               `json:"id"`
	Label         string               `json:"label"`
	Mode          manifest.InstallMode `json:"mode"`
	Required      bool                 `json:"required"`
	Version       string               `json:"version"`
	Domain        string               `json:"domain"`
	URL           string               `json:"url"`
	MirrorDomains []string             `json:"mirrorDomains,omitempty"`
	MirrorURLs    []string             `json:"mirrorUrls,omitempty"`
	SizeBytes     int64                `json:"sizeBytes"`
	SHA256        string               `json:"sha256"`
	Format        string               `json:"format"`
	ExtractTo     string               `json:"extractTo"`
}

// NetworkPlan is displayed BEFORE downloading any installation payload so users
// can inspect every domain, full URL, size, Ed25519 verification state, and
// SHA-256 digest ahead of time.
type NetworkPlan struct {
	ManifestURL          string               `json:"manifestUrl"`
	ManifestDomain       string               `json:"manifestDomain"`
	ManifestSchema       int                  `json:"manifestSchema"`
	ReleaseVersion       string               `json:"releaseVersion"`
	Channel              string               `json:"channel"`
	Ed25519Verified      bool                 `json:"ed25519Verified"`
	PublicKeyFingerprint string               `json:"publicKeyFingerprint"`
	UsesBuiltInKey       bool                 `json:"usesBuiltInKey"`
	InstallMode          manifest.InstallMode `json:"installMode"`
	MirrorMode           mirror.Mode          `json:"mirrorMode"`
	Target               string               `json:"target"`
	InstallDir           string               `json:"installDir"`
	Components           []PlannedComponent   `json:"components"`
	TotalBytes           int64                `json:"totalBytes"`
}

// ManifestAudit records verification details of the signed release manifest.
type ManifestAudit struct {
	URL                  string `json:"url"`
	SignatureURL         string `json:"signatureUrl"`
	Domain               string `json:"domain"`
	Schema               int    `json:"schema"`
	Version              string `json:"version"`
	Channel              string `json:"channel"`
	SHA256               string `json:"sha256"`
	Ed25519Verified      bool   `json:"ed25519Verified"`
	PublicKeyFingerprint string `json:"publicKeyFingerprint"`
	UsesBuiltInKey       bool   `json:"usesBuiltInKey"`
}

// MirrorAttempt records an individual download attempt or failover event.
type MirrorAttempt struct {
	URL           string `json:"url"`
	Domain        string `json:"domain"`
	Status        string `json:"status"`
	BytesReceived int64  `json:"bytesReceived"`
	ResumedFrom   int64  `json:"resumedFrom"`
	Error         string `json:"error,omitempty"`
	DurationMs    int64  `json:"durationMs"`
}

// ComponentAudit records verified download and extraction evidence for one component.
type ComponentAudit struct {
	ID             string               `json:"id"`
	Label          string               `json:"label"`
	Mode           manifest.InstallMode `json:"mode"`
	Required       bool                 `json:"required"`
	Version        string               `json:"version"`
	URL            string               `json:"url"`
	Domain         string               `json:"domain"`
	SizeBytes      int64                `json:"sizeBytes"`
	ExpectedSHA256 string               `json:"expectedSha256"`
	ActualSHA256   string               `json:"actualSha256"`
	SHA256Verified bool                 `json:"sha256Verified"`
	ResumedBytes   int64                `json:"resumedBytes"`
	DurationMs     int64                `json:"durationMs"`
	ExtractTo      string               `json:"extractTo"`
	Status         string               `json:"status"`
	Attempts       []MirrorAttempt      `json:"attempts,omitempty"`
}

// NetworkActivityEvent mirrors LingerX Desktop's Network Activity event format
// (`apps/desktop/src/main/network-activity.ts`) so the app can ingest and display
// installation network provenance directly.
type NetworkActivityEvent struct {
	ID        string `json:"id"`
	At        int64  `json:"at"`
	Target    string `json:"target"`
	URL       string `json:"url"`
	Boundary  string `json:"boundary"`
	Source    string `json:"source"`
	Kind      string `json:"kind"`
	State     string `json:"state"`
	Sent      int64  `json:"sent"`
	Received  int64  `json:"received"`
	Estimated bool   `json:"estimated"`
	Verified  bool   `json:"verified"`
}

// Record is the durable transparent installation audit file written to disk.
type Record struct {
	Schema           string                 `json:"schema"`
	InstallerVersion string                 `json:"installerVersion"`
	StartedAt        string                 `json:"startedAt"`
	CompletedAt      string                 `json:"completedAt"`
	Platform         string                 `json:"platform"`
	InstallMode      manifest.InstallMode   `json:"installMode"`
	MirrorMode       mirror.Mode            `json:"mirrorMode"`
	InstallDir       string                 `json:"installDir"`
	Status           string                 `json:"status"`
	Error            string                 `json:"error,omitempty"`
	Manifest         ManifestAudit          `json:"manifest"`
	Components       []ComponentAudit       `json:"components"`
	NetworkEvents    []NetworkActivityEvent `json:"networkEvents"`
}

// Recorder collects thread-safe network transparency events during installation.
type Recorder struct {
	mu     sync.Mutex
	record Record
}

// NewRecorder initializes a new audit recorder.
func NewRecorder(installerVersion, platform string, mode manifest.InstallMode, mirrorMode mirror.Mode, installDir string) *Recorder {
	return &Recorder{
		record: Record{
			Schema:           AuditSchema,
			InstallerVersion: installerVersion,
			StartedAt:        time.Now().UTC().Format(time.RFC3339Nano),
			Platform:         platform,
			InstallMode:      mode,
			MirrorMode:       mirrorMode,
			InstallDir:       installDir,
			Status:           "in_progress",
		},
	}
}

// RecordManifest stores verified manifest metadata.
func (r *Recorder) RecordManifest(m ManifestAudit) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.record.Manifest = m
}

// RecordNetworkEvent appends a network observation event.
func (r *Recorder) RecordNetworkEvent(rawURL, kind, state string, sent, received int64, verified bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.record.NetworkEvents = append(r.record.NetworkEvents, NetworkActivityEvent{
		ID:        newEventID(),
		At:        time.Now().UnixMilli(),
		Target:    HostOf(rawURL),
		URL:       rawURL,
		Boundary:  mirror.ClassifyBoundary(rawURL),
		Source:    "web-installer",
		Kind:      kind,
		State:     state,
		Sent:      sent,
		Received:  received,
		Estimated: false,
		Verified:  verified,
	})
}

// RecordComponent stores a component's download/verification outcome.
func (r *Recorder) RecordComponent(c ComponentAudit) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.record.Components = append(r.record.Components, c)
}

// Finalize marks the installation outcome and returns a snapshot of the record.
func (r *Recorder) Finalize(status string, installErr error) Record {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.record.CompletedAt = time.Now().UTC().Format(time.RFC3339Nano)
	r.record.Status = status
	if installErr != nil {
		r.record.Error = installErr.Error()
	}
	return r.snapshotLocked()
}

// Snapshot returns a deep copy of the current audit record.
func (r *Recorder) Snapshot() Record {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.snapshotLocked()
}

func (r *Recorder) snapshotLocked() Record {
	cp := r.record
	if len(r.record.Components) > 0 {
		cp.Components = make([]ComponentAudit, len(r.record.Components))
		for i, c := range r.record.Components {
			cCopy := c
			if len(c.Attempts) > 0 {
				cCopy.Attempts = append([]MirrorAttempt(nil), c.Attempts...)
			}
			cp.Components[i] = cCopy
		}
	}
	if len(r.record.NetworkEvents) > 0 {
		cp.NetworkEvents = append([]NetworkActivityEvent(nil), r.record.NetworkEvents...)
	}
	return cp
}

// WriteFile atomically persists the audit record to path with 0600 permissions.
func WriteFile(path string, rec Record) error {
	if strings.TrimSpace(path) == "" {
		return nil
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create audit directory: %w", err)
	}
	data, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal audit record: %w", err)
	}
	data = append(data, '\n')
	tmp := path + ".tmp." + newEventID()
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return fmt.Errorf("write temporary audit file: %w", err)
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("commit audit file: %w", err)
	}
	return nil
}

// BuildPlan constructs a pre-download transparent network plan from a verified
// manifest and mirror-ordered component URLs.
func BuildPlan(
	manifestURL string,
	verified *manifest.Verified,
	mode manifest.InstallMode,
	mirrorMode mirror.Mode,
	target, installDir string,
	components []manifest.ResolvedComponent,
	orderedURLs map[string][]string,
) NetworkPlan {
	plan := NetworkPlan{
		ManifestURL:          manifestURL,
		ManifestDomain:       HostOf(manifestURL),
		ManifestSchema:       verified.Schema,
		ReleaseVersion:       verified.Version,
		Channel:              verified.Channel,
		Ed25519Verified:      true,
		PublicKeyFingerprint: verified.PublicKeyFingerprint,
		UsesBuiltInKey:       verified.UsesBuiltInKey,
		InstallMode:          mode,
		MirrorMode:           mirrorMode,
		Target:               target,
		InstallDir:           installDir,
		Components:           make([]PlannedComponent, 0, len(components)),
	}
	for _, c := range components {
		candidates := orderedURLs[c.ID]
		primary := c.URL
		var backups []string
		if len(candidates) > 0 {
			primary = candidates[0]
			if len(candidates) > 1 {
				backups = candidates[1:]
			}
		} else if len(c.Mirrors) > 0 {
			backups = c.Mirrors
		}
		backupDomains := make([]string, 0, len(backups))
		seenDom := map[string]struct{}{}
		for _, bu := range backups {
			dom := HostOf(bu)
			if dom == "" {
				continue
			}
			if _, ok := seenDom[dom]; !ok {
				seenDom[dom] = struct{}{}
				backupDomains = append(backupDomains, dom)
			}
		}
		plan.Components = append(plan.Components, PlannedComponent{
			ID:            c.ID,
			Label:         c.Label,
			Mode:          c.Mode,
			Required:      c.Required,
			Version:       c.Version,
			Domain:        HostOf(primary),
			URL:           primary,
			MirrorDomains: backupDomains,
			MirrorURLs:    backups,
			SizeBytes:     c.SizeBytes,
			SHA256:        c.SHA256,
			Format:        c.Format,
			ExtractTo:     c.ExtractTo,
		})
		plan.TotalBytes += c.SizeBytes
	}
	return plan
}

// FormatPlan renders a clear human-readable transparent network manifest summary.
func FormatPlan(plan NetworkPlan) string {
	var b strings.Builder
	keyOrigin := "built-in LingerX release key"
	if !plan.UsesBuiltInKey {
		keyOrigin = "custom public key"
	}
	sigStatus := "FAILED"
	if plan.Ed25519Verified {
		sigStatus = "Ed25519 OK"
	}
	fmt.Fprintf(&b, "=== LingerX Transparent Network Plan ===\n")
	fmt.Fprintf(&b, "Release:     v%s (schema %d, channel %s)\n", plan.ReleaseVersion, plan.ManifestSchema, plan.Channel)
	fmt.Fprintf(&b, "Manifest:    %s (domain: %s)\n", plan.ManifestURL, plan.ManifestDomain)
	fmt.Fprintf(&b, "Signature:   %s (%s, fp: %s)\n", sigStatus, keyOrigin, ShortDigest(plan.PublicKeyFingerprint))
	fmt.Fprintf(&b, "Profile:     %s mode | target: %s | mirror: %s\n", plan.InstallMode, plan.Target, plan.MirrorMode)
	fmt.Fprintf(&b, "Install Dir: %s\n\n", plan.InstallDir)
	fmt.Fprintf(&b, "Planned Downloads (%d item(s), total %s / %d bytes):\n", len(plan.Components), FormatBytes(plan.TotalBytes), plan.TotalBytes)
	for i, c := range plan.Components {
		badge := "optional"
		if c.Required {
			badge = "required"
		}
		fmt.Fprintf(&b, "  [%d] %s (%s, %s mode, %s)\n", i+1, c.ID, c.Label, c.Mode, badge)
		fmt.Fprintf(&b, "      Domain:   %s\n", c.Domain)
		fmt.Fprintf(&b, "      URL:      %s\n", c.URL)
		if len(c.MirrorURLs) > 0 {
			fmt.Fprintf(&b, "      Mirrors:  %s\n", strings.Join(c.MirrorURLs, ", "))
		}
		fmt.Fprintf(&b, "      Version:  v%s | Size: %s (%d bytes) | Target: %s\n", c.Version, FormatBytes(c.SizeBytes), c.SizeBytes, c.ExtractTo)
		fmt.Fprintf(&b, "      SHA-256:  %s\n", c.SHA256)
	}
	fmt.Fprintf(&b, "\nPrivacy Guarantee: Only the URLs listed above will be contacted.\n")
	fmt.Fprintf(&b, "Every file is verified by Ed25519 manifest signature and SHA-256 checksum before installation.\n")
	return b.String()
}

// HostOf extracts the host (hostname or host:port) from a URL string.
func HostOf(rawURL string) string {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Host == "" {
		return ""
	}
	return u.Host
}

// ShortDigest returns the first 16 hex chars of a digest for concise display.
func ShortDigest(hexDigest string) string {
	if len(hexDigest) <= 16 {
		return hexDigest
	}
	return hexDigest[:16] + "..."
}

// FormatBytes formats a byte count in human-readable IEC units.
func FormatBytes(n int64) string {
	switch {
	case n < 1024:
		return fmt.Sprintf("%d B", n)
	case n < 1024*1024:
		return fmt.Sprintf("%.1f KiB", float64(n)/1024.0)
	case n < 1024*1024*1024:
		return fmt.Sprintf("%.2f MiB", float64(n)/(1024.0*1024.0))
	default:
		return fmt.Sprintf("%.2f GiB", float64(n)/(1024.0*1024.0*1024.0))
	}
}

func newEventID() string {
	var buf [8]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(buf[:])
}
