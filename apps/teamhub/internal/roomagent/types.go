package roomagent

import (
	"context"
	"errors"
	"fmt"
	"time"
)

// AgentManagement is the cross-process boundary through which TeamHub wakes
// Agent Service after it commits a change to an Agent registration row.
type AgentManagement interface {
	NotifyAgentRegistrationChanged(ctx context.Context, agentID string) error
}

type LocalAgentRuntimeStatus struct {
	ObservedAt       time.Time
	ConnectionStatus string
	AgentID          string
	ComputerID       string
	DisplayName      string
	ComputerStatus   string
	RuntimeType      string
	Status           string
	Version          string
	ErrorCode        string
	Message          string
}

type RuntimeContextRef struct {
	Kind       string
	AgentID    string
	RoomID     string
	TaskID     string
	DocumentID string
}

type RuntimeContextTarget struct {
	TenantID   string
	ContextKey string
	Ref        RuntimeContextRef
}

type RuntimeHistoryReadOptions struct {
	Cursor *string
	Limit  *int
}

// RuntimeHistory is one page of sanitized native Runtime history.
type RuntimeHistory struct {
	Status         string
	ProviderKind   string
	Reason         string
	Instructions   *RuntimeHistoryInstructions
	Records        []RuntimeHistoryRecord
	PreviousCursor string
}

// RuntimeHistoryInstructions carries sanitized system and developer instruction
// blocks extracted from the Agent Runtime's native history.
type RuntimeHistoryInstructions struct {
	Status string
	Source string
	Reason string
	Blocks []RuntimeHistoryInstructionBlock
}

// RuntimeHistoryInstructionBlock is one sanitized instruction entry captured
// from a native Runtime history record.
type RuntimeHistoryInstructionBlock struct {
	RecordOrdinal  int
	RecordType     string
	Field          string
	ContentOrdinal *int
	Timestamp      *time.Time
	Text           string
}

type RuntimeHistoryRecord struct {
	Ordinal        int
	Timestamp      *time.Time
	TurnID         string
	Category       string
	NativeType     string
	ToolCallID     string
	ToolName       string
	Role           string
	Phase          string
	NativeRecord   map[string]any
	RedactedFields []RuntimeHistoryRedactedField
}

type RuntimeHistoryRedactedField struct {
	Path      string
	Reason    string
	ByteCount *int64
}

var (
	ErrLocalComputerNotFound           = errors.New("Local Computer was not found")
	ErrLocalComputerHasAgents          = errors.New("Local Computer still has assigned Agents")
	ErrLocalComputerBusy               = errors.New("Local Computer still has active Operations")
	ErrLocalSkillCapabilityUnavailable = errors.New("Local Computer does not support local Skill scanning")
	// ErrLocalRuntimeUnavailable reports that the target Runtime is currently unavailable on an otherwise capable Local Computer.
	ErrLocalRuntimeUnavailable = errors.New("Local Computer Runtime is currently unavailable")
	// ErrLocalSkillPackageFailed reports a Computer-rejected local Skill packaging request.
	ErrLocalSkillPackageFailed = errors.New("Local Computer rejected local Skill packaging")
	// ErrLocalSkillNotFound reports a local Skill missing from the Computer's allowed runtime directories.
	ErrLocalSkillNotFound = errors.New("Local Skill was not found on the Local Computer")
	// ErrLocalSkillPackageTooLarge reports a local Skill archive exceeding the import size limit.
	ErrLocalSkillPackageTooLarge     = errors.New("Local Skill archive exceeds the import size limit")
	ErrLocalComputerOffline          = errors.New("Local Computer is offline")
	ErrLocalBrowserUnsupported       = errors.New("Local Computer does not support browser connection")
	ErrLocalBrowserConnectionFailed  = errors.New("Local Computer browser connection failed")
	ErrLocalBrowserConnectionTimeout = errors.New("Local Computer did not answer the browser connection command")
)

// LocalComputerManagement is TeamHub's seam for Local Computer commands that
// need the connected Computer; TeamHub lists and enrolls Computers itself.
type LocalComputerManagement interface {
	RemoveLocalComputer(ctx context.Context, tenantID, ownerActorID, computerID string) error
	ScanLocalSkills(ctx context.Context, command LocalSkillScanCommand) (LocalSkillScan, error)
	PackageLocalSkill(ctx context.Context, command LocalSkillPackageCommand) (LocalSkillPackageArchive, error)
	ConnectLocalBrowser(ctx context.Context, command LocalBrowserConnectionCommand) (LocalBrowserConnectionStatus, error)
	LocalComputerPermissions(ctx context.Context, command LocalComputerPermissionCommand) (LocalComputerPermissionStatus, error)
	ActOnLocalModels(ctx context.Context, command LocalModelActionCommand) (*LocalModelActionRefusal, error)
}

// LocalBrowserConnectionAction selects how a browser connection command changes the Computer.
type LocalBrowserConnectionAction string

// LocalBrowserConnectionAction values select the browser connection operation.
const (
	LocalBrowserConnectionStatusAction LocalBrowserConnectionAction = "status"
	LocalBrowserConnectionConfigure    LocalBrowserConnectionAction = "configure"
	LocalBrowserConnectionDisconnect   LocalBrowserConnectionAction = "disconnect"
	// LocalBrowserConnectionSkip records that the owner chose to skip connecting
	// everyday Chrome and use the built-in local browser.
	LocalBrowserConnectionSkip          LocalBrowserConnectionAction = "skip"
	LocalBrowserConnectionStartPairing  LocalBrowserConnectionAction = "start_pairing"
	LocalBrowserConnectionCancelPairing LocalBrowserConnectionAction = "cancel_pairing"
)

// LocalBrowserConnectionCommand reads or changes which browser the owner's Agents drive.
// ExtensionToken is set only for configure; it must never be logged or persisted.
type LocalBrowserConnectionCommand struct {
	TenantID, OwnerActorID, ComputerID string
	Action                             LocalBrowserConnectionAction
	Profile, ExtensionToken            string
}

// LocalBrowserConnectionError is a Computer-reported failure with its stable
// code, such as a rejected token or a missing extension. It is also
// ErrLocalBrowserConnectionFailed.
type LocalBrowserConnectionError struct{ Code string }

func (e *LocalBrowserConnectionError) Error() string {
	return ErrLocalBrowserConnectionFailed.Error() + ": " + e.Code
}

func (e *LocalBrowserConnectionError) Is(target error) bool {
	return target == ErrLocalBrowserConnectionFailed
}

// LocalBrowserPairingState is the asynchronous Chrome extension pairing state
// reported by a Local Computer.
type LocalBrowserPairingState struct {
	State, RequestID, Code, ErrorCode, Message string
	ExpiresAt                                  *time.Time
}

// LocalBrowserConnectionStatus is the Computer-reported browser state without any token.
type LocalBrowserConnectionStatus struct {
	Mode, State, Platform, Browser, Extension, Profile, Message string
	ConfiguredAt, VerifiedAt                                    *time.Time
	PairingSupported, ExtensionInstalled, FileAccessAllowed     *bool
	Pairing                                                     *LocalBrowserPairingState
}

type LocalSkillScanCommand struct {
	TenantID, OwnerActorID, ComputerID string
	CommandID, ScanID, RuntimeType     string
	ExpiresAt                          time.Time
}

type LocalSkillCandidate struct {
	NativeSource                                   *string `json:"native_source,omitempty"`
	NativeEnabled                                  *bool   `json:"native_enabled,omitempty"`
	CandidateRef, Name, Description, PackageSHA256 string
	FileCount                                      int
	SizeBytes                                      int64
	Normalizations, RiskFlags                      []string
	Importability, ErrorCode, ErrorDetail          string
	ManifestExcerpt                                string
}

type LocalSkillScan struct {
	ScanID, ComputerID, RuntimeType string
	ExpiresAt                       time.Time
	Items                           []LocalSkillCandidate
}

// LocalSkillPackageCommand requests a validated ZIP archive of one whitelisted
// local Runtime Skill directory from an owned Local Computer.
type LocalSkillPackageCommand struct {
	TenantID, OwnerActorID, ComputerID string
	CommandID, RuntimeType, SkillName  string
	ExpectedPackageSHA256              string
	ExpiresAt                          time.Time
}

// LocalSkillPackageArchive carries the validated ZIP bytes and canonical
// metadata returned by a Local Computer for import into TeamHub.
type LocalSkillPackageArchive struct {
	ComputerID, RuntimeType, SkillName string
	Description, PackageSHA256         string
	FileCount                          int
	SizeBytes                          int64
	RiskFlags                          []string
	ArchiveZIPBase64                   string
}

// LocalSkillGatewayError carries a structured error code returned by Agent
// Management for a local Skill command that is neither an offline Computer nor
// an outdated-Daemon capability mismatch.
type LocalSkillGatewayError struct {
	Status int
	Code   string
}

// Error formats the local Skill gateway error using only its status and code.
func (e *LocalSkillGatewayError) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("Local Skill gateway returned HTTP %d (%s)", e.Status, e.Code)
	}
	return fmt.Sprintf("Local Skill gateway returned HTTP %d", e.Status)
}

// LocalSkillPackageError carries a Computer-reported local Skill packaging
// error code and message. It matches ErrLocalSkillPackageFailed via errors.Is.
type LocalSkillPackageError struct {
	Status  int
	Code    string
	Message string
}

// Error formats the local Skill packaging error.
func (e *LocalSkillPackageError) Error() string {
	if e.Message != "" {
		return e.Code + ": " + e.Message
	}
	return ErrLocalSkillPackageFailed.Error() + ": " + e.Code
}

// Is allows callers to match LocalSkillPackageError against ErrLocalSkillPackageFailed.
func (e *LocalSkillPackageError) Is(target error) bool {
	return target == ErrLocalSkillPackageFailed
}

// RunManagement is TeamHub's outbound cancellation seam over the same Agent Service adapter.
type RunManagement interface {
	CancelRun(ctx context.Context, command RunCancelCommand) (RunCancelResult, error)
}

type RunCancelCommand struct {
	RequestID string
	RunID     string
	AgentID   string
	RoomID    string
}

type RunCancelResult struct {
	RunID  string
	Status string
}
