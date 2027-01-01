package gardenhost

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/httpx"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

const (
	// StrictGardenCSP blocks inline and external scripts to prevent XSS on shared
	// garden domains and custom domains serving static HTML bundles.
	StrictGardenCSP = "default-src 'none'; script-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; media-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'"

	verifyTokenPrefix = "linger-garden-verify="
	txtRecordPrefix   = "_linger-garden."

	// MaxGardenFiles bounds the number of static files in a single garden
	// bundle to prevent zero-byte file-count and manifest-bloat DoS.
	MaxGardenFiles = 2000

	// MaxReleasesPerGarden bounds how many historical releases are retained for
	// one garden. Publishing beyond this ceiling automatically prunes the
	// oldest non-active releases and cleans up their obsolete blobs after commit.
	MaxReleasesPerGarden = 50

	// maxAssetPathBytes caps the UTF-8 byte length of a sanitized asset path.
	maxAssetPathBytes = 1024

	// maxAssetSegmentBytes caps each path segment to stay within common
	// filesystem NAME_MAX limits (255 bytes).
	maxAssetSegmentBytes = 255

	// gardenReleaseFileMetaOverheadBytes bills per-file blob object metadata
	// and inode overhead beyond decoded file content and manifest_json bytes.
	gardenReleaseFileMetaOverheadBytes int64 = 64

	evictQueryChunkSize = 500
)

var (
	ErrInvalidSlug          = errors.New("invalid garden slug")
	ErrSlugTaken            = errors.New("garden slug is already in use")
	ErrGardenNotFound       = errors.New("garden not found")
	ErrReleaseNotFound      = errors.New("garden release version not found")
	ErrPlanUpgradeRequired  = errors.New("current plan does not permit this garden action")
	ErrInvalidAssetPath     = errors.New("invalid or unsafe asset path")
	ErrEmptyBundle          = errors.New("garden bundle contains no files")
	ErrBundleTooLarge       = errors.New("garden bundle exceeds size limit")
	ErrTooManyFiles         = errors.New("garden bundle exceeds maximum file count")
	ErrInvalidCustomDomain  = errors.New("invalid custom domain")
	ErrDomainTaken          = errors.New("custom domain is already claimed")
	ErrDomainNotConfigured  = errors.New("custom domain is not configured on this garden")
	ErrDomainVerifyFailed   = errors.New("DNS TXT verification record not found")
	ErrStorageQuotaExceeded = errors.New("storage quota exceeded")
)

// TXTResolver abstracts DNS TXT lookups for custom-domain ownership checks.
type TXTResolver interface {
	LookupTXT(ctx context.Context, name string) ([]string, error)
}

type netTXTResolver struct{}

func (netTXTResolver) LookupTXT(ctx context.Context, name string) ([]string, error) {
	return net.DefaultResolver.LookupTXT(ctx, name)
}

type udpTXTResolver struct {
	resolver *net.Resolver
}

// NewUDPResolver constructs a TXTResolver that sends real DNS TXT queries to
// the UDP DNS server at addr (for example, an internal DNS resolver or local
// test DNS responder).
func NewUDPResolver(addr string) TXTResolver {
	target := strings.TrimSpace(addr)
	if target == "" {
		return netTXTResolver{}
	}
	return udpTXTResolver{
		resolver: &net.Resolver{
			PreferGo: true,
			Dial: func(ctx context.Context, _, _ string) (net.Conn, error) {
				var dialer net.Dialer
				return dialer.DialContext(ctx, "udp", target)
			},
		},
	}
}

func (r udpTXTResolver) LookupTXT(ctx context.Context, name string) ([]string, error) {
	return r.resolver.LookupTXT(ctx, name)
}

// GardenSummary describes a hosted Public Garden site.
type GardenSummary struct {
	ID                string `json:"id"`
	Slug              string `json:"slug"`
	Status            string `json:"status"`
	ActiveVersion     string `json:"active_version"`
	PublicURL         string `json:"public_url"`
	CustomDomain      string `json:"custom_domain,omitempty"`
	DomainTXTHost     string `json:"domain_txt_host,omitempty"`
	DomainVerifyToken string `json:"domain_verify_token,omitempty"`
	DomainVerified    bool   `json:"domain_verified"`
	DomainVerifiedAt  string `json:"domain_verified_at,omitempty"`
	TotalBytes        int64  `json:"total_bytes"`
	CreatedAt         string `json:"created_at"`
	UpdatedAt         string `json:"updated_at"`
}

// PublishFile is one file in a JSON static asset bundle upload.
type PublishFile struct {
	Path          string `json:"path"`
	ContentType   string `json:"content_type,omitempty"`
	ContentBase64 string `json:"content_base64"`
}

// PublishRequest uploads a pre-sanitized static bundle for a garden slug.
type PublishRequest struct {
	Version string        `json:"version"`
	Files   []PublishFile `json:"files"`
}

// PublishResult describes a newly published garden release.
type PublishResult struct {
	Garden     GardenSummary `json:"garden"`
	Version    string        `json:"version"`
	FileCount  int           `json:"file_count"`
	TotalBytes int64         `json:"total_bytes"`
}

// DomainBindingResult reports DNS TXT setup instructions for custom domains.
type DomainBindingResult struct {
	Slug             string `json:"slug"`
	CustomDomain     string `json:"custom_domain"`
	TXTRecordHost    string `json:"txt_record_host"`
	TXTRecordValue   string `json:"txt_record_value"`
	DomainVerified   bool   `json:"domain_verified"`
	DomainVerifiedAt string `json:"domain_verified_at,omitempty"`
}

type manifestEntry struct {
	StorageKey  string `json:"storage_key"`
	ContentType string `json:"content_type"`
	SizeBytes   int64  `json:"size_bytes"`
	SHA256      string `json:"sha256"`
}

// Service manages static Public Garden releases, DNS TXT custom-domain binding,
// and hardened static HTTP serving.
type Service struct {
	db       *storage.DB
	blobs    storage.BlobStore
	cfg      config.Config
	resolver TXTResolver
	now      func() time.Time
}

// NewService constructs a gardenhost Service.
func NewService(db *storage.DB, blobs storage.BlobStore, cfg config.Config, resolver TXTResolver) *Service {
	if resolver == nil {
		resolver = netTXTResolver{}
	}
	return &Service{
		db:       db,
		blobs:    blobs,
		cfg:      cfg,
		resolver: resolver,
		now:      func() time.Time { return time.Now().UTC() },
	}
}

// SetResolver overrides DNS TXT resolution for tests.
func (s *Service) SetResolver(r TXTResolver) {
	if r != nil {
		s.resolver = r
	}
}

// CreateGarden reserves a unique slug for userID if allowed by plan quotas.
func (s *Service) CreateGarden(ctx context.Context, userID, userPlan, rawSlug string) (*GardenSummary, error) {
	slug, err := validateSlug(rawSlug)
	if err != nil {
		return nil, err
	}
	quota := s.cfg.QuotaFor(userPlan)
	if quota.MaxGardens == 0 {
		return nil, ErrPlanUpgradeRequired
	}

	gardenID, err := randomHexID("grd_")
	if err != nil {
		return nil, err
	}
	nowStr := s.now().UTC().Format(time.RFC3339Nano)

	err = s.db.WithTx(ctx, func(tx *storage.Tx) error {
		if err := lockUserForQuotaTx(ctx, tx, userID); err != nil {
			return err
		}
		if quota.MaxGardens > 0 {
			var count int
			if err := tx.QueryRow(ctx,
				`SELECT COUNT(*) FROM gardens WHERE user_id = ? AND status != 'deleted'`,
				userID,
			).Scan(&count); err != nil {
				return err
			}
			if count >= quota.MaxGardens {
				return ErrPlanUpgradeRequired
			}
		}
		_, err := tx.Exec(ctx,
			`INSERT INTO gardens (id, user_id, slug, active_version, status, total_bytes, created_at, updated_at)
			 VALUES (?, ?, ?, '', 'draft', 0, ?, ?)`,
			gardenID, userID, slug, nowStr, nowStr,
		)
		if storage.IsUniqueViolation(err) {
			return ErrSlugTaken
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	return s.getGardenSummary(ctx, userID, slug)
}

// ListGardens returns all gardens owned by userID.
func (s *Service) ListGardens(ctx context.Context, userID string) ([]GardenSummary, error) {
	rows, err := s.db.Query(ctx,
		`SELECT id, slug, status, active_version, custom_domain, domain_verify_token, domain_verified_at, total_bytes, created_at, updated_at
		 FROM gardens
		 WHERE user_id = ?
		 ORDER BY created_at DESC`,
		userID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []GardenSummary{}
	for rows.Next() {
		g, err := s.scanGardenRow(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

// Publish uploads an immutable static asset bundle for slug, creating the garden
// on first publish if permitted by quota, and activates the new version.
func (s *Service) Publish(ctx context.Context, userID, userPlan, rawSlug string, req PublishRequest) (*PublishResult, error) {
	slug, err := validateSlug(rawSlug)
	if err != nil {
		return nil, err
	}
	if len(req.Files) == 0 {
		return nil, ErrEmptyBundle
	}
	if len(req.Files) > MaxGardenFiles {
		return nil, ErrTooManyFiles
	}
	version := strings.TrimSpace(req.Version)
	if version == "" {
		version = fmt.Sprintf("v-%d", s.now().UTC().UnixNano())
	}
	if !isSafeVersion(version) {
		return nil, errors.New("invalid release version identifier")
	}

	type decodedAsset struct {
		cleanPath   string
		contentType string
		data        []byte
		sha256Hex   string
	}
	assets := make([]decodedAsset, 0, len(req.Files))
	seen := make(map[string]struct{}, len(req.Files))
	var totalBytes int64
	for _, f := range req.Files {
		cleanPath, err := sanitizeAssetPath(f.Path)
		if err != nil {
			return nil, err
		}
		if _, dup := seen[cleanPath]; dup {
			return nil, fmt.Errorf("%w: duplicate path %q", ErrInvalidAssetPath, cleanPath)
		}
		seen[cleanPath] = struct{}{}

		rawBytes, err := base64.StdEncoding.DecodeString(f.ContentBase64)
		if err != nil {
			rawBytes, err = base64.RawURLEncoding.DecodeString(f.ContentBase64)
			if err != nil {
				return nil, fmt.Errorf("decode asset %q: %w", cleanPath, err)
			}
		}
		totalBytes += int64(len(rawBytes))
		if totalBytes > s.cfg.MaxGardenZipBytes {
			return nil, ErrBundleTooLarge
		}
		// Never trust caller-supplied Content-Type: always derive strictly from
		// the sanitized file extension allowlist to prevent MIME reflection/XSS.
		ct := detectStaticContentType(cleanPath)
		sum := sha256.Sum256(rawBytes)
		assets = append(assets, decodedAsset{
			cleanPath:   cleanPath,
			contentType: ct,
			data:        rawBytes,
			sha256Hex:   hex.EncodeToString(sum[:]),
		})
	}

	// Ensure garden exists and belongs to userID (auto-creating if permitted).
	gardenID, err := s.ensureOwnedGarden(ctx, userID, userPlan, slug)
	if err != nil {
		return nil, err
	}

	relID, err := randomHexID("rel_")
	if err != nil {
		return nil, err
	}

	// Build the deterministic release manifest and exact quota charge before
	// writing any blobs so over-quota publishes fail closed with zero disk/S3 I/O.
	manifest := make(map[string]manifestEntry, len(assets))
	assetKeys := make([]string, len(assets))
	newKeySet := make(map[string]struct{}, len(assets))
	for i, a := range assets {
		// Scope every publish attempt under a unique release ID so a failed
		// republish rollback can never overwrite or delete a live release's blobs.
		key := fmt.Sprintf("gardens/%s/%s/%s/%s", gardenID, version, relID, a.cleanPath)
		assetKeys[i] = key
		newKeySet[key] = struct{}{}
		manifest[a.cleanPath] = manifestEntry{
			StorageKey:  key,
			ContentType: a.contentType,
			SizeBytes:   int64(len(a.data)),
			SHA256:      a.sha256Hex,
		}
	}
	manifestBytes, err := json.Marshal(manifest)
	if err != nil {
		return nil, err
	}
	billedBytes, billedOverflow := releaseQuotaBytes(totalBytes, manifestBytes, len(assets))

	// Enforce account storage ceiling across all retained releases (including
	// manifest_json UTF-8 bytes and per-file object metadata overhead).
	quota := s.cfg.QuotaFor(userPlan)
	if quota.StorageQuotaBytes >= 0 {
		if billedOverflow || billedBytes > quota.StorageQuotaBytes {
			return nil, ErrStorageQuotaExceeded
		}
		usedGardenBytes, err := queryUsedGardenQuotaBytes(ctx, s.db.QueryRow, s.db.Driver(), userID, gardenID, version)
		if err != nil {
			return nil, err
		}
		if usedGardenBytes < 0 || usedGardenBytes > quota.StorageQuotaBytes || billedBytes > quota.StorageQuotaBytes-usedGardenBytes {
			evictIDs, evErr := selectEvictableReleaseIDs(ctx, s.db.Query, gardenID, version, MaxReleasesPerGarden)
			if evErr != nil {
				return nil, evErr
			}
			if len(evictIDs) == 0 {
				return nil, ErrStorageQuotaExceeded
			}
			evictableBytes, evBytesErr := queryReleaseQuotaBytesByIDs(ctx, s.db.QueryRow, s.db.Driver(), gardenID, evictIDs)
			if evBytesErr != nil {
				return nil, evBytesErr
			}
			projectedUsed := usedGardenBytes - evictableBytes
			if projectedUsed > quota.StorageQuotaBytes || (projectedUsed >= 0 && billedBytes > quota.StorageQuotaBytes-projectedUsed) {
				return nil, ErrStorageQuotaExceeded
			}
		}
	}

	writtenKeys := make([]string, 0, len(assets))
	// A disconnected publisher must not cancel rollback or old-release cleanup.
	// Share one deadline across the entire batch of obsolete blobs.
	cleanupBlobs := func(keys []string) {
		cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		for _, key := range keys {
			if cleanupCtx.Err() != nil {
				return
			}
			_ = s.blobs.Delete(cleanupCtx, key)
		}
	}
	for i, a := range assets {
		key := assetKeys[i]
		if err := s.blobs.Put(ctx, key, a.data); err != nil {
			cleanupBlobs(writtenKeys)
			return nil, fmt.Errorf("store garden asset %q: %w", a.cleanPath, err)
		}
		writtenKeys = append(writtenKeys, key)
	}

	var (
		prevManifestJSON string
		evictedManifests []string
	)
	nowStr := s.now().UTC().Format(time.RFC3339Nano)
	err = s.db.WithTx(ctx, func(tx *storage.Tx) error {
		prevManifestJSON = ""
		evictedManifests = nil
		if err := lockUserForQuotaTx(ctx, tx, userID); err != nil {
			return err
		}
		var ownerID string
		if err := tx.QueryRow(ctx,
			`SELECT user_id FROM gardens WHERE id = ?`+tx.ForUpdateSuffix(),
			gardenID,
		).Scan(&ownerID); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return ErrGardenNotFound
			}
			return err
		}
		if ownerID != userID {
			return ErrGardenNotFound
		}

		// Bound per-garden release retention atomically inside the transaction.
		// If the subsequent quota check fails, the transaction rolls back and
		// leaves all existing releases and blobs untouched.
		evictIDs, err := selectEvictableReleaseIDs(ctx, tx.Query, gardenID, version, MaxReleasesPerGarden)
		if err != nil {
			return err
		}
		for _, evictID := range evictIDs {
			var evictManifest string
			if err := tx.QueryRow(ctx,
				`SELECT manifest_json FROM garden_releases WHERE id = ? AND garden_id = ?`,
				evictID, gardenID,
			).Scan(&evictManifest); err != nil {
				if errors.Is(err, sql.ErrNoRows) {
					continue
				}
				return err
			}
			if _, err := tx.Exec(ctx,
				`DELETE FROM garden_releases WHERE id = ? AND garden_id = ?`,
				evictID, gardenID,
			); err != nil {
				return err
			}
			evictedManifests = append(evictedManifests, evictManifest)
		}

		if quota.StorageQuotaBytes >= 0 {
			usedGardenBytes, err := queryUsedGardenQuotaBytes(ctx, tx.QueryRow, tx.Driver(), userID, gardenID, version)
			if err != nil {
				return err
			}
			if billedOverflow || usedGardenBytes < 0 || usedGardenBytes > quota.StorageQuotaBytes || billedBytes > quota.StorageQuotaBytes-usedGardenBytes {
				return ErrStorageQuotaExceeded
			}
		}
		var existingManifest sql.NullString
		if qErr := tx.QueryRow(ctx,
			`SELECT manifest_json FROM garden_releases WHERE garden_id = ? AND version = ?`,
			gardenID, version,
		).Scan(&existingManifest); qErr != nil && !errors.Is(qErr, sql.ErrNoRows) {
			return qErr
		} else if existingManifest.Valid {
			prevManifestJSON = existingManifest.String
		}
		if _, err := tx.Exec(ctx,
			`INSERT INTO garden_releases (id, garden_id, version, manifest_json, total_bytes, file_count, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(garden_id, version) DO UPDATE SET
			   manifest_json = excluded.manifest_json,
			   total_bytes = excluded.total_bytes,
			   file_count = excluded.file_count,
			   created_at = excluded.created_at`,
			relID, gardenID, version, string(manifestBytes), totalBytes, len(assets), nowStr,
		); err != nil {
			return err
		}
		_, err = tx.Exec(ctx,
			`UPDATE gardens
			 SET active_version = ?, status = 'published', total_bytes = ?, updated_at = ?
			 WHERE id = ? AND user_id = ?`,
			version, totalBytes, nowStr, gardenID, userID,
		)
		return err
	})
	if err != nil {
		cleanupBlobs(writtenKeys)
		return nil, err
	}

	obsoleteManifests := make([]string, 0, len(evictedManifests)+1)
	if prevManifestJSON != "" {
		obsoleteManifests = append(obsoleteManifests, prevManifestJSON)
	}
	obsoleteManifests = append(obsoleteManifests, evictedManifests...)
	if len(obsoleteManifests) > 0 {
		seenObsolete := make(map[string]struct{})
		obsoleteKeys := make([]string, 0)
		for _, rawManifest := range obsoleteManifests {
			var oldManifest map[string]manifestEntry
			if unmarshalErr := json.Unmarshal([]byte(rawManifest), &oldManifest); unmarshalErr != nil {
				continue
			}
			for _, entry := range oldManifest {
				if entry.StorageKey == "" {
					continue
				}
				if _, stillUsed := newKeySet[entry.StorageKey]; stillUsed {
					continue
				}
				if _, dup := seenObsolete[entry.StorageKey]; dup {
					continue
				}
				seenObsolete[entry.StorageKey] = struct{}{}
				obsoleteKeys = append(obsoleteKeys, entry.StorageKey)
			}
		}
		if len(obsoleteKeys) > 0 {
			cleanupBlobs(obsoleteKeys)
		}
	}

	summary, err := s.getGardenSummary(ctx, userID, slug)
	if err != nil {
		return nil, err
	}
	return &PublishResult{
		Garden:     *summary,
		Version:    version,
		FileCount:  len(assets),
		TotalBytes: totalBytes,
	}, nil
}

// SwitchVersion activates a previously published release version for slug.
func (s *Service) SwitchVersion(ctx context.Context, userID, rawSlug, version string) (*GardenSummary, error) {
	slug, err := validateSlug(rawSlug)
	if err != nil {
		return nil, err
	}
	version = strings.TrimSpace(version)
	if !isSafeVersion(version) {
		return nil, ErrReleaseNotFound
	}
	nowStr := s.now().UTC().Format(time.RFC3339Nano)
	err = s.db.WithTx(ctx, func(tx *storage.Tx) error {
		if err := lockUserForQuotaTx(ctx, tx, userID); err != nil {
			return err
		}
		var gardenID string
		if err := tx.QueryRow(ctx,
			`SELECT id FROM gardens WHERE slug = ? AND user_id = ?`+tx.ForUpdateSuffix(),
			slug, userID,
		).Scan(&gardenID); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return ErrGardenNotFound
			}
			return err
		}
		var totalBytes int64
		if err := tx.QueryRow(ctx,
			`SELECT total_bytes FROM garden_releases WHERE garden_id = ? AND version = ?`,
			gardenID, version,
		).Scan(&totalBytes); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return ErrReleaseNotFound
			}
			return err
		}
		_, err := tx.Exec(ctx,
			`UPDATE gardens SET active_version = ?, status = 'published', total_bytes = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
			version, totalBytes, nowStr, gardenID, userID,
		)
		return err
	})
	if err != nil {
		return nil, err
	}
	return s.getGardenSummary(ctx, userID, slug)
}

// Unpublish immediately withdraws slug so all /g/{slug}/* and custom-domain
// requests return HTTP 404 Not Found.
func (s *Service) Unpublish(ctx context.Context, userID, rawSlug string) error {
	slug, err := validateSlug(rawSlug)
	if err != nil {
		return err
	}
	nowStr := s.now().UTC().Format(time.RFC3339Nano)
	return s.db.WithTx(ctx, func(tx *storage.Tx) error {
		if err := lockUserForQuotaTx(ctx, tx, userID); err != nil {
			return err
		}
		var gardenID string
		if err := tx.QueryRow(ctx,
			`SELECT id FROM gardens WHERE slug = ? AND user_id = ?`+tx.ForUpdateSuffix(),
			slug, userID,
		).Scan(&gardenID); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return ErrGardenNotFound
			}
			return err
		}
		_, err := tx.Exec(ctx,
			`UPDATE gardens
			 SET status = 'unpublished', active_version = '', updated_at = ?
			 WHERE id = ? AND user_id = ?`,
			nowStr, gardenID, userID,
		)
		return err
	})
}

// BindCustomDomain attaches a custom domain to slug and generates a DNS TXT
// ownership verification token.
func (s *Service) BindCustomDomain(ctx context.Context, userID, userPlan, rawSlug, rawDomain string) (*DomainBindingResult, error) {
	slug, err := validateSlug(rawSlug)
	if err != nil {
		return nil, err
	}
	quota := s.cfg.QuotaFor(userPlan)
	if !quota.CustomDomain {
		return nil, ErrPlanUpgradeRequired
	}
	domain, err := normalizeCustomDomain(rawDomain)
	if err != nil {
		return nil, err
	}

	tokenHex, err := randomHexID("")
	if err != nil {
		return nil, err
	}
	verifyVal := verifyTokenPrefix + tokenHex
	nowStr := s.now().UTC().Format(time.RFC3339Nano)

	err = s.db.WithTx(ctx, func(tx *storage.Tx) error {
		if err := lockUserForQuotaTx(ctx, tx, userID); err != nil {
			return err
		}
		var gardenID string
		if err := tx.QueryRow(ctx,
			`SELECT id FROM gardens WHERE slug = ? AND user_id = ?`+tx.ForUpdateSuffix(),
			slug, userID,
		).Scan(&gardenID); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return ErrGardenNotFound
			}
			return err
		}
		// Only reject if another garden holds a DNS-verified binding for this
		// domain; unverified claims must not block the legitimate DNS owner.
		var otherID string
		err := tx.QueryRow(ctx,
			`SELECT id FROM gardens WHERE custom_domain = ? AND domain_verified_at IS NOT NULL AND id != ?`,
			domain, gardenID,
		).Scan(&otherID)
		if err == nil {
			return ErrDomainTaken
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		_, err = tx.Exec(ctx,
			`UPDATE gardens
			 SET custom_domain = ?, domain_verify_token = ?, domain_verified_at = NULL, updated_at = ?
			 WHERE id = ? AND user_id = ?`,
			domain, verifyVal, nowStr, gardenID, userID,
		)
		return err
	})
	if err != nil {
		return nil, err
	}

	return &DomainBindingResult{
		Slug:           slug,
		CustomDomain:   domain,
		TXTRecordHost:  txtRecordPrefix + domain,
		TXTRecordValue: verifyVal,
		DomainVerified: false,
	}, nil
}

// VerifyCustomDomain resolves DNS TXT records for _linger-garden.<domain> (and
// fallback <domain>) and activates custom-domain routing when the token matches.
func (s *Service) VerifyCustomDomain(ctx context.Context, userID, rawSlug string) (*DomainBindingResult, error) {
	slug, err := validateSlug(rawSlug)
	if err != nil {
		return nil, err
	}
	var (
		gardenID string
		domain   sql.NullString
		token    string
	)
	err = s.db.QueryRow(ctx,
		`SELECT id, custom_domain, domain_verify_token FROM gardens WHERE slug = ? AND user_id = ?`,
		slug, userID,
	).Scan(&gardenID, &domain, &token)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrGardenNotFound
		}
		return nil, err
	}
	if !domain.Valid || domain.String == "" || token == "" {
		return nil, ErrDomainNotConfigured
	}

	matched := false
	for _, host := range []string{txtRecordPrefix + domain.String, domain.String} {
		records, lookupErr := s.resolver.LookupTXT(ctx, host)
		if lookupErr != nil {
			continue
		}
		for _, rec := range records {
			if strings.TrimSpace(rec) == token {
				matched = true
				break
			}
		}
		if matched {
			break
		}
	}
	if !matched {
		return &DomainBindingResult{
			Slug:           slug,
			CustomDomain:   domain.String,
			TXTRecordHost:  txtRecordPrefix + domain.String,
			TXTRecordValue: token,
			DomainVerified: false,
		}, ErrDomainVerifyFailed
	}

	nowStr := s.now().UTC().Format(time.RFC3339Nano)
	err = s.db.WithTx(ctx, func(tx *storage.Tx) error {
		if err := lockUserForQuotaTx(ctx, tx, userID); err != nil {
			return err
		}
		// Lock the target garden and any gardens claiming this custom domain
		// in ascending id order (users -> gardens by id) to prevent deadlocks
		// with concurrent VerifyCustomDomain, Publish, SwitchVersion, or
		// BindCustomDomain transactions.
		rows, err := tx.Query(ctx,
			`SELECT id, user_id, custom_domain, domain_verify_token, domain_verified_at
			 FROM gardens
			 WHERE id = ? OR custom_domain = ?
			 ORDER BY id`+tx.ForUpdateSuffix(),
			gardenID, domain.String,
		)
		if err != nil {
			return err
		}
		type lockedGarden struct {
			id           string
			userID       string
			customDomain sql.NullString
			verifyToken  string
			verifiedAt   sql.NullString
		}
		var locked []lockedGarden
		for rows.Next() {
			var row lockedGarden
			if scanErr := rows.Scan(&row.id, &row.userID, &row.customDomain, &row.verifyToken, &row.verifiedAt); scanErr != nil {
				_ = rows.Close()
				return scanErr
			}
			locked = append(locked, row)
		}
		if rowsErr := rows.Err(); rowsErr != nil {
			_ = rows.Close()
			return rowsErr
		}
		if closeErr := rows.Close(); closeErr != nil {
			return closeErr
		}

		selfValid := false
		for _, row := range locked {
			if row.id != gardenID && row.customDomain.Valid && row.customDomain.String == domain.String && row.verifiedAt.Valid && row.verifiedAt.String != "" {
				return ErrDomainTaken
			}
			if row.id == gardenID && row.userID == userID && row.customDomain.Valid && row.customDomain.String == domain.String && row.verifyToken == token {
				selfValid = true
			}
		}
		if !selfValid {
			return ErrDomainNotConfigured
		}

		// Evict any competing unverified claims for this domain once ownership
		// has been cryptographically proven via DNS TXT.
		if _, err := tx.Exec(ctx,
			`UPDATE gardens
			 SET custom_domain = NULL, domain_verify_token = '', updated_at = ?
			 WHERE custom_domain = ? AND domain_verified_at IS NULL AND id != ?`,
			nowStr, domain.String, gardenID,
		); err != nil {
			return err
		}
		res, err := tx.Exec(ctx,
			`UPDATE gardens
			 SET domain_verified_at = ?, updated_at = ?
			 WHERE id = ? AND user_id = ? AND custom_domain = ? AND domain_verify_token = ?`,
			nowStr, nowStr, gardenID, userID, domain.String, token,
		)
		if err != nil {
			if storage.IsUniqueViolation(err) {
				return ErrDomainTaken
			}
			return err
		}
		affected, err := res.RowsAffected()
		if err != nil {
			return err
		}
		if affected == 0 {
			return ErrDomainNotConfigured
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	return &DomainBindingResult{
		Slug:             slug,
		CustomDomain:     domain.String,
		TXTRecordHost:    txtRecordPrefix + domain.String,
		TXTRecordValue:   token,
		DomainVerified:   true,
		DomainVerifiedAt: nowStr,
	}, nil
}

// RegisterRoutes attaches Garden management APIs and /g/{slug}/* static routes.
func (s *Service) RegisterRoutes(mux *http.ServeMux, authSvc *auth.Service) {
	mux.HandleFunc("GET /v1/gardens", authSvc.RequireAuth(s.handleListGardens))
	mux.HandleFunc("POST /v1/gardens", authSvc.RequireAuth(s.handleCreateGarden))
	mux.HandleFunc("PUT /v1/gardens/{slug}/publish", authSvc.RequireAuth(s.handlePublish))
	mux.HandleFunc("POST /v1/gardens/{slug}/publish", authSvc.RequireAuth(s.handlePublish))
	mux.HandleFunc("POST /v1/gardens/{slug}/switch", authSvc.RequireAuth(s.handleSwitchVersion))
	mux.HandleFunc("DELETE /v1/gardens/{slug}", authSvc.RequireAuth(s.handleUnpublish))
	mux.HandleFunc("POST /v1/gardens/{slug}/unpublish", authSvc.RequireAuth(s.handleUnpublish))
	mux.HandleFunc("POST /v1/gardens/{slug}/custom-domain", authSvc.RequireAuth(s.handleBindDomain))
	mux.HandleFunc("POST /v1/gardens/{slug}/domain", authSvc.RequireAuth(s.handleBindDomain))
	mux.HandleFunc("POST /v1/gardens/{slug}/custom-domain/verify", authSvc.RequireAuth(s.handleVerifyDomain))
	mux.HandleFunc("POST /v1/gardens/{slug}/domain/verify", authSvc.RequireAuth(s.handleVerifyDomain))

	mux.HandleFunc("GET /g/{slug}", s.handleServeGardenSlug)
	mux.HandleFunc("GET /g/{slug}/{path...}", s.handleServeGardenSlug)
}

// WrapCustomDomain intercepts requests arriving on a verified custom domain
// Host header and serves the corresponding published garden directly.
func (s *Service) WrapCustomDomain(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := normalizeRequestHost(r.Host)
		if host != "" && (r.Method == http.MethodGet || r.Method == http.MethodHead) {
			var (
				gardenID      string
				status        string
				activeVersion string
			)
			err := s.db.QueryRow(r.Context(),
				`SELECT id, status, active_version
				 FROM gardens
				 WHERE custom_domain = ? AND domain_verified_at IS NOT NULL`,
				host,
			).Scan(&gardenID, &status, &activeVersion)
			if err == nil {
				if status != "published" || activeVersion == "" {
					writeGardenSecurityHeaders(w)
					http.NotFound(w, r)
					return
				}
				if hasUnsafeRawPath(r) {
					writeGardenSecurityHeaders(w)
					http.Error(w, "invalid path", http.StatusBadRequest)
					return
				}
				relPath := strings.TrimPrefix(r.URL.Path, "/")
				s.serveReleaseAsset(w, r, gardenID, activeVersion, relPath)
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Service) handleListGardens(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	list, err := s.ListGardens(r.Context(), p.UserID)
	if err != nil {
		httpx.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "list gardens failed")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"gardens": list})
}

func (s *Service) handleCreateGarden(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	var req struct {
		Slug string `json:"slug"`
	}
	if err := httpx.DecodeJSON(r, 16*1024, &req); err != nil {
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	g, err := s.CreateGarden(r.Context(), p.UserID, p.Plan, req.Slug)
	if err != nil {
		s.writeGardenError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, g)
}

func (s *Service) handlePublish(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	slug := r.PathValue("slug")
	contentType := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))

	var req PublishRequest
	if strings.HasPrefix(contentType, "application/zip") {
		zipData, err := io.ReadAll(io.LimitReader(r.Body, s.cfg.MaxGardenZipBytes+1))
		if err != nil {
			httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", "failed to read zip payload")
			return
		}
		if int64(len(zipData)) > s.cfg.MaxGardenZipBytes {
			httpx.WriteError(w, http.StatusRequestEntityTooLarge, "BUNDLE_TOO_LARGE", ErrBundleTooLarge.Error())
			return
		}
		parsed, err := unpackZipBundle(zipData, s.cfg.MaxGardenZipBytes)
		if err != nil {
			s.writeGardenError(w, err)
			return
		}
		req = PublishRequest{
			Version: strings.TrimSpace(r.URL.Query().Get("version")),
			Files:   parsed,
		}
	} else {
		if err := httpx.DecodeJSON(r, s.cfg.MaxGardenZipBytes*2, &req); err != nil {
			if errors.Is(err, httpx.ErrBodyTooLarge) {
				httpx.WriteError(w, http.StatusRequestEntityTooLarge, "BUNDLE_TOO_LARGE", ErrBundleTooLarge.Error())
				return
			}
			httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
			return
		}
	}

	res, err := s.Publish(r.Context(), p.UserID, p.Plan, slug, req)
	if err != nil {
		s.writeGardenError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, res)
}

func (s *Service) handleSwitchVersion(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	var req struct {
		Version string `json:"version"`
	}
	if err := httpx.DecodeJSON(r, 16*1024, &req); err != nil {
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	g, err := s.SwitchVersion(r.Context(), p.UserID, r.PathValue("slug"), req.Version)
	if err != nil {
		s.writeGardenError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, g)
}

func (s *Service) handleUnpublish(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	if err := s.Unpublish(r.Context(), p.UserID, r.PathValue("slug")); err != nil {
		s.writeGardenError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"unpublished": true, "slug": r.PathValue("slug")})
}

func (s *Service) handleBindDomain(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	var req struct {
		Domain       string `json:"domain"`
		CustomDomain string `json:"custom_domain"`
	}
	if err := httpx.DecodeJSON(r, 16*1024, &req); err != nil {
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	domain := strings.TrimSpace(req.CustomDomain)
	if domain == "" {
		domain = strings.TrimSpace(req.Domain)
	}
	res, err := s.BindCustomDomain(r.Context(), p.UserID, p.Plan, r.PathValue("slug"), domain)
	if err != nil {
		s.writeGardenError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, res)
}

func (s *Service) handleVerifyDomain(w http.ResponseWriter, r *http.Request) {
	p, ok := auth.RequirePrincipal(w, r)
	if !ok {
		return
	}
	res, err := s.VerifyCustomDomain(r.Context(), p.UserID, r.PathValue("slug"))
	if err != nil {
		if errors.Is(err, ErrDomainVerifyFailed) && res != nil {
			httpx.WriteJSON(w, http.StatusUnprocessableEntity, map[string]any{
				"code": "DOMAIN_VERIFICATION_FAILED",
				"error": httpx.ErrorBody{
					Code:    "DOMAIN_VERIFICATION_FAILED",
					Message: err.Error(),
				},
				"binding": res,
			})
			return
		}
		s.writeGardenError(w, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, res)
}

func (s *Service) handleServeGardenSlug(w http.ResponseWriter, r *http.Request) {
	writeGardenSecurityHeaders(w)
	if hasUnsafeRawPath(r) {
		http.Error(w, "invalid path", http.StatusBadRequest)
		return
	}
	slug, err := validateSlug(r.PathValue("slug"))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	var (
		gardenID      string
		status        string
		activeVersion string
	)
	err = s.db.QueryRow(r.Context(),
		`SELECT id, status, active_version FROM gardens WHERE slug = ?`,
		slug,
	).Scan(&gardenID, &status, &activeVersion)
	if err != nil || status != "published" || activeVersion == "" {
		http.NotFound(w, r)
		return
	}

	relPath := r.PathValue("path")
	s.serveReleaseAsset(w, r, gardenID, activeVersion, relPath)
}

func (s *Service) serveReleaseAsset(w http.ResponseWriter, r *http.Request, gardenID, version, relPath string) {
	writeGardenSecurityHeaders(w)

	var manifestJSON string
	if err := s.db.QueryRow(r.Context(),
		`SELECT manifest_json FROM garden_releases WHERE garden_id = ? AND version = ?`,
		gardenID, version,
	).Scan(&manifestJSON); err != nil {
		http.NotFound(w, r)
		return
	}
	var manifest map[string]manifestEntry
	if err := json.Unmarshal([]byte(manifestJSON), &manifest); err != nil {
		http.NotFound(w, r)
		return
	}

	lookupPath := strings.TrimSpace(relPath)
	if lookupPath == "" || strings.HasSuffix(lookupPath, "/") {
		lookupPath += "index.html"
	}
	cleanPath, err := sanitizeAssetPath(lookupPath)
	if err != nil {
		http.Error(w, "invalid path", http.StatusBadRequest)
		return
	}

	servedPath := cleanPath
	entry, ok := manifest[cleanPath]
	if !ok {
		if idxEntry, idxOK := manifest[cleanPath+"/index.html"]; idxOK {
			entry = idxEntry
			servedPath = cleanPath + "/index.html"
			ok = true
		}
	}
	if !ok {
		http.NotFound(w, r)
		return
	}

	data, err := s.blobs.Get(r.Context(), entry.StorageKey)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	// Always enforce allowlisted static MIME type derived from the sanitized path
	// (defense-in-depth against any legacy or tampered manifest Content-Type).
	w.Header().Set("Content-Type", detectStaticContentType(servedPath))
	w.Header().Set("ETag", `"`+entry.SHA256+`"`)
	w.Header().Set("Cache-Control", "public, max-age=60")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(data)
	}
}

func (s *Service) writeGardenError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrPlanUpgradeRequired):
		httpx.WriteError(w, http.StatusPaymentRequired, "PLAN_UPGRADE_REQUIRED", err.Error())
	case errors.Is(err, ErrStorageQuotaExceeded):
		httpx.WriteError(w, http.StatusPaymentRequired, "STORAGE_QUOTA_EXCEEDED", err.Error())
	case errors.Is(err, ErrBundleTooLarge), errors.Is(err, ErrTooManyFiles):
		httpx.WriteError(w, http.StatusRequestEntityTooLarge, "BUNDLE_TOO_LARGE", err.Error())
	case errors.Is(err, ErrSlugTaken):
		httpx.WriteError(w, http.StatusConflict, "SLUG_TAKEN", err.Error())
	case errors.Is(err, ErrDomainTaken):
		httpx.WriteError(w, http.StatusConflict, "DOMAIN_TAKEN", err.Error())
	case errors.Is(err, ErrGardenNotFound), errors.Is(err, ErrReleaseNotFound):
		httpx.WriteError(w, http.StatusNotFound, "GARDEN_NOT_FOUND", err.Error())
	case errors.Is(err, ErrInvalidSlug), errors.Is(err, ErrInvalidAssetPath), errors.Is(err, ErrEmptyBundle), errors.Is(err, ErrInvalidCustomDomain), errors.Is(err, ErrDomainNotConfigured):
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_GARDEN_REQUEST", err.Error())
	default:
		httpx.WriteError(w, http.StatusInternalServerError, "GARDEN_ERROR", err.Error())
	}
}

// lockUserForQuotaTx serializes per-user garden mutations and storage quota
// checks across concurrent writers. Callers always acquire users before
// gardens and garden_releases to match companion-cloud's global lock order.
func lockUserForQuotaTx(ctx context.Context, tx *storage.Tx, userID string) error {
	var lockedID string
	err := tx.QueryRow(ctx,
		`SELECT id FROM users WHERE id = ?`+tx.ForUpdateSuffix(),
		userID,
	).Scan(&lockedID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrGardenNotFound
		}
		return err
	}
	return nil
}

func (s *Service) ensureOwnedGarden(ctx context.Context, userID, userPlan, slug string) (string, error) {
	var gardenID string
	err := s.db.WithTx(ctx, func(tx *storage.Tx) error {
		if err := lockUserForQuotaTx(ctx, tx, userID); err != nil {
			return err
		}
		var ownerID string
		qErr := tx.QueryRow(ctx, `SELECT id, user_id FROM gardens WHERE slug = ?`, slug).Scan(&gardenID, &ownerID)
		if qErr == nil {
			if ownerID != userID {
				return ErrSlugTaken
			}
			return nil
		}
		if !errors.Is(qErr, sql.ErrNoRows) {
			return qErr
		}
		quota := s.cfg.QuotaFor(userPlan)
		if quota.MaxGardens == 0 {
			return ErrPlanUpgradeRequired
		}
		if quota.MaxGardens > 0 {
			var count int
			if err := tx.QueryRow(ctx,
				`SELECT COUNT(*) FROM gardens WHERE user_id = ? AND status != 'deleted'`,
				userID,
			).Scan(&count); err != nil {
				return err
			}
			if count >= quota.MaxGardens {
				return ErrPlanUpgradeRequired
			}
		}
		newID, err := randomHexID("grd_")
		if err != nil {
			return err
		}
		nowStr := s.now().UTC().Format(time.RFC3339Nano)
		if _, err := tx.Exec(ctx,
			`INSERT INTO gardens (id, user_id, slug, active_version, status, total_bytes, created_at, updated_at)
			 VALUES (?, ?, ?, '', 'draft', 0, ?, ?)`,
			newID, userID, slug, nowStr, nowStr,
		); err != nil {
			if storage.IsUniqueViolation(err) {
				return ErrSlugTaken
			}
			return err
		}
		gardenID = newID
		return nil
	})
	if err != nil {
		return "", err
	}
	return gardenID, nil
}

func (s *Service) getGardenSummary(ctx context.Context, userID, slug string) (*GardenSummary, error) {
	rows, err := s.db.Query(ctx,
		`SELECT id, slug, status, active_version, custom_domain, domain_verify_token, domain_verified_at, total_bytes, created_at, updated_at
		 FROM gardens
		 WHERE slug = ? AND user_id = ?`,
		slug, userID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	if !rows.Next() {
		return nil, ErrGardenNotFound
	}
	g, err := s.scanGardenRow(rows)
	if err != nil {
		return nil, err
	}
	return &g, nil
}

func (s *Service) scanGardenRow(rows *sql.Rows) (GardenSummary, error) {
	var (
		g          GardenSummary
		domain     sql.NullString
		verifiedAt sql.NullString
	)
	if err := rows.Scan(
		&g.ID, &g.Slug, &g.Status, &g.ActiveVersion,
		&domain, &g.DomainVerifyToken, &verifiedAt,
		&g.TotalBytes, &g.CreatedAt, &g.UpdatedAt,
	); err != nil {
		return GardenSummary{}, err
	}
	if domain.Valid && domain.String != "" {
		g.CustomDomain = domain.String
		g.DomainTXTHost = txtRecordPrefix + domain.String
	}
	if verifiedAt.Valid && verifiedAt.String != "" {
		g.DomainVerified = true
		g.DomainVerifiedAt = verifiedAt.String
	}
	baseURL := strings.TrimRight(s.cfg.PublicURL, "/")
	if baseURL != "" {
		g.PublicURL = baseURL + "/g/" + g.Slug + "/"
	} else {
		g.PublicURL = "/g/" + g.Slug + "/"
	}
	return g, nil
}

func writeGardenSecurityHeaders(w http.ResponseWriter) {
	h := w.Header()
	h.Set("Content-Security-Policy", StrictGardenCSP)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("X-Frame-Options", "DENY")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()")
}

func hasUnsafeRawPath(r *http.Request) bool {
	candidates := []string{r.RequestURI, r.URL.RawPath, r.URL.Path}
	for _, raw := range candidates {
		lower := strings.ToLower(raw)
		if strings.Contains(lower, "..") ||
			strings.Contains(lower, "%2e") ||
			strings.Contains(lower, "\\") ||
			strings.Contains(lower, "%5c") ||
			strings.Contains(lower, "\x00") ||
			strings.Contains(lower, "%00") {
			return true
		}
	}
	return false
}

func sumNonNegativeInt64(values ...int64) (int64, bool) {
	var total int64
	for _, v := range values {
		if v < 0 || v > math.MaxInt64-total {
			return math.MaxInt64, true
		}
		total += v
	}
	return total, false
}

func releaseQuotaBytes(totalBytes int64, manifestBytes []byte, fileCount int) (int64, bool) {
	if fileCount < 0 || int64(fileCount) > math.MaxInt64/gardenReleaseFileMetaOverheadBytes {
		return math.MaxInt64, true
	}
	return sumNonNegativeInt64(
		totalBytes,
		int64(len(manifestBytes)),
		int64(fileCount)*gardenReleaseFileMetaOverheadBytes,
	)
}

func gardenReleaseQuotaExpr(driver storage.Driver) string {
	if driver == storage.DriverPostgres {
		return fmt.Sprintf(
			`r.total_bytes + OCTET_LENGTH(r.manifest_json) + CAST(r.file_count AS BIGINT) * %d`,
			gardenReleaseFileMetaOverheadBytes,
		)
	}
	return fmt.Sprintf(
		`r.total_bytes + LENGTH(CAST(r.manifest_json AS BLOB)) + CAST(r.file_count AS BIGINT) * %d`,
		gardenReleaseFileMetaOverheadBytes,
	)
}

func queryUsedGardenQuotaBytes(
	ctx context.Context,
	queryRow func(context.Context, string, ...any) *sql.Row,
	driver storage.Driver,
	userID, excludeGardenID, excludeVersion string,
) (int64, error) {
	var used int64
	err := queryRow(ctx,
		`SELECT COALESCE(SUM(`+gardenReleaseQuotaExpr(driver)+`), 0)
		 FROM garden_releases r
		 JOIN gardens g ON g.id = r.garden_id
		 WHERE g.user_id = ?
		   AND NOT (r.garden_id = ? AND r.version = ?)`,
		userID, excludeGardenID, excludeVersion,
	).Scan(&used)
	return used, err
}

func queryReleaseQuotaBytesByIDs(
	ctx context.Context,
	queryRow func(context.Context, string, ...any) *sql.Row,
	driver storage.Driver,
	gardenID string,
	ids []string,
) (int64, error) {
	var total int64
	expr := gardenReleaseQuotaExpr(driver)
	for start := 0; start < len(ids); start += evictQueryChunkSize {
		end := min(start+evictQueryChunkSize, len(ids))
		chunk := ids[start:end]
		var b strings.Builder
		b.WriteString(`SELECT COALESCE(SUM(`)
		b.WriteString(expr)
		b.WriteString(`), 0) FROM garden_releases r WHERE r.garden_id = ? AND r.id IN (`)
		args := make([]any, 0, len(chunk)+1)
		args = append(args, gardenID)
		for i, id := range chunk {
			if i > 0 {
				b.WriteByte(',')
			}
			b.WriteByte('?')
			args = append(args, id)
		}
		b.WriteByte(')')
		var part int64
		if err := queryRow(ctx, b.String(), args...).Scan(&part); err != nil {
			return 0, err
		}
		next, overflow := sumNonNegativeInt64(total, part)
		if overflow {
			return math.MaxInt64, nil
		}
		total = next
	}
	return total, nil
}

type releaseRowMeta struct {
	id        string
	createdAt time.Time
	validTime bool
}

func selectEvictableReleaseIDs(
	ctx context.Context,
	query func(context.Context, string, ...any) (*sql.Rows, error),
	gardenID, targetVersion string,
	maxReleases int,
) ([]string, error) {
	if maxReleases <= 0 {
		return nil, nil
	}
	rows, err := query(ctx,
		`SELECT id, created_at
		 FROM garden_releases
		 WHERE garden_id = ? AND version != ?`,
		gardenID, targetVersion,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var existing []releaseRowMeta
	for rows.Next() {
		var id, createdStr string
		if err := rows.Scan(&id, &createdStr); err != nil {
			return nil, err
		}
		parsed, parseErr := time.Parse(time.RFC3339Nano, createdStr)
		existing = append(existing, releaseRowMeta{
			id:        id,
			createdAt: parsed.UTC(),
			validTime: parseErr == nil,
		})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	maxOther := maxReleases - 1
	if len(existing) <= maxOther {
		return nil, nil
	}
	slices.SortFunc(existing, func(a, b releaseRowMeta) int {
		if a.validTime != b.validTime {
			if !a.validTime {
				return -1
			}
			return 1
		}
		if a.validTime {
			if a.createdAt.Before(b.createdAt) {
				return -1
			}
			if a.createdAt.After(b.createdAt) {
				return 1
			}
		}
		return strings.Compare(a.id, b.id)
	})
	excess := len(existing) - maxOther
	out := make([]string, excess)
	for i := 0; i < excess; i++ {
		out[i] = existing[i].id
	}
	return out, nil
}

func sanitizeAssetPath(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > maxAssetPathBytes || !utf8.ValidString(trimmed) || strings.HasPrefix(trimmed, "/") || strings.ContainsAny(trimmed, "\\\x00") {
		return "", ErrInvalidAssetPath
	}
	parts := strings.Split(trimmed, "/")
	cleanParts := make([]string, 0, len(parts))
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." || seg == ".git" || len(seg) > maxAssetSegmentBytes {
			return "", fmt.Errorf("%w: %q", ErrInvalidAssetPath, raw)
		}
		for i := 0; i < len(seg); i++ {
			if seg[i] < 0x20 || seg[i] == 0x7f {
				return "", ErrInvalidAssetPath
			}
		}
		cleanParts = append(cleanParts, seg)
	}
	cleaned := path.Clean(strings.Join(cleanParts, "/"))
	if cleaned == "." || cleaned == ".." || len(cleaned) > maxAssetPathBytes || strings.HasPrefix(cleaned, "../") || strings.HasPrefix(cleaned, "/") {
		return "", ErrInvalidAssetPath
	}
	return cleaned, nil
}

func validateSlug(raw string) (string, error) {
	slug := strings.ToLower(strings.TrimSpace(raw))
	if len(slug) < 3 || len(slug) > 63 {
		return "", ErrInvalidSlug
	}
	if slug[0] == '-' || slug[len(slug)-1] == '-' {
		return "", ErrInvalidSlug
	}
	for i := 0; i < len(slug); i++ {
		c := slug[i]
		if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' {
			continue
		}
		return "", ErrInvalidSlug
	}
	switch slug {
	case "api", "v1", "admin", "healthz", "readyz", "relay", "sync", "auth", "billing", "gardens":
		return "", ErrInvalidSlug
	}
	return slug, nil
}

func isSafeVersion(v string) bool {
	if len(v) == 0 || len(v) > 64 {
		return false
	}
	for i := 0; i < len(v); i++ {
		c := v[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' {
			continue
		}
		return false
	}
	return !strings.Contains(v, "..")
}

func normalizeCustomDomain(raw string) (string, error) {
	domain := strings.ToLower(strings.TrimSpace(raw))
	domain = strings.TrimSuffix(domain, ".")
	if domain == "" || len(domain) > 253 || !strings.Contains(domain, ".") {
		return "", ErrInvalidCustomDomain
	}
	if strings.ContainsAny(domain, "/:@\\ \t\r\n") {
		return "", ErrInvalidCustomDomain
	}
	if net.ParseIP(domain) != nil {
		return "", ErrInvalidCustomDomain
	}
	if domain == "localhost" || strings.HasSuffix(domain, ".localhost") || strings.HasSuffix(domain, ".local") || strings.HasSuffix(domain, ".internal") {
		return "", ErrInvalidCustomDomain
	}
	labels := strings.Split(domain, ".")
	for _, label := range labels {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return "", ErrInvalidCustomDomain
		}
		for i := 0; i < len(label); i++ {
			c := label[i]
			if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' {
				continue
			}
			return "", ErrInvalidCustomDomain
		}
	}
	return domain, nil
}

func normalizeRequestHost(rawHost string) string {
	host := strings.ToLower(strings.TrimSpace(rawHost))
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	return strings.TrimSuffix(host, ".")
}

func detectStaticContentType(cleanPath string) string {
	ext := strings.ToLower(filepath.Ext(cleanPath))
	switch ext {
	case ".html", ".htm":
		return "text/html; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	case ".ico":
		return "image/x-icon"
	case ".woff2":
		return "font/woff2"
	case ".woff":
		return "font/woff"
	case ".json":
		return "application/json; charset=utf-8"
	case ".txt", ".md":
		return "text/plain; charset=utf-8"
	default:
		return "application/octet-stream"
	}
}

func unpackZipBundle(zipBytes []byte, maxTotal int64) ([]PublishFile, error) {
	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		return nil, fmt.Errorf("invalid zip archive: %w", err)
	}
	const maxZipEntries = MaxGardenFiles * 2
	if len(zr.File) > maxZipEntries {
		return nil, ErrTooManyFiles
	}
	capHint := len(zr.File)
	if capHint > MaxGardenFiles {
		capHint = MaxGardenFiles
	}
	files := make([]PublishFile, 0, capHint)
	var total int64
	for _, f := range zr.File {
		mode := f.Mode()
		if mode&os.ModeSymlink != 0 {
			return nil, fmt.Errorf("%w: symlink entry %q is not allowed", ErrInvalidAssetPath, f.Name)
		}
		if f.FileInfo().IsDir() {
			continue
		}
		if !mode.IsRegular() {
			return nil, fmt.Errorf("%w: non-regular entry %q is not allowed", ErrInvalidAssetPath, f.Name)
		}
		if len(files) >= MaxGardenFiles {
			return nil, ErrTooManyFiles
		}
		cleanPath, err := sanitizeAssetPath(f.Name)
		if err != nil {
			return nil, err
		}
		rc, err := f.Open()
		if err != nil {
			return nil, err
		}
		remaining := maxTotal - total
		data, readErr := io.ReadAll(io.LimitReader(rc, remaining+1))
		_ = rc.Close()
		if readErr != nil {
			return nil, readErr
		}
		total += int64(len(data))
		if total > maxTotal {
			return nil, ErrBundleTooLarge
		}
		files = append(files, PublishFile{
			Path:          cleanPath,
			ContentType:   detectStaticContentType(cleanPath),
			ContentBase64: base64.StdEncoding.EncodeToString(data),
		})
	}
	if len(files) == 0 {
		return nil, ErrEmptyBundle
	}
	return files, nil
}

func randomHexID(prefix string) (string, error) {
	buf := make([]byte, 12)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return prefix + hex.EncodeToString(buf), nil
}
