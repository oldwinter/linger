package opscanvas

import (
	"context"
	"errors"
	"strings"
	"time"
)

// ZoneWikiRefKind identifies the kind of authorized read-only knowledge
// reference shared inside a Project Context Zone.
type ZoneWikiRefKind string

const (
	// ZoneWikiRefKindDocument references an authorized same-tenant TeamHub Document.
	ZoneWikiRefKindDocument ZoneWikiRefKind = "document"
	// ZoneWikiRefKindWikiPage references a Sponsor-owned Personal Wiki page key.
	ZoneWikiRefKindWikiPage ZoneWikiRefKind = "wiki_page"
)

// ZoneMemberKind identifies an entity class eligible for Project Context Zone membership.
type ZoneMemberKind string

const (
	// ZoneMemberKindRoom identifies a collaboration Room or Side Chat member.
	ZoneMemberKindRoom ZoneMemberKind = "room"
	// ZoneMemberKindAgent identifies an Agent member.
	ZoneMemberKindAgent ZoneMemberKind = "agent"
)

// Hard safety limits for Project Context Zones and Mobile Outline payloads.
const (
	MaxProjectZonesPerTenant           = 200
	MaxProjectZonesPerAccount          = 50
	MaxArchivedZonesRetained           = 200
	MaxArchivedZonesRetainedPerAccount = 50
	MaxZoneTitleRunes                  = 120
	MaxZoneSharedWikiRefs              = 50
	MaxZoneMemberRooms                 = 200
	MaxZoneMemberAgents                = 200
	MaxZoneWikiPageKeyRunes            = 512
	MaxZoneExcerptRunes                = 950
	MaxZoneRenderedContextRunes        = 12000
	MaxZoneMountedSlots                = 50
	MaxMobileOutlineApprovals          = 50
	MaxMobileOutlineZones              = 50
	MaxMobileOutlineItemsPerZone       = 25
	MaxMobileOutlineActiveItems        = 50
)

// Project Context Zone sentinel errors mapped to stable TeamHub HTTP error codes.
var (
	ErrZoneNotFound      = errors.New("project context zone not found")
	ErrZoneArchived      = errors.New("project context zone is archived and cannot be modified")
	ErrZonePaused        = errors.New("project context zone is paused")
	ErrZoneLimitExceeded = errors.New("active project context zone limit exceeded")
	ErrWikiRefNotFound   = errors.New("referenced shared wiki or document was not found or is not authorized")
)

// ValidZoneWikiRefKind reports whether kind is a supported shared Wiki ref kind.
func ValidZoneWikiRefKind(kind ZoneWikiRefKind) bool {
	switch kind {
	case ZoneWikiRefKindDocument, ZoneWikiRefKindWikiPage:
		return true
	default:
		return false
	}
}

// ValidZoneMemberKind reports whether kind is a supported Project Context Zone member kind.
func ValidZoneMemberKind(kind ZoneMemberKind) bool {
	switch kind {
	case ZoneMemberKindRoom, ZoneMemberKindAgent:
		return true
	default:
		return false
	}
}

// ZoneWikiRefInput specifies one shared Wiki/Document reference supplied by a caller.
type ZoneWikiRefInput struct {
	Kind        ZoneWikiRefKind
	DocumentID  string
	WikiPageKey string
}

// ZoneWikiRef is a validated, same-tenant authorized read-only Wiki/Document reference.
type ZoneWikiRef struct {
	RefID       string          `json:"refId"`
	Kind        ZoneWikiRefKind `json:"kind"`
	DocumentID  string          `json:"documentId,omitempty"`
	WikiPageKey string          `json:"wikiPageKey,omitempty"`
	Title       string          `json:"title"`
	ReadOnly    bool            `json:"readOnly"`
}

// ProjectZone represents an owner-scoped Project Context Zone on the Ops Canvas.
type ProjectZone struct {
	ZoneID           string        `json:"zoneId"`
	TenantID         string        `json:"-"`
	AccountID        string        `json:"-"`
	HumanActorID     string        `json:"-"`
	OperationID      string        `json:"operationId,omitempty"`
	Title            string        `json:"title"`
	Color            string        `json:"color,omitempty"`
	SharedWikiRefs   []ZoneWikiRef `json:"sharedWikiRefs"`
	MemberRoomIDs    []string      `json:"memberRoomIds"`
	MemberAgentIDs   []string      `json:"memberAgentIds"`
	Paused           bool          `json:"paused"`
	PausedAt         *time.Time    `json:"pausedAt,omitempty"`
	LastPausedAt     *time.Time    `json:"-"`
	PauseEpoch       uint64        `json:"-"`
	ArchivedAt       *time.Time    `json:"archivedAt,omitempty"`
	MountedSlotCount int           `json:"mountedSlotCount"`
	CreatedAt        time.Time     `json:"createdAt"`
	UpdatedAt        time.Time     `json:"updatedAt"`
}

// IsArchived reports whether the zone has been archived.
func (z ProjectZone) IsArchived() bool {
	return z.ArchivedAt != nil
}

// CreateProjectZoneInput is the validated request to create a Project Context Zone.
type CreateProjectZoneInput struct {
	OperationID    string
	Title          string
	Color          string
	SharedWikiRefs []ZoneWikiRefInput
	MemberRoomIDs  []string
	MemberAgentIDs []string
}

// ProjectZoneCreateResult reports a newly created or idempotently replayed zone.
type ProjectZoneCreateResult struct {
	Zone             ProjectZone
	IdempotentReplay bool
}

// UpdateProjectZoneInput holds partial PATCH updates for an active Project Context Zone.
type UpdateProjectZoneInput struct {
	Title          *string
	Color          *string
	SharedWikiRefs *[]ZoneWikiRefInput
	MemberRoomIDs  *[]string
	MemberAgentIDs *[]string
}

// DeleteProjectZoneResult reports zone deletion and immediate revocation counts.
type DeleteProjectZoneResult struct {
	ZoneID             string
	Deleted            bool
	RevokedMemberCount int
	RevokedSlotCount   int
}

// ZoneMemberMutationInput identifies a Room or Agent dragged into or out of a zone.
type ZoneMemberMutationInput struct {
	Kind ZoneMemberKind
	ID   string
}

// ZoneMemberMutationResult reports the updated zone and mount/revoke slot counts.
type ZoneMemberMutationResult struct {
	Zone            ProjectZone
	Changed         bool
	MountedRefCount int
	RevokedRefCount int
}

// ProjectZonePauseResult reports zone pause state and honest halted/untouched counts.
type ProjectZonePauseResult struct {
	Zone                         ProjectZone
	PausedHandoffWireCount       int
	CancelledPendingHandoffCount int
	PausedRoutineCount           int
	UntouchedRunningCount        int
}

// ProjectZoneResumeResult reports zone resume state and eligible automation counts.
type ProjectZoneResumeResult struct {
	Zone                    ProjectZone
	ResumedHandoffWireCount int
	ResumedRoutineCount     int
}

// ProjectZoneArchiveResult reports non-destructive archival and context revocation counts.
type ProjectZoneArchiveResult struct {
	Zone                ProjectZone
	Archived            bool
	RevokedMemberCount  int
	RevokedSlotCount    int
	PreservedRoomCount  int
	PreservedAgentCount int
}

// MountedContextSlot is one live read-only context slot mounted onto a Room or Agent
// from an active non-archived Project Context Zone.
type MountedContextSlot struct {
	SlotID          string          `json:"slotId"`
	ZoneID          string          `json:"zoneId"`
	ZoneTitle       string          `json:"zoneTitle"`
	RefID           string          `json:"refId"`
	Kind            ZoneWikiRefKind `json:"kind"`
	DocumentID      string          `json:"documentId,omitempty"`
	WikiPageKey     string          `json:"wikiPageKey,omitempty"`
	Title           string          `json:"title"`
	ProvenanceLabel string          `json:"provenanceLabel"`
	Excerpt         string          `json:"excerpt,omitempty"`
	ReadOnly        bool            `json:"readOnly"`
}

// MountedContextResult holds all live read-only Project Context Zone slots
// currently mounted on a Room or Agent. Removing the member or archiving/deleting
// the zone immediately returns empty MountedSlots and zero-byte RenderedContextBlock.
type MountedContextResult struct {
	TargetKind           ZoneMemberKind       `json:"targetKind"`
	TargetID             string               `json:"targetId"`
	ActiveZoneIDs        []string             `json:"activeZoneIds"`
	MountedSlots         []MountedContextSlot `json:"mountedSlots"`
	RenderedContextBlock string               `json:"renderedContextBlock"`
	RenderedByteCount    int                  `json:"renderedByteCount"`
}

// ZoneWikiRefContent holds live authorized title and text content for a zone ref.
type ZoneWikiRefContent struct {
	Ref     ZoneWikiRef
	Content string
}

// ZoneContextResolver authorizes shared Wiki/Document references against the
// caller's Tenant and loads live read-only excerpts for dynamic context assembly.
type ZoneContextResolver interface {
	AuthorizeWikiRef(ctx context.Context, scope Scope, ref ZoneWikiRefInput) (ZoneWikiRef, error)
	LoadAuthorizedWikiRefContent(ctx context.Context, scope Scope, ref ZoneWikiRef) (ZoneWikiRefContent, bool, error)
}

func canonicalZoneWikiPageKey(raw string) string {
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	trimmed = strings.Trim(trimmed, "/")
	if trimmed == "" || trimmed == ".md" || strings.HasSuffix(trimmed, "/.md") {
		return ""
	}
	if !strings.HasSuffix(trimmed, ".md") {
		trimmed += ".md"
	}
	return trimmed
}

func effectiveZoneRefsPerMember(refCount int) int {
	if refCount <= 0 {
		return 0
	}
	if refCount > MaxZoneMountedSlots {
		return MaxZoneMountedSlots
	}
	return refCount
}

func computeZoneMountedSlotCount(z ProjectZone) int {
	if z.ArchivedAt != nil {
		return 0
	}
	return (len(z.MemberRoomIDs) + len(z.MemberAgentIDs)) * effectiveZoneRefsPerMember(len(z.SharedWikiRefs))
}
