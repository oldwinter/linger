// Package trustnet implements LingerX's C-side End-to-End Encrypted Trusted Person
// A2A Network: one-time invite/QR mutual consent, instant trust revocation,
// Noise_XK and mutually-authenticated XChaCha20-Poly1305 peer envelopes, title-free
// schedule availability negotiation, controlled E2EE file transfers, task status
// sync, mandatory local owner approval gates with payload-hash binding, strictly
// isolated ephemeral group assistant contexts, and Air-Gap/Network Activity guards.
package trustnet

import (
	"errors"
	"time"
)

const (
	// MaxFileTransferBytes caps a single E2EE controlled peer file transfer (10 MiB).
	MaxFileTransferBytes = 10 << 20
	// DefaultInviteTTL is the default validity window for one-time trust invites.
	DefaultInviteTTL = 15 * time.Minute
	// MaxInviteTTL is the maximum allowed validity window for one-time invites.
	MaxInviteTTL = 24 * time.Hour
	// DefaultGroupTTL is the default lifetime for ephemeral isolated group contexts.
	DefaultGroupTTL = 72 * time.Hour
	// IsolationModeStrictEphemeral is the sole permitted isolation mode for group contexts.
	IsolationModeStrictEphemeral = "strict_ephemeral"
)

// Peer lifecycle states across bidirectional trust consent and revocation.
const (
	PeerStatusPendingLocalConsent  = "pending_local_consent"
	PeerStatusPendingRemoteConsent = "pending_remote_consent"
	PeerStatusActive               = "active"
	PeerStatusRevoked              = "revoked"
)

// Explicit consent states recorded independently for local and remote owners.
const (
	ConsentPending  = "pending"
	ConsentApproved = "approved"
	ConsentRejected = "rejected"
)

// Single-use trust invitation states.
const (
	InviteStatusPending = "pending"
	InviteStatusClaimed = "claimed"
	InviteStatusRevoked = "revoked"
	InviteStatusExpired = "expired"
)

// Supported lightweight end-to-end encrypted A2A protocol kinds.
const (
	ProtocolScheduleAvailability = "schedule_availability"
	ProtocolFileTransfer         = "file_transfer"
	ProtocolTaskSync             = "task_sync"
	ProtocolTrustConsentAck      = "trust_consent_ack"
	ProtocolTrustConsentReject   = "trust_consent_reject"
)

// TrustConsentReceiptPayload is the mutually-authenticated E2EE control envelope
// sent over Companion Cloud when an inviter approves or rejects a claimed peer.
type TrustConsentReceiptPayload struct {
	Decision    string `json:"decision"`
	PeerHostID  string `json:"peer_host_id"`
	RespondedAt string `json:"responded_at"`
}

// Exchange direction markers relative to the local owner.
const (
	DirectionOutbound = "outbound"
	DirectionInbound  = "inbound"
)

// Exchange lifecycle states across the local owner privacy gate and relay delivery.
const (
	ExchangeStatusPendingOwnerApproval  = "pending_owner_approval"
	ExchangeStatusApprovedAndSent       = "approved_and_sent"
	ExchangeStatusRejectedByOwner       = "rejected_by_owner"
	ExchangeStatusBlockedAirgap         = "blocked_airgap"
	ExchangeStatusReceivedPendingAccept = "received_pending_accept"
	ExchangeStatusAccepted              = "accepted"
	ExchangeStatusRejected              = "rejected"
)

// Ephemeral isolated group context lifecycle states.
const (
	GroupStatusActive = "active"
	GroupStatusClosed = "closed"
)

// Sentinel errors returned by Trusted Person A2A Network operations.
var (
	ErrInvalidInput            = errors.New("invalid trust network input")
	ErrNotFound                = errors.New("trust network resource not found")
	ErrConflict                = errors.New("trust network conflict")
	ErrInviteExpired           = errors.New("trust invitation has expired")
	ErrInviteUsed              = errors.New("trust invitation has already been claimed")
	ErrInviteRevoked           = errors.New("trust invitation has been revoked")
	ErrPeerNotActive           = errors.New("peer has not completed mutual explicit trust consent")
	ErrPeerRevoked             = errors.New("peer trust has been revoked")
	ErrPayloadHashMismatch     = errors.New("approved payload digest does not match staged disclosure")
	ErrAirGapped               = errors.New("outbound trust A2A traffic is blocked while Air-Gapped mode or enterprise policy blocks relay egress")
	ErrSecretScanBlocked       = errors.New("transfer blocked because potential credentials or private keys were detected")
	ErrGroupClosed             = errors.New("isolated group context is closed or expired")
	ErrGroupIsolationViolation = errors.New("group assistant context violated strict ephemeral isolation invariants")
	ErrDecryptFailed           = errors.New("failed to authenticate or decrypt peer E2EE envelope")
	ErrSecretBoxUnavailable    = errors.New("local secret encryption box is unavailable")
	ErrCloudUpstream           = errors.New("companion cloud peer relay request failed")
	ErrPayloadTooLarge         = errors.New("file transfer exceeds 10 MiB limit")
	ErrCalendarTitleLeak       = errors.New("schedule availability payload must contain free time windows only without calendar titles or details")
)

// LocalIdentity holds the owner's static X25519 peer identity for a tenant.
type LocalIdentity struct {
	TenantID             string
	AccountID            string
	HostID               string
	PublicKeyB64         string
	PrivateKeySealed     []byte
	DisplayName          string
	RequireOwnerApproval bool
	CreatedAt            time.Time
	UpdatedAt            time.Time
}

// LocalIdentityView is the public/safe representation of a LocalIdentity.
type LocalIdentityView struct {
	HostID               string
	PublicKey            string
	SafetyFingerprint    string
	DisplayName          string
	RequireOwnerApproval bool
}

// StatusView summarizes the user's Trusted Person A2A network state.
type StatusView struct {
	Identity             LocalIdentityView
	AirGapped            bool
	CompanionConfigured  bool
	RelayURL             string
	ActivePeerCount      int
	PendingConsentCount  int
	PendingApprovalCount int
	ActiveGroupCount     int
}

// InviteRecord represents one single-use trust invitation.
type InviteRecord struct {
	ID                  string
	TenantID            string
	AccountID           string
	InviteCodeHash      string
	Label               string
	RelayURL            string
	CreatorHostID       string
	CreatorPublicKeyB64 string
	Status              string
	ClaimedByPeerID     string
	InviteCode          string // Populated only on CreateInvite response.
	QRURI               string // Populated only on CreateInvite response.
	ExpiresAt           time.Time
	CreatedAt           time.Time
	UpdatedAt           time.Time
}

// PeerRecord represents a bidirectional trust relationship with another person's Another Me.
type PeerRecord struct {
	ID                   string
	TenantID             string
	AccountID            string
	PeerHostID           string
	PeerPublicKeyB64     string
	DisplayName          string
	SafetyFingerprint    string
	RelayURL             string
	Status               string
	LocalConsent         string
	RemoteConsent        string
	RequireOwnerApproval bool
	InviteID             string
	ClaimEnvelopeB64     string // Returned on RedeemInvite for offline/direct handoff.
	EstablishedAt        *time.Time
	RevokedAt            *time.Time
	CreatedAt            time.Time
	UpdatedAt            time.Time
}

// ExchangeRecord represents one outbound or inbound E2EE A2A protocol message.
type ExchangeRecord struct {
	OriginRoomID      string
	ID                string
	TenantID          string
	AccountID         string
	PeerID            string
	GroupContextID    string
	Direction         string
	Protocol          string
	Status            string
	DisclosureSummary string
	PayloadSHA256     string
	PayloadSealed     []byte
	WireEnvelopeB64   string
	RemoteEnvelopeID  string
	FileName          string
	FileSizeBytes     int64
	FileSHA256        string
	PayloadPreview    map[string]any
	ApprovedAt        *time.Time
	DecidedAt         *time.Time
	CreatedAt         time.Time
	UpdatedAt         time.Time
}

// GroupContextRecord represents a strictly isolated ephemeral multi-person group assistant context.
type GroupContextRecord struct {
	ID                      string
	TenantID                string
	AccountID               string
	Title                   string
	Purpose                 string
	MemberPeerIDs           []string
	IsolationMode           string
	AllowPersonalMemory     bool
	AllowLocalVault         bool
	AllowPersonalConnectors bool
	Status                  string
	ExpiresAt               *time.Time
	ClosedAt                *time.Time
	CreatedAt               time.Time
	UpdatedAt               time.Time
}

// GroupMessageRecord is one message stored strictly inside an ephemeral group context.
type GroupMessageRecord struct {
	ID             string
	GroupContextID string
	TenantID       string
	AccountID      string
	SenderLabel    string
	SenderPeerID   string
	Body           string
	CreatedAt      time.Time
}

// FreeTimeSlot represents one title-free available time window.
type FreeTimeSlot struct {
	StartAt    time.Time `json:"start_at"`
	EndAt      time.Time `json:"end_at"`
	Preference string    `json:"preference"`
}

// BusyInterval represents a local private calendar busy block used as input to
// ComputeFreeWindowsFromBusyIntervals; Title is intentionally omitted from wire output.
type BusyInterval struct {
	StartAt time.Time
	EndAt   time.Time
}

// ScheduleAvailabilityPayload is the title-free wire schema for schedule negotiation.
type ScheduleAvailabilityPayload struct {
	RequestID       string         `json:"request_id"`
	Timezone        string         `json:"timezone"`
	DurationMinutes int            `json:"duration_minutes"`
	Decision        string         `json:"decision"`
	FreeSlots       []FreeTimeSlot `json:"free_slots"`
}

// FileTransferPayload is the controlled E2EE file transfer wire schema.
type FileTransferPayload struct {
	FileName      string `json:"file_name"`
	MediaType     string `json:"media_type"`
	SizeBytes     int64  `json:"size_bytes"`
	FileSHA256    string `json:"file_sha256"`
	ContentBase64 string `json:"content_base64"`
	Note          string `json:"note,omitempty"`
}

// TaskSyncPayload is the lightweight collaborative item status sync wire schema.
type TaskSyncPayload struct {
	CollabItemID   string     `json:"collab_item_id"`
	Title          string     `json:"title"`
	Status         string     `json:"status"`
	OwnerSide      string     `json:"owner_side"`
	Revision       int64      `json:"revision"`
	DueAt          *time.Time `json:"due_at,omitempty"`
	CheckpointNote string     `json:"checkpoint_note,omitempty"`
}

// SyncResult reports counts from polling Companion Cloud peer relay.
type SyncResult struct {
	ClaimedInvites    int
	ReceivedEnvelopes int
	SyncedAt          time.Time
}
