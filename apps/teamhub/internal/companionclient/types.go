// Package companionclient implements TeamHub's local LingerX Companion engine:
// E2EE incremental cross-device sync, lossless CAS conflict resolution, cloud
// Time Machine rollback with pre-rollback local protection snapshots, static
// Public Garden building and publishing, Companion Relay discovery, offline
// entitlement evaluation, and Air-Gapped zero-egress enforcement.
package companionclient

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/companioncrypto"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/wikisync"
)

// Companion operational modes persisted in companion_client_state.mode.
const (
	ModeLocalOnly  = "local_only"
	ModeSelfHosted = "self_hosted"
	ModeOfficial   = "official"
)

// Conflict resolution actions accepted by ResolveConflict.
const (
	ResolutionKeepLocal  = "keep_local"
	ResolutionKeepRemote = "keep_remote"
	ResolutionKeepMerged = "keep_merged"
	ResolutionDismiss    = "dismiss"
)

// Conflict persistence states stored in companion_sync_conflicts.status.
const (
	ConflictStatusOpen           = "open"
	ConflictStatusResolvedLocal  = "resolved_local"
	ConflictStatusResolvedRemote = "resolved_remote"
	ConflictStatusResolvedMerged = "resolved_merged"
	ConflictStatusDismissed      = "dismissed"
)

// Local snapshot kinds stored in companion_local_snapshots.kind.
const (
	LocalSnapshotKindPreRollback    = "pre_rollback"
	LocalSnapshotKindManual         = "manual"
	LocalSnapshotKindSyncCheckpoint = "sync_checkpoint"
)

// SyncChunkSize is the fixed 256 KiB plaintext chunk size used for convergent
// content-addressed deduplication and zstd+XChaCha20-Poly1305 encryption.
const SyncChunkSize = 256 * 1024

var (
	// ErrAirGapped reports that outbound Companion traffic is blocked by Air-Gapped mode.
	ErrAirGapped = errors.New("outbound companion traffic is blocked in air-gapped mode")
	// ErrNotConfigured reports that no Companion Cloud endpoint is configured.
	ErrNotConfigured = errors.New("companion cloud endpoint is not configured")
	// ErrNotAuthenticated reports missing Companion Cloud session credentials.
	ErrNotAuthenticated = errors.New("companion cloud session is not authenticated")
	// ErrVaultLocked reports that the E2EE master key has not been unlocked on this device.
	ErrVaultLocked = errors.New("companion E2EE vault is locked; unlock with your 24-word recovery phrase")
	// ErrVaultNotFound reports that no initialized local or cloud E2EE vault header was found to unlock.
	ErrVaultNotFound = errors.New("companion E2EE vault not found; generate a recovery phrase or provide an existing vault ID")
	// ErrSecretStorageUnavailable reports missing secretbox key configuration for sealing local credentials.
	ErrSecretStorageUnavailable = errors.New("local secret encryption box is unavailable")
	// ErrInvalidConfig reports invalid Companion configuration input.
	ErrInvalidConfig = errors.New("invalid companion configuration")
	// ErrSecretScanBlocked reports that sync was hard-blocked by the mandatory secret scanner.
	ErrSecretScanBlocked = errors.New("sync blocked because secret scanner detected credentials")
	// ErrGardenBlocked reports that Public Garden build/publish was hard-blocked by the secret scanner.
	ErrGardenBlocked = errors.New("public garden blocked because secret scanner detected credentials")
	// ErrEntitlementRequired reports that a paid cloud feature requires an active entitlement.
	ErrEntitlementRequired = errors.New("active companion entitlement is required for this cloud feature")
	// ErrConflictNotFound reports a missing conflict ID for the caller.
	ErrConflictNotFound = errors.New("companion sync conflict not found")
	// ErrSnapshotNotFound reports a missing cloud or local snapshot ID.
	ErrSnapshotNotFound = errors.New("companion snapshot not found")
	// ErrGardenNotFound reports a missing Public Garden deployment slug.
	ErrGardenNotFound = errors.New("companion public garden deployment not found")
	// ErrCommitConflict reports a server-side 409 COMMIT_CONFLICT response.
	ErrCommitConflict = errors.New("companion commit conflict")
	// ErrVerifyTagMismatch reports that a supplied 24-word phrase does not match the vault header.
	ErrVerifyTagMismatch = errors.New("recovery phrase does not match this vault")
	// ErrCloudUpstream reports an unexpected non-2xx Companion Cloud HTTP response.
	ErrCloudUpstream = errors.New("companion cloud request failed")
)

// SecretScanError carries redacted findings without leaking secret values.
type SecretScanError struct {
	Cause    error
	Findings []wikisync.SecretFinding
}

// Error implements error.
func (e *SecretScanError) Error() string {
	return fmt.Sprintf("%s (%d finding(s))", e.Cause.Error(), len(e.Findings))
}

// Unwrap allows errors.Is matching against ErrSecretScanBlocked or ErrGardenBlocked.
func (e *SecretScanError) Unwrap() error {
	return e.Cause
}

// AirGapChecker reports whether Air-Gapped zero-egress mode is active for a
// tenant/account (or globally when tenantID and accountID are empty).
type AirGapChecker func(ctx context.Context, tenantID, accountID string) bool

// ClientState is the persisted domain representation of companion_client_state.
type ClientState struct {
	TenantID                   string
	AccountID                  string
	EndpointURL                string
	Mode                       string
	VaultID                    string
	DeviceID                   string
	DeviceName                 string
	SyncEnabled                bool
	RelayEnabled               bool
	AirGapped                  bool
	AuthTokenSealed            []byte
	MasterKeySealed            []byte
	RecoverySalt               []byte
	RecoveryWrappedMasterKey   []byte
	RecoveryVerifyTag          string
	EntitlementTokenSealed     []byte
	CustomEntitlementPublicKey string
	RelayURL                   string
	RelayStaticPublicKey       string
	RelaySPKIPins              []string
	LastHeadCommitID           string
	LastServerSeq              int64
	VectorClock                map[string]int64
	LastSyncedAt               *time.Time
	LastSyncError              string
	CreatedAt                  time.Time
	UpdatedAt                  time.Time
}

// RelayNodeSpec describes an active Companion Relay node injected into Mobile Gateway.
type RelayNodeSpec struct {
	TenantID        string
	AccountID       string
	URL             string
	StaticPublicKey string
	SPKIPins        []string
	AuthToken       string
}

// SyncTarget identifies one tenant/account eligible for background auto-sync.
type SyncTarget struct {
	TenantID  string
	AccountID string
}

// SyncConflictRecord is one lossless concurrent sync conflict stored locally.
type SyncConflictRecord struct {
	ID             string     `json:"id"`
	TenantID       string     `json:"tenant_id"`
	AccountID      string     `json:"account_id"`
	SourcePath     string     `json:"source_path"`
	ConflictPath   string     `json:"conflict_path"`
	LocalCommitID  string     `json:"local_commit_id"`
	RemoteCommitID string     `json:"remote_commit_id"`
	RemoteDeviceID string     `json:"remote_device_id"`
	LocalContent   string     `json:"local_content"`
	RemoteContent  string     `json:"remote_content"`
	Status         string     `json:"status"`
	ResolvedAt     *time.Time `json:"resolved_at,omitempty"`
	CreatedAt      time.Time  `json:"created_at"`
}

// LocalSnapshotRecord represents a local recovery snapshot stored in PostgreSQL.
type LocalSnapshotRecord struct {
	ID             string    `json:"id"`
	TenantID       string    `json:"tenant_id"`
	AccountID      string    `json:"account_id"`
	Kind           string    `json:"kind"`
	SourceCommitID string    `json:"source_commit_id"`
	TargetCommitID string    `json:"target_commit_id"`
	Summary        string    `json:"summary"`
	FileCount      int       `json:"file_count"`
	TotalBytes     int64     `json:"total_bytes"`
	ManifestJSON   []byte    `json:"-"`
	PayloadZstd    []byte    `json:"-"`
	CreatedAt      time.Time `json:"created_at"`
}

// GardenDeploymentRecord tracks one hosted Public Garden deployment.
type GardenDeploymentRecord struct {
	Slug               string    `json:"slug"`
	TenantID           string    `json:"tenant_id"`
	AccountID          string    `json:"account_id"`
	Title              string    `json:"title"`
	PublicURL          string    `json:"public_url"`
	CustomDomain       string    `json:"custom_domain"`
	CustomDomainStatus string    `json:"custom_domain_status"`
	VerificationToken  string    `json:"verification_token"`
	PageCount          int       `json:"page_count"`
	BundleSHA256       string    `json:"bundle_sha256"`
	Status             string    `json:"status"`
	PublishedAt        time.Time `json:"published_at"`
	UpdatedAt          time.Time `json:"updated_at"`
}

// StatusView summarizes the complete Companion state for an authenticated Human.
type StatusView struct {
	Mode                       string                                `json:"mode"`
	EndpointURL                string                                `json:"endpoint_url"`
	VaultID                    string                                `json:"vault_id"`
	DeviceID                   string                                `json:"device_id"`
	DeviceName                 string                                `json:"device_name"`
	Configured                 bool                                  `json:"configured"`
	Authenticated              bool                                  `json:"authenticated"`
	VaultUnlocked              bool                                  `json:"vault_unlocked"`
	SyncEnabled                bool                                  `json:"sync_enabled"`
	RelayEnabled               bool                                  `json:"relay_enabled"`
	AirGapped                  bool                                  `json:"air_gapped"`
	AirGappedByEnv             bool                                  `json:"air_gapped_by_env"`
	CustomEntitlementPublicKey string                                `json:"custom_entitlement_public_key"`
	LastHeadCommitID           string                                `json:"last_head_commit_id"`
	LastServerSeq              int64                                 `json:"last_server_seq"`
	LastSyncedAt               *time.Time                            `json:"last_synced_at,omitempty"`
	LastSyncError              string                                `json:"last_sync_error"`
	OpenConflictCount          int                                   `json:"open_conflict_count"`
	Entitlement                companioncrypto.EntitlementEvaluation `json:"entitlement"`
	Relay                      RelayStatusView                       `json:"relay"`
	Gardens                    []GardenDeploymentRecord              `json:"gardens"`
}

// RelayStatusView summarizes Companion Relay configuration and runtime connectivity.
type RelayStatusView struct {
	Enabled         bool     `json:"enabled"`
	AirGapped       bool     `json:"air_gapped"`
	RelayURL        string   `json:"relay_url"`
	StaticPublicKey string   `json:"static_public_key"`
	SPKIPins        []string `json:"spki_pins"`
}

// UpdateConfigInput carries partial updates for Companion settings.
type UpdateConfigInput struct {
	EndpointURL                *string
	Mode                       *string
	DeviceName                 *string
	SyncEnabled                *bool
	RelayEnabled               *bool
	AirGapped                  *bool
	CustomEntitlementPublicKey *string
}

// AuthInput carries credentials for Companion Cloud register or login.
type AuthInput struct {
	Action   string // "register" | "login"
	Email    string
	Password string
}

// RecoveryPhraseInput configures or unlocks the E2EE vault key envelope.
type RecoveryPhraseInput struct {
	Action   string // "generate" | "unlock"
	Mnemonic string
	VaultID  string
}

// RecoveryPhraseResult returns vault initialization status and (once only, on
// generate) the newly created 24-word BIP-39 recovery phrase.
type RecoveryPhraseResult struct {
	VaultID   string `json:"vault_id"`
	Unlocked  bool   `json:"unlocked"`
	Mnemonic  string `json:"mnemonic,omitempty"`
	VerifyTag string `json:"verify_tag"`
}

// SyncResult summarizes one completed incremental E2EE sync cycle.
type SyncResult struct {
	CommitID         string    `json:"commit_id"`
	ServerSeq        int64     `json:"server_seq"`
	UploadedBlobs    int       `json:"uploaded_blobs"`
	ReusedBlobs      int       `json:"reused_blobs"`
	SyncedFiles      int       `json:"synced_files"`
	ConflictsCreated int       `json:"conflicts_created"`
	SyncedAt         time.Time `json:"synced_at"`
}

// SnapshotSummary unifies cloud Time Machine snapshots and local protection snapshots.
type SnapshotSummary struct {
	ID             string    `json:"id"`
	Source         string    `json:"source"` // "cloud" | "local"
	Kind           string    `json:"kind"`   // "sync" | "rollback" | "pre_rollback" | "manual" | "sync_checkpoint"
	CommitID       string    `json:"commit_id"`
	ServerSeq      int64     `json:"server_seq"`
	DeviceID       string    `json:"device_id"`
	FileCount      int       `json:"file_count"`
	TotalBytes     int64     `json:"total_bytes"`
	Summary        string    `json:"summary"`
	CreatedAt      time.Time `json:"created_at"`
	TargetCommitID string    `json:"target_commit_id,omitempty"`
}

// RollbackResult summarizes a completed Time Machine rollback and its safety snapshot.
type RollbackResult struct {
	PreRollbackSnapshotID string    `json:"pre_rollback_snapshot_id"`
	RestoredSnapshotID    string    `json:"restored_snapshot_id"`
	NewCommitID           string    `json:"new_commit_id"`
	RestoredFiles         int       `json:"restored_files"`
	RolledBackAt          time.Time `json:"rolled_back_at"`
}

// GardenPageSource supplies one candidate Personal Wiki page to the Public Garden builder.
type GardenPageSource struct {
	DocumentID      string
	PageKey         string
	Title           string
	Collection      string
	UpdatedAt       string
	Markdown        string
	PublishApproved bool
}

// GardenPublishInput configures a local static export or hosted Public Garden publish.
type GardenPublishInput struct {
	Slug        string
	Title       string
	Description string
	LocalOnly   bool
	Pages       []GardenPageSource
}

// GardenStaticFile is one file inside the generated zero-CDN Public Garden bundle.
type GardenStaticFile struct {
	Path        string `json:"path"`
	ContentType string `json:"content_type"`
	Content     []byte `json:"-"`
	SHA256      string `json:"sha256"`
}

// GardenStaticBundle is the deterministic, zero-CDN, strict-CSP static site output.
type GardenStaticBundle struct {
	Slug         string             `json:"slug"`
	Title        string             `json:"title"`
	Description  string             `json:"description"`
	PageCount    int                `json:"page_count"`
	BundleSHA256 string             `json:"bundle_sha256"`
	CSPPolicy    string             `json:"csp_policy"`
	Files        []GardenStaticFile `json:"files"`
}

// GardenPublishResult describes a completed local export or Companion Cloud publish.
type GardenPublishResult struct {
	Slug         string             `json:"slug"`
	Title        string             `json:"title"`
	LocalOnly    bool               `json:"local_only"`
	PublicURL    string             `json:"public_url"`
	PageCount    int                `json:"page_count"`
	BundleSHA256 string             `json:"bundle_sha256"`
	CSPPolicy    string             `json:"csp_policy"`
	PublishedAt  time.Time          `json:"published_at"`
	Files        []GardenStaticFile `json:"-"`
}

// CustomDomainResult reports custom-domain binding or verification state.
type CustomDomainResult struct {
	Slug              string `json:"slug"`
	Domain            string `json:"domain"`
	Status            string `json:"status"`
	TXTRecordHost     string `json:"txt_record_host,omitempty"`
	VerificationToken string `json:"verification_token"`
	CNAMETarget       string `json:"cname_target"`
}
