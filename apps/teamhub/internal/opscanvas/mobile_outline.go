package opscanvas

import (
	"fmt"
	"sort"
	"strings"
	"time"
)

// MobileOutlineSectionKey names the fixed strict priority order of sections in
// the lightweight Mobile Outline response.
type MobileOutlineSectionKey string

// MobileOutlineSectionKey values define the fixed top-to-bottom priority order
// of sections emitted in GET /ops-canvas/mobile-outline.
const (
	MobileOutlineSectionNeedsYouApprovals MobileOutlineSectionKey = "needs_you_approvals"
	MobileOutlineSectionZones             MobileOutlineSectionKey = "zones"
	MobileOutlineSectionActiveItems       MobileOutlineSectionKey = "active_items"
)

// MobileOutlineApprovalKind classifies a red-light Needs-You item at the top of
// the Mobile Outline.
type MobileOutlineApprovalKind string

// MobileOutlineApprovalKind values classify prioritized red-light Needs-You items.
const (
	MobileOutlineApprovalKindApproval        MobileOutlineApprovalKind = "approval"
	MobileOutlineApprovalKindHandoffApproval MobileOutlineApprovalKind = "handoff_approval"
	MobileOutlineApprovalKindTerminalAlert   MobileOutlineApprovalKind = "terminal_alert"
)

// MobileOutlineApprovalItem is one strictly redacted red-light pending approval
// or blocked alert prioritized at the top of the mobile outline.
type MobileOutlineApprovalItem struct {
	NodeID      string                    `json:"nodeId"`
	Kind        MobileOutlineApprovalKind `json:"kind"`
	Title       string                    `json:"title"`
	Summary     string                    `json:"summary"`
	ApprovalID  string                    `json:"approvalId,omitempty"`
	WireID      string                    `json:"wireId,omitempty"`
	OperationID string                    `json:"operationId,omitempty"`
	RoomID      string                    `json:"roomId,omitempty"`
	TaskID      string                    `json:"taskId,omitempty"`
	AgentID     string                    `json:"agentId,omitempty"`
	ZoneID      string                    `json:"zoneId,omitempty"`
	UpdatedAt   time.Time                 `json:"updatedAt"`
}

// MobileOutlineItem is one compact, strictly redacted entity card inside a zone
// or in the ungrouped active items list.
type MobileOutlineItem struct {
	NodeID    string     `json:"nodeId"`
	Kind      NodeKind   `json:"kind"`
	Title     string     `json:"title"`
	Status    NodeStatus `json:"status"`
	Summary   string     `json:"summary"`
	RoomID    string     `json:"roomId,omitempty"`
	TaskID    string     `json:"taskId,omitempty"`
	AgentID   string     `json:"agentId,omitempty"`
	UpdatedAt time.Time  `json:"updatedAt"`
}

// MobileOutlineZoneGroup is one Project Context Zone card with counts and
// bounded active member items.
type MobileOutlineZoneGroup struct {
	ZoneID             string              `json:"zoneId"`
	Title              string              `json:"title"`
	Color              string              `json:"color,omitempty"`
	Paused             bool                `json:"paused"`
	SharedWikiRefCount int                 `json:"sharedWikiRefCount"`
	MemberRoomCount    int                 `json:"memberRoomCount"`
	MemberAgentCount   int                 `json:"memberAgentCount"`
	RedLightCount      int                 `json:"redLightCount"`
	ActiveMemberCount  int                 `json:"activeMemberCount"`
	Items              []MobileOutlineItem `json:"items"`
}

// MobileOutlineCounts summarizes total counts and whether any list was bounded.
type MobileOutlineCounts struct {
	NeedsYouCount   int  `json:"needsYouCount"`
	ZoneCount       int  `json:"zoneCount"`
	PausedZoneCount int  `json:"pausedZoneCount"`
	ActiveItemCount int  `json:"activeItemCount"`
	Truncated       bool `json:"truncated"`
}

// MobileOutline is the lightweight read-only grouped outline payload ordered
// strictly as: (1) needsYouApprovals, (2) zones, (3) activeItems.
type MobileOutline struct {
	GeneratedAt       time.Time                   `json:"generatedAt"`
	Revision          string                      `json:"revision"`
	SectionOrder      []MobileOutlineSectionKey   `json:"sectionOrder"`
	Counts            MobileOutlineCounts         `json:"counts"`
	NeedsYouApprovals []MobileOutlineApprovalItem `json:"needsYouApprovals"`
	Zones             []MobileOutlineZoneGroup    `json:"zones"`
	ActiveItems       []MobileOutlineItem         `json:"activeItems"`
}

// BuildMobileOutline projects a Snapshot and active Project Context Zones into a
// strictly redacted, bounded, priority-ordered mobile outline with zero secret,
// credential, filesystem path, or raw transcript leakage.
func BuildMobileOutline(snap Snapshot, zones []ProjectZone) MobileOutline {
	// Index active non-archived zones by member room and member agent.
	activeZones := make([]ProjectZone, 0, len(zones))
	roomToZones := make(map[string][]string)
	agentToZones := make(map[string][]string)
	for _, z := range zones {
		if z.IsArchived() {
			continue
		}
		activeZones = append(activeZones, z)
		for _, rid := range z.MemberRoomIDs {
			roomToZones[rid] = appendUnique(roomToZones[rid], z.ZoneID)
		}
		for _, aid := range z.MemberAgentIDs {
			agentToZones[aid] = appendUnique(agentToZones[aid], z.ZoneID)
		}
	}

	resolveNodeZones := func(roomID, agentID string) []string {
		var matched []string
		if roomID != "" {
			for _, zid := range roomToZones[roomID] {
				matched = appendUnique(matched, zid)
			}
		}
		if agentID != "" {
			for _, zid := range agentToZones[agentID] {
				matched = appendUnique(matched, zid)
			}
		}
		sort.Strings(matched)
		return matched
	}

	// Index handoff awaiting_approval runs by approvalRequestId for structured wire metadata.
	type handoffApprovalMeta struct {
		wireID      string
		operationID string
		roomID      string
		agentID     string
	}
	handoffMetaByApprovalID := make(map[string]handoffApprovalMeta)
	for _, w := range snap.HandoffWires {
		for _, r := range w.PendingRuns {
			if r.Status != HandoffRunStatusAwaitingApproval || r.ApprovalRequestID == "" {
				continue
			}
			meta := handoffApprovalMeta{
				wireID:      w.WireID,
				operationID: r.OperationID,
			}
			if w.Target.Kind == HandoffEndpointKindRoom {
				meta.roomID = w.Target.ID
			} else if w.Target.Kind == HandoffEndpointKindAgent {
				meta.agentID = w.Target.ID
			}
			handoffMetaByApprovalID[r.ApprovalRequestID] = meta
		}
	}

	// 1. Collect Needs-You / Red-Light pending approvals FIRST.
	approvals := make([]MobileOutlineApprovalItem, 0)
	redLightByZone := make(map[string]int, len(activeZones))
	seenApprovalNodeIDs := make(map[string]struct{})

	for _, node := range snap.Nodes {
		if node.Kind == NodeKindApproval {
			seenApprovalNodeIDs[node.ID] = struct{}{}
			kind := MobileOutlineApprovalKindApproval
			var wireID, opID string
			roomID := node.RoomID
			agentID := node.AgentID
			if meta, ok := handoffMetaByApprovalID[node.ApprovalID]; ok {
				kind = MobileOutlineApprovalKindHandoffApproval
				wireID = meta.wireID
				opID = meta.operationID
				if roomID == "" {
					roomID = meta.roomID
				}
				if agentID == "" {
					agentID = meta.agentID
				}
			}
			matchedZones := resolveNodeZones(roomID, agentID)
			primaryZone := ""
			if len(matchedZones) > 0 {
				primaryZone = matchedZones[0]
				for _, zid := range matchedZones {
					redLightByZone[zid]++
				}
			}
			approvals = append(approvals, MobileOutlineApprovalItem{
				NodeID:      node.ID,
				Kind:        kind,
				Title:       safeMobileApprovalTitle(node.Title, kind),
				Summary:     safeMobileSummary(node, kind),
				ApprovalID:  node.ApprovalID,
				WireID:      wireID,
				OperationID: opID,
				RoomID:      roomID,
				TaskID:      node.TaskID,
				AgentID:     agentID,
				ZoneID:      primaryZone,
				UpdatedAt:   node.UpdatedAt.UTC(),
			})
			continue
		}
		// Include blocked terminal alerts (needs_you without an explicit approval node blocker).
		if node.Status == NodeStatusNeedsYou && len(node.BlockedBy) == 0 {
			matchedZones := resolveNodeZones(node.RoomID, node.AgentID)
			primaryZone := ""
			if len(matchedZones) > 0 {
				primaryZone = matchedZones[0]
				for _, zid := range matchedZones {
					redLightByZone[zid]++
				}
			}
			approvals = append(approvals, MobileOutlineApprovalItem{
				NodeID:    node.ID,
				Kind:      MobileOutlineApprovalKindTerminalAlert,
				Title:     safeMobileEntityTitle(node.Title, node.ID),
				Summary:   "Needs your attention",
				RoomID:    node.RoomID,
				TaskID:    node.TaskID,
				AgentID:   node.AgentID,
				ZoneID:    primaryZone,
				UpdatedAt: node.UpdatedAt.UTC(),
			})
		}
	}

	sort.Slice(approvals, func(i, j int) bool {
		if !approvals[i].UpdatedAt.Equal(approvals[j].UpdatedAt) {
			return approvals[i].UpdatedAt.After(approvals[j].UpdatedAt)
		}
		return approvals[i].NodeID < approvals[j].NodeID
	})

	truncated := false
	totalNeedsYou := len(approvals)
	if len(approvals) > MaxMobileOutlineApprovals {
		approvals = approvals[:MaxMobileOutlineApprovals]
		truncated = true
	}

	// 2. Partition remaining non-approval nodes into Zone groups vs Ungrouped active items.
	zoneItemsMap := make(map[string][]MobileOutlineItem, len(activeZones))
	ungrouped := make([]MobileOutlineItem, 0)

	for _, node := range snap.Nodes {
		if node.Kind == NodeKindApproval {
			continue
		}
		if _, already := seenApprovalNodeIDs[node.ID]; already {
			continue
		}
		matchedZones := resolveNodeZones(node.RoomID, node.AgentID)
		item := MobileOutlineItem{
			NodeID:    node.ID,
			Kind:      node.Kind,
			Title:     safeMobileEntityTitle(node.Title, node.ID),
			Status:    node.Status,
			Summary:   safeMobileItemSummary(node),
			RoomID:    node.RoomID,
			TaskID:    node.TaskID,
			AgentID:   node.AgentID,
			UpdatedAt: node.UpdatedAt.UTC(),
		}
		if len(matchedZones) > 0 {
			for _, zid := range matchedZones {
				zoneItemsMap[zid] = append(zoneItemsMap[zid], item)
			}
			continue
		}
		// Ungrouped active items exclude archived/completed noise so mobile cards stay compact.
		if node.Status == NodeStatusDone {
			continue
		}
		ungrouped = append(ungrouped, item)
	}

	zoneGroups := make([]MobileOutlineZoneGroup, 0, len(activeZones))
	pausedZoneCount := 0
	for _, z := range activeZones {
		if z.Paused {
			pausedZoneCount++
		}
		items := zoneItemsMap[z.ZoneID]
		sortMobileOutlineItems(items)
		activeMemberCount := 0
		for _, it := range items {
			if it.Status != NodeStatusDone {
				activeMemberCount++
			}
		}
		if len(items) > MaxMobileOutlineItemsPerZone {
			items = items[:MaxMobileOutlineItemsPerZone]
			truncated = true
		}
		if items == nil {
			items = []MobileOutlineItem{}
		}
		zoneGroups = append(zoneGroups, MobileOutlineZoneGroup{
			ZoneID:             z.ZoneID,
			Title:              SanitizeExportSingleLine(z.Title, MaxZoneTitleRunes),
			Color:              z.Color,
			Paused:             z.Paused,
			SharedWikiRefCount: len(z.SharedWikiRefs),
			MemberRoomCount:    len(z.MemberRoomIDs),
			MemberAgentCount:   len(z.MemberAgentIDs),
			RedLightCount:      redLightByZone[z.ZoneID],
			ActiveMemberCount:  activeMemberCount,
			Items:              items,
		})
	}

	sort.Slice(zoneGroups, func(i, j int) bool {
		if zoneGroups[i].RedLightCount != zoneGroups[j].RedLightCount {
			return zoneGroups[i].RedLightCount > zoneGroups[j].RedLightCount
		}
		if zoneGroups[i].Paused != zoneGroups[j].Paused {
			return !zoneGroups[i].Paused
		}
		if zoneGroups[i].ActiveMemberCount != zoneGroups[j].ActiveMemberCount {
			return zoneGroups[i].ActiveMemberCount > zoneGroups[j].ActiveMemberCount
		}
		if zoneGroups[i].Title != zoneGroups[j].Title {
			return zoneGroups[i].Title < zoneGroups[j].Title
		}
		return zoneGroups[i].ZoneID < zoneGroups[j].ZoneID
	})

	totalZoneCount := len(zoneGroups)
	if len(zoneGroups) > MaxMobileOutlineZones {
		zoneGroups = zoneGroups[:MaxMobileOutlineZones]
		truncated = true
	}

	// 3. Ungrouped active tasks / rooms / agents.
	sortMobileOutlineItems(ungrouped)
	totalActiveItems := len(ungrouped)
	if len(ungrouped) > MaxMobileOutlineActiveItems {
		ungrouped = ungrouped[:MaxMobileOutlineActiveItems]
		truncated = true
	}

	return MobileOutline{
		GeneratedAt: snap.GeneratedAt.UTC(),
		Revision:    snap.Revision,
		SectionOrder: []MobileOutlineSectionKey{
			MobileOutlineSectionNeedsYouApprovals,
			MobileOutlineSectionZones,
			MobileOutlineSectionActiveItems,
		},
		Counts: MobileOutlineCounts{
			NeedsYouCount:   totalNeedsYou,
			ZoneCount:       totalZoneCount,
			PausedZoneCount: pausedZoneCount,
			ActiveItemCount: totalActiveItems,
			Truncated:       truncated,
		},
		NeedsYouApprovals: approvals,
		Zones:             zoneGroups,
		ActiveItems:       ungrouped,
	}
}

func sortMobileOutlineItems(items []MobileOutlineItem) {
	sort.Slice(items, func(i, j int) bool {
		pi := mobileOutlineStatusPriority(items[i].Status)
		pj := mobileOutlineStatusPriority(items[j].Status)
		if pi != pj {
			return pi < pj
		}
		if !items[i].UpdatedAt.Equal(items[j].UpdatedAt) {
			return items[i].UpdatedAt.After(items[j].UpdatedAt)
		}
		return items[i].NodeID < items[j].NodeID
	})
}

func mobileOutlineStatusPriority(status NodeStatus) int {
	switch status {
	case NodeStatusNeedsYou:
		return 0
	case NodeStatusWorking:
		return 1
	case NodeStatusError:
		return 2
	case NodeStatusWaiting:
		return 3
	case NodeStatusDone:
		return 4
	default:
		return 5
	}
}

func safeMobileApprovalTitle(rawTitle string, kind MobileOutlineApprovalKind) string {
	if kind == MobileOutlineApprovalKindHandoffApproval {
		return "Handoff approval required"
	}
	cleaned := SanitizeExportSingleLine(rawTitle, 120)
	if _, ok := allowedApprovalExportTitles[cleaned]; ok {
		return cleaned
	}
	return "Pending approval"
}

func safeMobileSummary(node Node, kind MobileOutlineApprovalKind) string {
	switch kind {
	case MobileOutlineApprovalKindHandoffApproval:
		return "Awaiting owner approval for live handoff"
	case MobileOutlineApprovalKindTerminalAlert:
		return "Blocked terminal waiting for input"
	default:
		if node.TaskID != "" {
			return "Approval required for task"
		}
		if node.RoomID != "" {
			return "Approval required in room"
		}
		return "Approval required"
	}
}

func safeMobileEntityTitle(rawTitle, fallbackID string) string {
	clean := SanitizeExportSingleLine(rawTitle, 120)
	if clean != "" {
		return clean
	}
	cleanFallback := SanitizeExportSingleLine(fallbackID, 120)
	if cleanFallback != "" {
		return cleanFallback
	}
	return "Untitled"
}

func safeMobileItemSummary(node Node) string {
	switch node.Status {
	case NodeStatusNeedsYou:
		if len(node.BlockedBy) > 0 {
			return fmt.Sprintf("Waiting for %d approval(s)", len(node.BlockedBy))
		}
		return "Needs your attention"
	case NodeStatusWorking:
		return "Working"
	case NodeStatusError:
		return "Execution error"
	case NodeStatusDone:
		return "Done"
	default:
		return "Waiting"
	}
}

func init() {
	// Ensure fixed section order keys stay non-empty and trimmed.
	_ = strings.TrimSpace(string(MobileOutlineSectionNeedsYouApprovals))
}
