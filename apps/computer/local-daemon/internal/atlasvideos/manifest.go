// Package atlasvideos serves on-demand, persistently cached Evolution Atlas
// release showcase videos over a loopback-only HTTP gateway with HTTP Range
// streaming, SHA-256 verification, singleflight download deduplication,
// Air-Gapped Mode enforcement, and transparent Network Activity accounting.
package atlasvideos

import (
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

//go:embed manifest.json
var embeddedManifestJSON []byte

var (
	versionPattern = regexp.MustCompile(`^v\d+\.\d+\.\d+$`)
	safeKeySegment = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
)

// Status values for an Evolution Atlas release video entry.
const (
	StatusReady    = "ready"
	StatusUpcoming = "upcoming"
)

// AssetKind identifies the allowlisted media asset type for a version.
type AssetKind string

// Allowlisted media asset kinds served by the Evolution Atlas gateway.
const (
	AssetVideo  AssetKind = "video"
	AssetPoster AssetKind = "poster"
)

// Manifest holds the static allowlisted Evolution Atlas release media catalog.
type Manifest struct {
	SchemaVersion  int            `json:"schemaVersion"`
	DefaultBaseURL string         `json:"defaultBaseUrl"`
	Releases       []ReleaseAsset `json:"releases"`
}

// ReleaseAsset describes one allowlisted Evolution Atlas release video & poster.
type ReleaseAsset struct {
	Version         string  `json:"version"`
	BaselineVersion string  `json:"baselineVersion"`
	AccentHex       string  `json:"accentHex"`
	SurfaceHex      string  `json:"surfaceHex"`
	DurationSec     float64 `json:"durationSec"`
	VideoKey        string  `json:"videoKey"`
	PosterKey       string  `json:"posterKey"`
	SHA256          string  `json:"sha256,omitempty"`
	SizeBytes       int64   `json:"sizeBytes,omitempty"`
	PosterSHA256    string  `json:"posterSha256,omitempty"`
	PosterSizeBytes int64   `json:"posterSizeBytes,omitempty"`
	Status          string  `json:"status"`
}

// DefaultManifest parses and validates the embedded static release catalog.
func DefaultManifest() (*Manifest, error) {
	return ParseManifest(embeddedManifestJSON)
}

// ParseManifest decodes and strictly validates an Atlas video manifest so
// every version, object key, and optional SHA-256 checksum is safe by construction.
func ParseManifest(raw []byte) (*Manifest, error) {
	var m Manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("parse atlas videos manifest: %w", err)
	}
	if err := m.Validate(); err != nil {
		return nil, err
	}
	return &m, nil
}

// Validate checks every release entry for safe versions, safe relative keys,
// unique versions, valid statuses, and well-formed optional SHA-256 hex digests.
func (m *Manifest) Validate() error {
	if m == nil {
		return errors.New("atlas videos manifest is nil")
	}
	if m.SchemaVersion <= 0 {
		return errors.New("atlas videos manifest schemaVersion must be positive")
	}
	seen := make(map[string]struct{}, len(m.Releases))
	for i := range m.Releases {
		r := &m.Releases[i]
		r.Version = strings.TrimSpace(r.Version)
		if !versionPattern.MatchString(r.Version) {
			return fmt.Errorf("invalid release version %q", r.Version)
		}
		if _, dup := seen[r.Version]; dup {
			return fmt.Errorf("duplicate release version %q", r.Version)
		}
		seen[r.Version] = struct{}{}

		if r.Status != StatusReady && r.Status != StatusUpcoming {
			return fmt.Errorf("invalid status %q for %s", r.Status, r.Version)
		}
		if err := ValidateRelativeObjectKey(r.VideoKey, ".mp4"); err != nil {
			return fmt.Errorf("invalid videoKey for %s: %w", r.Version, err)
		}
		if err := ValidateRelativeObjectKey(r.PosterKey, ".webp"); err != nil {
			return fmt.Errorf("invalid posterKey for %s: %w", r.Version, err)
		}
		if err := validateOptionalSHA256(r.SHA256); err != nil {
			return fmt.Errorf("invalid sha256 for %s: %w", r.Version, err)
		}
		if err := validateOptionalSHA256(r.PosterSHA256); err != nil {
			return fmt.Errorf("invalid posterSha256 for %s: %w", r.Version, err)
		}
		r.SHA256 = strings.ToLower(strings.TrimSpace(r.SHA256))
		r.PosterSHA256 = strings.ToLower(strings.TrimSpace(r.PosterSHA256))
	}
	return validateManifestHardening(m)
}

// Lookup returns the manifest entry matching version, if allowlisted.
func (m *Manifest) Lookup(version string) (ReleaseAsset, bool) {
	if m == nil {
		return ReleaseAsset{}, false
	}
	trimmed := strings.TrimSpace(version)
	if !versionPattern.MatchString(trimmed) {
		return ReleaseAsset{}, false
	}
	for _, r := range m.Releases {
		if r.Version == trimmed {
			return r, true
		}
	}
	return ReleaseAsset{}, false
}

// ValidateRelativeObjectKey enforces a strict forward-slash relative R2 object
// key with no traversal, backslashes, scheme prefixes, or control characters.
func ValidateRelativeObjectKey(key, requiredSuffix string) error {
	if key == "" || len(key) > 256 {
		return errors.New("key length out of bounds")
	}
	if strings.HasPrefix(key, "/") || strings.HasSuffix(key, "/") || strings.Contains(key, "\\") || strings.Contains(key, "://") {
		return fmt.Errorf("disallowed key syntax %q", key)
	}
	segments := strings.Split(key, "/")
	if len(segments) < 2 || len(segments) > 4 {
		return fmt.Errorf("key %q must contain 2-4 path segments", key)
	}
	for _, seg := range segments {
		if seg == "." || seg == ".." || !safeKeySegment.MatchString(seg) {
			return fmt.Errorf("unsafe key segment %q", seg)
		}
	}
	if requiredSuffix != "" && !strings.HasSuffix(strings.ToLower(key), requiredSuffix) {
		return fmt.Errorf("key %q must end with %s", key, requiredSuffix)
	}
	return nil
}

func validateOptionalSHA256(raw string) error {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	if len(trimmed) != 64 {
		return fmt.Errorf("expected 64 hex characters, got %d", len(trimmed))
	}
	if _, err := hex.DecodeString(trimmed); err != nil {
		return fmt.Errorf("invalid hex: %w", err)
	}
	return nil
}
