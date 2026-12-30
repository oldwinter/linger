package state

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
)

// Built-in section identifiers aligned with Web's sidebar-organization contract.
const (
	SectionIDRunning = "running"
	SectionIDPinned  = "pinned"
	SectionIDAll     = "all"
)

// RoomSectionKind categorizes a rendered section in the mobile Rooms list.
type RoomSectionKind string

const (
	SectionKindRunning RoomSectionKind = "running"
	SectionKindPinned  RoomSectionKind = "pinned"
	SectionKindCustom  RoomSectionKind = "custom"
	SectionKindAll     RoomSectionKind = "all"
)

// Sentinel errors returned by custom section validation and mutations.
var (
	ErrSectionNameEmpty     = errors.New("section name cannot be empty")
	ErrSectionNameDuplicate = errors.New("section name already exists")
	ErrSectionLimitReached  = errors.New("custom section limit reached")
	ErrSectionNotFound      = errors.New("section not found")
)

// RoomSectionSummary aggregates unread and active work counts for a section's
// collapsed header badges.
type RoomSectionSummary struct {
	UnreadCount        int64
	RunningTaskCount   int
	ActiveWorkCount    int
	HasMentions        bool
	HasWaitingApproval bool
}

// RoomSection describes one ordered, optionally collapsible section of Rooms.
type RoomSection struct {
	ID              string
	Kind            RoomSectionKind
	CustomSectionID string
	Name            string
	Rooms           []api.RoomListItem
	Collapsed       bool
	ShowHeader      bool
	Summary         RoomSectionSummary
}

// RoomSectionBuildParams configures BuildRoomSections.
type RoomSectionBuildParams struct {
	Rooms              []api.RoomListItem
	Organization       config.RoomSidebarOrganization
	WorkingRoomIDs     map[string]bool
	RunningTasksByRoom map[string][]api.TenantRunningTask
	IsFiltered         bool
	FilterRunningOnly  bool
}

// MoveRoomParams describes shifting a Room one slot up or down within its section.
type MoveRoomParams struct {
	RoomID                string
	SectionKind           RoomSectionKind
	CustomSectionID       string
	SectionRoomIDs        []string
	AllVisibleUnpinnedIDs []string
	Direction             string // "up" | "down"
}

func roomActivityTime(rm api.RoomListItem) time.Time {
	best := rm.UpdatedAt
	if rm.LatestMessage != nil && rm.LatestMessage.CreatedAt.After(best) {
		best = rm.LatestMessage.CreatedAt
	}
	if best.IsZero() {
		return rm.CreatedAt
	}
	return best
}

func roomLessByActivity(a, b api.RoomListItem) bool {
	ta := roomActivityTime(a)
	tb := roomActivityTime(b)
	return ta.After(tb)
}

func roomLessByPinnedOrder(a, b api.RoomListItem, pinnedIndex map[string]int) bool {
	la, oka := pinnedIndex[a.ID]
	lb, okb := pinnedIndex[b.ID]
	if oka && okb {
		if la != lb {
			return la < lb
		}
		return roomLessByActivity(a, b)
	}
	// Newly pinned rooms not yet recorded in pinned_order surface at the top
	// for immediate visual confirmation (matches Web PR #350).
	if !oka && okb {
		return true
	}
	if oka && !okb {
		return false
	}
	if a.PinnedAt != nil && b.PinnedAt != nil && !a.PinnedAt.Equal(*b.PinnedAt) {
		return a.PinnedAt.After(*b.PinnedAt)
	}
	return roomLessByActivity(a, b)
}

func roomLessByManualOrder(a, b api.RoomListItem, manualIndex map[string]int) bool {
	la, oka := manualIndex[a.ID]
	lb, okb := manualIndex[b.ID]
	if oka && okb {
		if la != lb {
			return la < lb
		}
		return roomLessByActivity(a, b)
	}
	// Ordered rooms keep their locked slots; newly appearing rooms append cleanly.
	if oka {
		return true
	}
	if okb {
		return false
	}
	return roomLessByActivity(a, b)
}

func hasWaitingApprovalTask(tasks []api.TenantRunningTask) bool {
	for _, task := range tasks {
		if task.IsWaitingForApproval() {
			return true
		}
	}
	return false
}

func roomLessByRunningPriority(
	a, b api.RoomListItem,
	activeSet map[string]bool,
	tasksByRoom map[string][]api.TenantRunningTask,
	fallback func(x, y api.RoomListItem) bool,
) bool {
	aRun := activeSet[a.ID]
	bRun := activeSet[b.ID]
	if aRun != bRun {
		return aRun
	}
	if aRun {
		aTasks := tasksByRoom[a.ID]
		bTasks := tasksByRoom[b.ID]
		aWait := hasWaitingApprovalTask(aTasks)
		bWait := hasWaitingApprovalTask(bTasks)
		if aWait != bWait {
			return aWait
		}
		if len(aTasks) != len(bTasks) {
			return len(aTasks) > len(bTasks)
		}
	}
	return fallback(a, b)
}

// PartitionArchivedRooms splits non-thread rooms into active and archived slices,
// sorting archived rooms newest archived_at first (falling back to updated_at, then ID).
func PartitionArchivedRooms(rooms []api.RoomListItem) (active []api.RoomListItem, archived []api.RoomListItem) {
	for _, rm := range rooms {
		if rm.Kind == "thread" {
			continue
		}
		if rm.ArchivedAt != nil {
			archived = append(archived, rm)
		} else {
			active = append(active, rm)
		}
	}
	sort.SliceStable(archived, func(i, j int) bool {
		ai, aj := archived[i].UpdatedAt, archived[j].UpdatedAt
		if archived[i].ArchivedAt != nil {
			ai = *archived[i].ArchivedAt
		}
		if archived[j].ArchivedAt != nil {
			aj = *archived[j].ArchivedAt
		}
		if !ai.Equal(aj) {
			return ai.After(aj)
		}
		return archived[i].ID < archived[j].ID
	})
	return active, archived
}

// SummarizeRoomSection aggregates unread counts and active/running background
// task counts across rooms in a section (deduplicating tasks shared across rooms).
func SummarizeRoomSection(
	rooms []api.RoomListItem,
	workingRoomIDs map[string]bool,
	runningTasksByRoom map[string][]api.TenantRunningTask,
) RoomSectionSummary {
	var summary RoomSectionSummary
	seenTaskIDs := make(map[string]struct{})
	activeWithoutTasks := 0

	for _, rm := range rooms {
		if rm.UnreadMentionCount > 0 {
			summary.HasMentions = true
		}
		unread := rm.UnreadMessageCount
		if rm.UnreadMentionCount > unread {
			unread = rm.UnreadMentionCount
		}
		if unread > 0 {
			summary.UnreadCount += unread
		}
		tasks := runningTasksByRoom[rm.ID]
		for _, task := range tasks {
			tid := strings.TrimSpace(task.TaskID)
			if tid != "" {
				seenTaskIDs[tid] = struct{}{}
			}
			if task.IsWaitingForApproval() {
				summary.HasWaitingApproval = true
			}
		}
		if len(tasks) == 0 && workingRoomIDs[rm.ID] {
			activeWithoutTasks++
		}
	}

	summary.RunningTaskCount = len(seenTaskIDs)
	summary.ActiveWorkCount = len(seenTaskIDs) + activeWithoutTasks
	return summary
}

// BuildRoomSections organizes visible Rooms into ordered, collapsible sections
// according to sort_mode, pinned_order, manual_order, custom_sections, and active filters.
func BuildRoomSections(params RoomSectionBuildParams) []RoomSection {
	org := config.NormalizeRoomSidebarOrganization(params.Organization)

	activeSet := make(map[string]bool, len(params.WorkingRoomIDs)+len(params.RunningTasksByRoom))
	for rid, working := range params.WorkingRoomIDs {
		if working {
			activeSet[rid] = true
		}
	}
	for rid, tasks := range params.RunningTasksByRoom {
		if len(tasks) > 0 {
			activeSet[rid] = true
		}
	}

	pinnedIndex := make(map[string]int, len(org.PinnedOrder))
	for i, id := range org.PinnedOrder {
		pinnedIndex[id] = i
	}
	manualIndex := make(map[string]int, len(org.ManualOrder))
	for i, id := range org.ManualOrder {
		manualIndex[id] = i
	}

	customSectionByRoom := make(map[string]string)
	customBuckets := make(map[string][]api.RoomListItem, len(org.CustomSections))
	for _, sec := range org.CustomSections {
		customBuckets[sec.ID] = nil
		for _, rid := range sec.RoomIDs {
			if _, exists := customSectionByRoom[rid]; !exists {
				customSectionByRoom[rid] = sec.ID
			}
		}
	}

	var runningPromoted []api.RoomListItem
	var pinnedRooms []api.RoomListItem
	var defaultRooms []api.RoomListItem

	promoteRunningTop := org.SortMode == config.RoomSortModeRunningFirst && !params.FilterRunningOnly

	for _, rm := range params.Rooms {
		if rm.Kind == "thread" || rm.ArchivedAt != nil {
			continue
		}
		if promoteRunningTop && activeSet[rm.ID] {
			runningPromoted = append(runningPromoted, rm)
			continue
		}
		if rm.PinnedAt != nil {
			pinnedRooms = append(pinnedRooms, rm)
			continue
		}
		if secID, ok := customSectionByRoom[rm.ID]; ok {
			customBuckets[secID] = append(customBuckets[secID], rm)
			continue
		}
		defaultRooms = append(defaultRooms, rm)
	}

	// Sort each bucket according to active sort_mode.
	sort.SliceStable(runningPromoted, func(i, j int) bool {
		return roomLessByRunningPriority(runningPromoted[i], runningPromoted[j], activeSet, params.RunningTasksByRoom, func(a, b api.RoomListItem) bool {
			ap, bp := a.PinnedAt != nil, b.PinnedAt != nil
			if ap != bp {
				return ap
			}
			return roomLessByActivity(a, b)
		})
	})

	sort.SliceStable(pinnedRooms, func(i, j int) bool {
		pinnedCmp := func(a, b api.RoomListItem) bool {
			return roomLessByPinnedOrder(a, b, pinnedIndex)
		}
		if org.SortMode == config.RoomSortModeRunningFirst {
			return roomLessByRunningPriority(pinnedRooms[i], pinnedRooms[j], activeSet, params.RunningTasksByRoom, pinnedCmp)
		}
		return pinnedCmp(pinnedRooms[i], pinnedRooms[j])
	})

	sort.SliceStable(defaultRooms, func(i, j int) bool {
		switch org.SortMode {
		case config.RoomSortModeManual:
			return roomLessByManualOrder(defaultRooms[i], defaultRooms[j], manualIndex)
		case config.RoomSortModeRunningFirst:
			return roomLessByRunningPriority(defaultRooms[i], defaultRooms[j], activeSet, params.RunningTasksByRoom, roomLessByActivity)
		default:
			return roomLessByActivity(defaultRooms[i], defaultRooms[j])
		}
	})

	makeSection := func(id string, kind RoomSectionKind, customID, name string, sectionRooms []api.RoomListItem, showHeader bool) RoomSection {
		collapsed := false
		if !params.IsFiltered {
			collapsed = org.CollapsedSections[id]
		}
		return RoomSection{
			ID:              id,
			Kind:            kind,
			CustomSectionID: customID,
			Name:            name,
			Rooms:           sectionRooms,
			Collapsed:       collapsed,
			ShowHeader:      showHeader,
			Summary:         SummarizeRoomSection(sectionRooms, params.WorkingRoomIDs, params.RunningTasksByRoom),
		}
	}

	var sections []RoomSection
	if len(runningPromoted) > 0 {
		sections = append(sections, makeSection(SectionIDRunning, SectionKindRunning, "", "", runningPromoted, true))
	}
	if len(pinnedRooms) > 0 {
		sections = append(sections, makeSection(SectionIDPinned, SectionKindPinned, "", "", pinnedRooms, true))
	}

	for _, sec := range org.CustomSections {
		bucket := customBuckets[sec.ID]
		if params.IsFiltered && len(bucket) == 0 {
			continue
		}
		roomIdx := make(map[string]int, len(sec.RoomIDs))
		for i, rid := range sec.RoomIDs {
			roomIdx[rid] = i
		}
		sort.SliceStable(bucket, func(i, j int) bool {
			manualCmp := func(a, b api.RoomListItem) bool {
				ia, oka := roomIdx[a.ID]
				ib, okb := roomIdx[b.ID]
				if oka && okb && ia != ib {
					return ia < ib
				}
				if oka != okb {
					return oka
				}
				return roomLessByActivity(a, b)
			}
			if org.SortMode == config.RoomSortModeRunningFirst {
				return roomLessByRunningPriority(bucket[i], bucket[j], activeSet, params.RunningTasksByRoom, manualCmp)
			}
			return manualCmp(bucket[i], bucket[j])
		})
		sections = append(sections, makeSection(config.CustomSectionKey(sec.ID), SectionKindCustom, sec.ID, sec.Name, bucket, true))
	}

	hasOtherSectionsAbove := len(sections) > 0
	if len(defaultRooms) > 0 {
		sections = append(sections, makeSection(SectionIDAll, SectionKindAll, "", "", defaultRooms, hasOtherSectionsAbove))
	}

	return sections
}

// FindRoomCustomSectionID returns the custom section ID currently containing roomID, or "".
func FindRoomCustomSectionID(org config.RoomSidebarOrganization, roomID string) string {
	rid := strings.TrimSpace(roomID)
	if rid == "" {
		return ""
	}
	for _, sec := range org.CustomSections {
		for _, id := range sec.RoomIDs {
			if id == rid {
				return sec.ID
			}
		}
	}
	return ""
}

// HasDuplicateCustomSectionName reports whether another custom section already
// uses rawName (case-insensitive after trim/truncation).
func HasDuplicateCustomSectionName(org config.RoomSidebarOrganization, rawName, ignoreSectionID string) bool {
	candidate := strings.ToLower(config.TruncateRoomSectionName(rawName))
	if candidate == "" {
		return false
	}
	ignoreID := strings.TrimSpace(ignoreSectionID)
	for _, sec := range org.CustomSections {
		if ignoreID != "" && sec.ID == ignoreID {
			continue
		}
		if strings.ToLower(config.TruncateRoomSectionName(sec.Name)) == candidate {
			return true
		}
	}
	return false
}

// SetRoomSortMode switches the sort mode. When entering manual mode with an
// empty manual_order, it seeds manual_order from currentUnpinnedOrder so rooms
// stay in place until the user explicitly reorders them.
func SetRoomSortMode(
	org config.RoomSidebarOrganization,
	mode config.RoomSidebarSortMode,
	currentUnpinnedOrder []string,
) config.RoomSidebarOrganization {
	next := config.CloneRoomSidebarOrganization(org)
	if !config.IsValidRoomSidebarSortMode(mode) {
		mode = config.RoomSortModeDefault
	}
	next.SortMode = mode
	if mode == config.RoomSortModeManual && len(next.ManualOrder) == 0 && len(currentUnpinnedOrder) > 0 {
		next.ManualOrder = append([]string{}, currentUnpinnedOrder...)
	}
	return config.NormalizeRoomSidebarOrganization(next)
}

// ToggleRoomSectionCollapsed flips the collapsed state for sectionID.
func ToggleRoomSectionCollapsed(org config.RoomSidebarOrganization, sectionID string) config.RoomSidebarOrganization {
	id := strings.TrimSpace(sectionID)
	if id == "" {
		return config.NormalizeRoomSidebarOrganization(org)
	}
	next := config.CloneRoomSidebarOrganization(org)
	if next.CollapsedSections[id] {
		delete(next.CollapsedSections, id)
	} else {
		next.CollapsedSections[id] = true
	}
	return config.NormalizeRoomSidebarOrganization(next)
}

func generateCustomSectionID() string {
	var buf [4]byte
	if _, err := rand.Read(buf[:]); err == nil {
		return fmt.Sprintf("sec_%x_%s", time.Now().UnixMilli(), hex.EncodeToString(buf[:]))
	}
	return fmt.Sprintf("sec_%d", time.Now().UnixNano())
}

// CreateRoomCustomSection creates a new custom section (optionally moving
// initialRoomID into it) after validating name, uniqueness, and max-section cap.
func CreateRoomCustomSection(
	org config.RoomSidebarOrganization,
	rawName, sectionID, initialRoomID string,
) (config.RoomSidebarOrganization, config.RoomCustomSection, error) {
	next := config.CloneRoomSidebarOrganization(org)
	name := config.TruncateRoomSectionName(rawName)
	if name == "" {
		return next, config.RoomCustomSection{}, ErrSectionNameEmpty
	}
	if len(next.CustomSections) >= config.MaxRoomCustomSections {
		return next, config.RoomCustomSection{}, ErrSectionLimitReached
	}
	if HasDuplicateCustomSectionName(next, name, "") {
		return next, config.RoomCustomSection{}, ErrSectionNameDuplicate
	}
	id := strings.TrimSpace(sectionID)
	if id == "" {
		id = generateCustomSectionID()
	}
	initRoom := strings.TrimSpace(initialRoomID)
	if initRoom != "" {
		for i := range next.CustomSections {
			next.CustomSections[i].RoomIDs = removeString(next.CustomSections[i].RoomIDs, initRoom)
		}
	}
	sec := config.RoomCustomSection{
		ID:      id,
		Name:    name,
		RoomIDs: []string{},
	}
	if initRoom != "" {
		sec.RoomIDs = []string{initRoom}
	}
	next.CustomSections = append(next.CustomSections, sec)
	norm := config.NormalizeRoomSidebarOrganization(next)
	for _, s := range norm.CustomSections {
		if s.ID == id {
			return norm, s, nil
		}
	}
	return norm, sec, nil
}

// RenameRoomCustomSection updates a custom section's display name.
func RenameRoomCustomSection(
	org config.RoomSidebarOrganization,
	sectionID, rawName string,
) (config.RoomSidebarOrganization, error) {
	next := config.CloneRoomSidebarOrganization(org)
	id := strings.TrimSpace(sectionID)
	name := config.TruncateRoomSectionName(rawName)
	if name == "" {
		return next, ErrSectionNameEmpty
	}
	found := false
	for _, sec := range next.CustomSections {
		if sec.ID == id {
			found = true
			break
		}
	}
	if !found {
		return next, ErrSectionNotFound
	}
	if HasDuplicateCustomSectionName(next, name, id) {
		return next, ErrSectionNameDuplicate
	}
	for i := range next.CustomSections {
		if next.CustomSections[i].ID == id {
			next.CustomSections[i].Name = name
			break
		}
	}
	return config.NormalizeRoomSidebarOrganization(next), nil
}

// DeleteRoomCustomSection removes a custom section and releases its rooms back
// to the default section without deleting any room or message.
func DeleteRoomCustomSection(org config.RoomSidebarOrganization, sectionID string) config.RoomSidebarOrganization {
	id := strings.TrimSpace(sectionID)
	next := config.CloneRoomSidebarOrganization(org)
	if id == "" {
		return next
	}
	kept := make([]config.RoomCustomSection, 0, len(next.CustomSections))
	for _, sec := range next.CustomSections {
		if sec.ID != id {
			kept = append(kept, sec)
		}
	}
	next.CustomSections = kept
	delete(next.CollapsedSections, config.CustomSectionKey(id))
	return config.NormalizeRoomSidebarOrganization(next)
}

// AssignRoomToCustomSection assigns roomID to targetSectionID (auto-expanding
// the target section), or removes roomID from all custom sections when targetSectionID is "".
func AssignRoomToCustomSection(
	org config.RoomSidebarOrganization,
	roomID, targetSectionID string,
) config.RoomSidebarOrganization {
	rid := strings.TrimSpace(roomID)
	if rid == "" {
		return config.NormalizeRoomSidebarOrganization(org)
	}
	targetID := strings.TrimSpace(targetSectionID)
	next := config.CloneRoomSidebarOrganization(org)
	if targetID != "" {
		exists := false
		for _, sec := range next.CustomSections {
			if sec.ID == targetID {
				exists = true
				break
			}
		}
		if !exists {
			return next
		}
	}
	for i := range next.CustomSections {
		next.CustomSections[i].RoomIDs = removeString(next.CustomSections[i].RoomIDs, rid)
		if targetID != "" && next.CustomSections[i].ID == targetID {
			next.CustomSections[i].RoomIDs = append(next.CustomSections[i].RoomIDs, rid)
		}
	}
	if targetID != "" {
		delete(next.CollapsedSections, config.CustomSectionKey(targetID))
	}
	return config.NormalizeRoomSidebarOrganization(next)
}

// ApplyRoomPinChange keeps pinned_order tidy when a room is pinned or unpinned.
func ApplyRoomPinChange(org config.RoomSidebarOrganization, roomID string, pinned bool) config.RoomSidebarOrganization {
	rid := strings.TrimSpace(roomID)
	if rid == "" {
		return config.NormalizeRoomSidebarOrganization(org)
	}
	next := config.CloneRoomSidebarOrganization(org)
	next.PinnedOrder = removeString(next.PinnedOrder, rid)
	if pinned && len(next.PinnedOrder) > 0 {
		next.PinnedOrder = append([]string{rid}, next.PinnedOrder...)
	}
	return config.NormalizeRoomSidebarOrganization(next)
}

// MoveRoomInSection shifts a room one position up or down within its current section.
func MoveRoomInSection(
	org config.RoomSidebarOrganization,
	params MoveRoomParams,
) (config.RoomSidebarOrganization, bool) {
	next := config.CloneRoomSidebarOrganization(org)
	rid := strings.TrimSpace(params.RoomID)
	if rid == "" {
		return next, false
	}
	idx := -1
	for i, id := range params.SectionRoomIDs {
		if id == rid {
			idx = i
			break
		}
	}
	if idx == -1 {
		return next, false
	}
	targetIdx := idx - 1
	pos := "before"
	if params.Direction == "down" {
		targetIdx = idx + 1
		pos = "after"
	}
	if targetIdx < 0 || targetIdx >= len(params.SectionRoomIDs) {
		return next, false
	}
	targetID := params.SectionRoomIDs[targetIdx]
	if targetID == "" || targetID == rid {
		return next, false
	}

	switch params.SectionKind {
	case SectionKindPinned:
		base := mergeOrderWithVisible(next.PinnedOrder, params.SectionRoomIDs)
		next.PinnedOrder = moveInStringSlice(base, rid, targetID, pos)
		switched := next.SortMode == config.RoomSortModeRunningFirst
		if switched {
			next.SortMode = config.RoomSortModeManual
			if len(next.ManualOrder) == 0 && len(params.AllVisibleUnpinnedIDs) > 0 {
				next.ManualOrder = append([]string{}, params.AllVisibleUnpinnedIDs...)
			}
		}
		return config.NormalizeRoomSidebarOrganization(next), switched

	case SectionKindCustom:
		secID := strings.TrimSpace(params.CustomSectionID)
		for i := range next.CustomSections {
			if next.CustomSections[i].ID == secID {
				base := mergeOrderWithVisible(next.CustomSections[i].RoomIDs, params.SectionRoomIDs)
				next.CustomSections[i].RoomIDs = moveInStringSlice(base, rid, targetID, pos)
				delete(next.CollapsedSections, config.CustomSectionKey(secID))
				switched := next.SortMode == config.RoomSortModeRunningFirst
				if switched {
					next.SortMode = config.RoomSortModeManual
					if len(next.ManualOrder) == 0 && len(params.AllVisibleUnpinnedIDs) > 0 {
						next.ManualOrder = append([]string{}, params.AllVisibleUnpinnedIDs...)
					}
				}
				return config.NormalizeRoomSidebarOrganization(next), switched
			}
		}
		return next, false

	default:
		// Reordering in the default ("all") or running section updates manual_order
		// and ensures sort_mode is "manual".
		next = AssignRoomToCustomSection(next, rid, "")
		visible := params.AllVisibleUnpinnedIDs
		if len(visible) == 0 {
			visible = params.SectionRoomIDs
		}
		base := mergeOrderWithVisible(next.ManualOrder, visible)
		next.ManualOrder = moveInStringSlice(base, rid, targetID, pos)
		switched := next.SortMode != config.RoomSortModeManual
		next.SortMode = config.RoomSortModeManual
		return config.NormalizeRoomSidebarOrganization(next), switched
	}
}

func removeString(items []string, target string) []string {
	out := make([]string, 0, len(items))
	for _, it := range items {
		if it != target {
			out = append(out, it)
		}
	}
	return out
}

func mergeOrderWithVisible(stored, visible []string) []string {
	visSet := make(map[string]struct{}, len(visible))
	out := make([]string, 0, len(visible)+len(stored))
	for _, id := range visible {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		if _, dup := visSet[id]; dup {
			continue
		}
		visSet[id] = struct{}{}
		out = append(out, id)
	}
	for _, id := range stored {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		if _, dup := visSet[id]; dup {
			continue
		}
		visSet[id] = struct{}{}
		out = append(out, id)
	}
	return out
}

func moveInStringSlice(items []string, sourceID, targetID, position string) []string {
	if sourceID == targetID {
		return append([]string{}, items...)
	}
	without := removeString(items, sourceID)
	targetIdx := -1
	for i, id := range without {
		if id == targetID {
			targetIdx = i
			break
		}
	}
	if targetIdx == -1 {
		return append([]string{}, items...)
	}
	insertIdx := targetIdx
	if position == "after" {
		insertIdx = targetIdx + 1
	}
	out := make([]string, 0, len(without)+1)
	out = append(out, without[:insertIdx]...)
	out = append(out, sourceID)
	out = append(out, without[insertIdx:]...)
	return out
}

// --- AppStore persistence & reactive mutation methods ---

func (s *AppStore) roomOrgScopeKeyLocked() string {
	hostID := ""
	accountID := ""
	if ah, ok := s.cfg.ActiveHost(); ok {
		hostID = strings.TrimSpace(ah.ID)
		accountID = strings.TrimSpace(ah.AccountID)
	}
	if s.identity != nil && strings.TrimSpace(s.identity.Account.ID) != "" &&
		(hostID == "" || s.identityHostID == hostID) {
		accountID = strings.TrimSpace(s.identity.Account.ID)
	}
	if hostID == "" {
		return config.RoomOrganizationScopeKey("", "")
	}
	if accountID == "" {
		return ""
	}
	return config.RoomOrganizationScopeKey(hostID, accountID)
}

func (s *AppStore) authorizedRoomOrgScopeKeyLocked() (string, error) {
	if s.biometricLocked || s.phase == PhaseExpired {
		return "", errors.New("state: room organization requires an unlocked active workspace")
	}
	if s.cfg == nil {
		return "", errors.New("state: room organization requires a workspace")
	}
	ah, hasHost := s.cfg.ActiveHost()
	if !hasHost {
		if s.identityHostID != "" || len(s.cfg.Hosts()) > 0 {
			return "", errors.New("state: room organization requires an active workspace")
		}
		// No-host demo mode only: preserve unscoped sidebar organization when no host exists.
		return config.RoomOrganizationScopeKey("", ""), nil
	}
	session := s.outboxSessionLocked()
	if s.workspaceGen == 0 || session.Generation == 0 || session.Generation != s.workspaceGen ||
		session.Scope == "" || session.Scope != s.workspaceScope ||
		session.hostID != ah.ID || s.identityHostID != ah.ID {
		return "", errors.New("state: room organization requires an active verified workspace")
	}
	if !session.Verified && !s.cfg.CanResumeWorkspace(ah, s.workspaceKey) {
		return "", errors.New("state: room organization requires a verified workspace lease")
	}
	primary := s.roomOrgScopeKeyLocked()
	if primary == "" {
		return "", errors.New("state: room organization requires a verified workspace")
	}
	return primary, nil
}

func (s *AppStore) loadRoomOrganizationLocked() config.RoomSidebarOrganization {
	primary, err := s.authorizedRoomOrgScopeKeyLocked()
	if err != nil || primary == "" {
		return config.DefaultRoomSidebarOrganization()
	}
	if org, ok := s.cfg.RoomSidebarOrganization(primary); ok {
		return org
	}
	return config.DefaultRoomSidebarOrganization()
}

// RoomOrganization returns a deep copy of the active host/account's Room sidebar organization.
func (s *AppStore) RoomOrganization() config.RoomSidebarOrganization {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.loadRoomOrganizationLocked()
}

func (s *AppStore) mutateRoomOrganization(fn func(cur config.RoomSidebarOrganization) (config.RoomSidebarOrganization, error)) error {
	s.mu.Lock()
	primary, err := s.authorizedRoomOrgScopeKeyLocked()
	if err != nil {
		s.mu.Unlock()
		return err
	}
	cur := s.loadRoomOrganizationLocked()
	next, err := fn(cur)
	if err != nil {
		s.mu.Unlock()
		return err
	}
	saveErr := s.cfg.SetRoomSidebarOrganizationInMemory(primary, next)
	if saveErr == nil {
		s.noteLocalRoomOrgMutationLocked()
	}
	s.mu.Unlock()
	if saveErr != nil {
		return saveErr
	}
	if flushErr := s.cfg.FlushPrefs(); flushErr != nil {
		return flushErr
	}
	s.notify()
	return nil
}

// SetRoomOrganization replaces and persists the active host/account's Room organization.
func (s *AppStore) SetRoomOrganization(org config.RoomSidebarOrganization) error {
	return s.mutateRoomOrganization(func(_ config.RoomSidebarOrganization) (config.RoomSidebarOrganization, error) {
		return config.NormalizeRoomSidebarOrganization(org), nil
	})
}

// SetRoomSortMode switches the Room list sort mode and persists it.
func (s *AppStore) SetRoomSortMode(mode config.RoomSidebarSortMode, currentUnpinnedOrder []string) error {
	return s.mutateRoomOrganization(func(cur config.RoomSidebarOrganization) (config.RoomSidebarOrganization, error) {
		return SetRoomSortMode(cur, mode, currentUnpinnedOrder), nil
	})
}

// ToggleRoomSectionCollapsed toggles the collapsed state of sectionID and persists it.
func (s *AppStore) ToggleRoomSectionCollapsed(sectionID string) error {
	return s.mutateRoomOrganization(func(cur config.RoomSidebarOrganization) (config.RoomSidebarOrganization, error) {
		return ToggleRoomSectionCollapsed(cur, sectionID), nil
	})
}

// CreateRoomCustomSection creates a new custom section (optionally moving initialRoomID into it).
func (s *AppStore) CreateRoomCustomSection(name, initialRoomID string) (config.RoomCustomSection, error) {
	var created config.RoomCustomSection
	err := s.mutateRoomOrganization(func(cur config.RoomSidebarOrganization) (config.RoomSidebarOrganization, error) {
		next, sec, err := CreateRoomCustomSection(cur, name, "", initialRoomID)
		if err != nil {
			return cur, err
		}
		created = sec
		return next, nil
	})
	return created, err
}

// RenameRoomCustomSection renames sectionID and persists the change.
func (s *AppStore) RenameRoomCustomSection(sectionID, name string) error {
	return s.mutateRoomOrganization(func(cur config.RoomSidebarOrganization) (config.RoomSidebarOrganization, error) {
		return RenameRoomCustomSection(cur, sectionID, name)
	})
}

// DeleteRoomCustomSection removes sectionID, releasing its rooms back to the default list.
func (s *AppStore) DeleteRoomCustomSection(sectionID string) error {
	return s.mutateRoomOrganization(func(cur config.RoomSidebarOrganization) (config.RoomSidebarOrganization, error) {
		return DeleteRoomCustomSection(cur, sectionID), nil
	})
}

// AssignRoomToCustomSection moves roomID into targetSectionID (or removes it when targetSectionID == "").
func (s *AppStore) AssignRoomToCustomSection(roomID, targetSectionID string) error {
	return s.mutateRoomOrganization(func(cur config.RoomSidebarOrganization) (config.RoomSidebarOrganization, error) {
		return AssignRoomToCustomSection(cur, roomID, targetSectionID), nil
	})
}

// MoveRoomInSection shifts a room one slot up or down within its section and persists the new order.
func (s *AppStore) MoveRoomInSection(params MoveRoomParams) (bool, error) {
	var switched bool
	err := s.mutateRoomOrganization(func(cur config.RoomSidebarOrganization) (config.RoomSidebarOrganization, error) {
		next, sw := MoveRoomInSection(cur, params)
		switched = sw
		return next, nil
	})
	return switched, err
}
