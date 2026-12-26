package opscanvas

import (
	"fmt"
	"math"
	"sort"
	"strings"
)

// ObsidianCanvasNode represents one node in a JSON Canvas 1.0 document.
type ObsidianCanvasNode struct {
	ID     string `json:"id"`
	Type   string `json:"type"`
	X      int    `json:"x"`
	Y      int    `json:"y"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
	Color  string `json:"color,omitempty"`
	Text   string `json:"text,omitempty"`
	Label  string `json:"label,omitempty"`
}

// ObsidianCanvasEdge represents one directed edge in a JSON Canvas 1.0 document.
type ObsidianCanvasEdge struct {
	ID       string `json:"id"`
	FromNode string `json:"fromNode"`
	FromSide string `json:"fromSide,omitempty"`
	FromEnd  string `json:"fromEnd,omitempty"`
	ToNode   string `json:"toNode"`
	ToSide   string `json:"toSide,omitempty"`
	ToEnd    string `json:"toEnd,omitempty"`
	Color    string `json:"color,omitempty"`
	Label    string `json:"label,omitempty"`
}

// ObsidianCanvasDocument is the root JSON Canvas 1.0 export structure.
type ObsidianCanvasDocument struct {
	Nodes []ObsidianCanvasNode `json:"nodes"`
	Edges []ObsidianCanvasEdge `json:"edges"`
}

const (
	defaultCardWidth  = 320
	defaultCardHeight = 160
	defaultColSpacing = 400
	defaultRowSpacing = 200
	defaultGroupPad   = 36
	defaultGroupTop   = 56
)

var exportLaneOrder = []NodeKind{
	NodeKindRoom,
	NodeKindSideChat,
	NodeKindAgent,
	NodeKindTask,
	NodeKindAutomation,
	NodeKindApproval,
}

var exportLaneTitles = map[NodeKind]string{
	NodeKindRoom:       "Rooms",
	NodeKindSideChat:   "Side Chats",
	NodeKindAgent:      "Agents",
	NodeKindTask:       "Tasks",
	NodeKindAutomation: "Automations",
	NodeKindApproval:   "Approvals",
}

// ExportJSONCanvas converts a topology Snapshot into a strictly valid,
// uncompromisingly redacted Obsidian JSON Canvas 1.0 document. Only redacted
// titles, minimal-disclosure status summaries, group frames, and safe edge
// labels are emitted.
func ExportJSONCanvas(snapshot Snapshot) ObsidianCanvasDocument {
	doc := ObsidianCanvasDocument{
		Nodes: make([]ObsidianCanvasNode, 0, len(snapshot.Nodes)+len(snapshot.Layout.Groups)),
		Edges: make([]ObsidianCanvasEdge, 0, len(snapshot.Edges)+len(snapshot.Conflicts)),
	}

	// Deterministic lane assignment for nodes without saved geometry.
	laneCounts := make(map[NodeKind]int, len(exportLaneOrder))
	laneIndex := make(map[NodeKind]int, len(exportLaneOrder))
	for idx, kind := range exportLaneOrder {
		laneIndex[kind] = idx
	}

	// Compute positions for all topology nodes first so auto-groups bound them cleanly.
	type positionedNode struct {
		node      Node
		x, y      int
		w, h      int
		laneIndex int
	}
	placed := make([]positionedNode, 0, len(snapshot.Nodes))
	nodeIDs := make(map[string]struct{}, len(snapshot.Nodes))

	for _, node := range snapshot.Nodes {
		id := SanitizeSingleLine(node.ID, MaxNodeIDLength)
		if id == "" {
			continue
		}
		if _, dup := nodeIDs[id]; dup {
			continue
		}
		nodeIDs[id] = struct{}{}

		col := laneIndex[node.Kind]
		row := laneCounts[node.Kind]
		laneCounts[node.Kind] = row + 1

		x := col * defaultColSpacing
		y := row * defaultRowSpacing
		w := defaultCardWidth
		h := defaultCardHeight

		if geom, ok := snapshot.Layout.Nodes[node.ID]; ok {
			x = clampInt(int(math.Round(geom.X)), int(MinCoord), int(MaxCoord))
			y = clampInt(int(math.Round(geom.Y)), int(MinCoord), int(MaxCoord))
			w = clampInt(int(math.Round(geom.Width)), int(MinNodeSize), int(MaxNodeSize))
			h = clampInt(int(math.Round(geom.Height)), int(MinNodeSize), int(MaxNodeSize))
		}
		placed = append(placed, positionedNode{
			node:      node,
			x:         x,
			y:         y,
			w:         w,
			h:         h,
			laneIndex: col,
		})
	}

	usedCanvasIDs := make(map[string]struct{}, len(placed)+len(snapshot.Layout.Groups)+len(exportLaneOrder))

	// 1. Group frames come first in JSON Canvas so Obsidian renders cards above them.
	if len(snapshot.Layout.Groups) > 0 {
		for _, g := range snapshot.Layout.Groups {
			gid := uniqueCanvasID("group:"+g.ID, usedCanvasIDs)
			label := SanitizeSingleLine(g.Label, MaxTitleRunes)
			if label == "" {
				label = "Group"
			}
			color := sanitizeCanvasColor(g.Color)
			doc.Nodes = append(doc.Nodes, ObsidianCanvasNode{
				ID:     gid,
				Type:   "group",
				X:      clampInt(int(math.Round(g.X)), int(MinCoord), int(MaxCoord)),
				Y:      clampInt(int(math.Round(g.Y)), int(MinCoord), int(MaxCoord)),
				Width:  clampInt(int(math.Round(g.Width)), int(MinGroupSize), int(MaxGroupSize)),
				Height: clampInt(int(math.Round(g.Height)), int(MinGroupSize), int(MaxGroupSize)),
				Color:  color,
				Label:  label,
			})
		}
	} else {
		// Emit clean lane group frames around each populated kind column.
		type bounds struct {
			minX, minY, maxX, maxY int
			count                  int
		}
		laneBounds := make(map[NodeKind]*bounds, len(exportLaneOrder))
		for _, item := range placed {
			b := laneBounds[item.node.Kind]
			if b == nil {
				laneBounds[item.node.Kind] = &bounds{
					minX:  item.x,
					minY:  item.y,
					maxX:  item.x + item.w,
					maxY:  item.y + item.h,
					count: 1,
				}
				continue
			}
			if item.x < b.minX {
				b.minX = item.x
			}
			if item.y < b.minY {
				b.minY = item.y
			}
			if item.x+item.w > b.maxX {
				b.maxX = item.x + item.w
			}
			if item.y+item.h > b.maxY {
				b.maxY = item.y + item.h
			}
			b.count++
		}
		for _, kind := range exportLaneOrder {
			b := laneBounds[kind]
			if b == nil || b.count == 0 {
				continue
			}
			gid := uniqueCanvasID("group:lane:"+string(kind), usedCanvasIDs)
			label := exportLaneTitles[kind]
			if label == "" {
				label = string(kind)
			}
			doc.Nodes = append(doc.Nodes, ObsidianCanvasNode{
				ID:     gid,
				Type:   "group",
				X:      b.minX - defaultGroupPad,
				Y:      b.minY - defaultGroupTop,
				Width:  max(int(MinGroupSize), (b.maxX-b.minX)+defaultGroupPad*2),
				Height: max(int(MinGroupSize), (b.maxY-b.minY)+defaultGroupTop+defaultGroupPad),
				Label:  SanitizeSingleLine(label, MaxTitleRunes),
			})
		}
	}

	// 2. Text nodes with strictly redacted title + status + minimal-disclosure summary.
	for _, item := range placed {
		usedCanvasIDs[item.node.ID] = struct{}{}
		doc.Nodes = append(doc.Nodes, ObsidianCanvasNode{
			ID:     item.node.ID,
			Type:   "text",
			X:      item.x,
			Y:      item.y,
			Width:  item.w,
			Height: item.h,
			Color:  statusToCanvasColor(item.node.Status),
			Text:   buildRedactedCanvasNodeText(item.node),
		})
	}

	// 3. Safe edges connecting exported node IDs only.
	seenEdges := make(map[string]struct{}, len(snapshot.Edges)+len(snapshot.Conflicts))
	addEdge := func(id, fromNode, toNode, color, label string) {
		if _, ok := nodeIDs[fromNode]; !ok {
			return
		}
		if _, ok := nodeIDs[toNode]; !ok {
			return
		}
		if fromNode == toNode {
			return
		}
		safeLabel := SanitizeSingleLine(label, MaxLabelRunes)
		dedupe := fromNode + "\x00" + toNode + "\x00" + safeLabel
		if _, dup := seenEdges[dedupe]; dup {
			return
		}
		seenEdges[dedupe] = struct{}{}
		edgeID := uniqueCanvasID(id, usedCanvasIDs)
		doc.Edges = append(doc.Edges, ObsidianCanvasEdge{
			ID:       edgeID,
			FromNode: fromNode,
			FromSide: "right",
			ToNode:   toNode,
			ToSide:   "left",
			ToEnd:    "arrow",
			Color:    sanitizeCanvasColor(color),
			Label:    safeLabel,
		})
	}

	for _, edge := range snapshot.Edges {
		label := edge.Label
		if label == "" {
			label = defaultEdgeLabel(edge.Kind)
		}
		color := ""
		if edge.Kind == EdgeKindConflict {
			color = "1"
		} else if edge.Kind == EdgeKindBlocks {
			color = "2"
		} else if edge.Kind == EdgeKindQueuedAfter {
			color = "3"
		}
		addEdge(edge.ID, edge.FromNodeID, edge.ToNodeID, color, label)
	}

	// Ensure any conflicts not already represented as edges are explicitly linked.
	for _, cfl := range snapshot.Conflicts {
		label := fmt.Sprintf("conflict (%s)", cfl.ReasonKind)
		addEdge("edge:conflict:"+cfl.ConflictID, cfl.NodeA, cfl.NodeB, "1", label)
	}

	// Final defense-in-depth redaction pass across every emitted text/label field.
	for i := range doc.Nodes {
		if doc.Nodes[i].Text != "" {
			doc.Nodes[i].Text = SanitizeMultiline(doc.Nodes[i].Text, 4000)
		}
		if doc.Nodes[i].Label != "" {
			doc.Nodes[i].Label = SanitizeSingleLine(doc.Nodes[i].Label, MaxTitleRunes)
		}
	}
	for i := range doc.Edges {
		if doc.Edges[i].Label != "" {
			doc.Edges[i].Label = SanitizeSingleLine(doc.Edges[i].Label, MaxLabelRunes)
		}
	}

	return doc
}

func buildRedactedCanvasNodeText(node Node) string {
	title := SanitizeSingleLine(node.Title, MaxTitleRunes)
	if title == "" {
		title = string(node.Kind)
	}
	summary := SanitizeSingleLine(node.Summary, MaxSummaryRunes)
	var b strings.Builder
	b.WriteString("## ")
	b.WriteString(title)
	b.WriteString("\n\n")
	b.WriteString("- Kind: `")
	b.WriteString(string(node.Kind))
	b.WriteString("`\n- Status: `")
	b.WriteString(string(node.Status))
	b.WriteString("`")
	if summary != "" {
		b.WriteString("\n- Summary: ")
		b.WriteString(summary)
	}
	if len(node.BlockedBy) > 0 {
		safeBlockers := make([]string, 0, len(node.BlockedBy))
		for _, blocker := range node.BlockedBy {
			if cleaned := SanitizeSingleLine(blocker, MaxNodeIDLength); cleaned != "" {
				safeBlockers = append(safeBlockers, cleaned)
			}
		}
		sort.Strings(safeBlockers)
		if len(safeBlockers) > 0 {
			b.WriteString("\n- Blocked by: ")
			b.WriteString(strings.Join(safeBlockers, ", "))
		}
	}
	return SanitizeMultiline(b.String(), 4000)
}

func statusToCanvasColor(status NodeStatus) string {
	switch status {
	case NodeStatusError:
		return "1" // red
	case NodeStatusNeedsYou:
		return "2" // orange
	case NodeStatusWaiting:
		return "3" // yellow
	case NodeStatusDone:
		return "4" // green
	case NodeStatusWorking:
		return "5" // cyan
	default:
		return "6"
	}
}

func defaultEdgeLabel(kind EdgeKind) string {
	switch kind {
	case EdgeKindContains:
		return "contains"
	case EdgeKindSideChatOf:
		return "side chat"
	case EdgeKindAssignedTo:
		return "assigned to"
	case EdgeKindTriggers:
		return "triggers"
	case EdgeKindBlocks:
		return "blocks"
	case EdgeKindQueuedAfter:
		return "queued after"
	case EdgeKindApprovalFor:
		return "approval for"
	case EdgeKindConflict:
		return "conflict"
	default:
		return ""
	}
}

func sanitizeCanvasColor(color string) string {
	trimmed := strings.TrimSpace(color)
	if trimmed == "" || !canvasColorPattern.MatchString(trimmed) {
		return ""
	}
	return trimmed
}

func uniqueCanvasID(candidate string, used map[string]struct{}) string {
	base := SanitizeSingleLine(candidate, MaxNodeIDLength)
	if base == "" {
		base = "item"
	}
	if _, exists := used[base]; !exists {
		used[base] = struct{}{}
		return base
	}
	for suffix := 2; ; suffix++ {
		next := fmt.Sprintf("%s_%d", base, suffix)
		if _, exists := used[next]; !exists {
			used[next] = struct{}{}
			return next
		}
	}
}

func clampInt(v, minV, maxV int) int {
	if v < minV {
		return minV
	}
	if v > maxV {
		return maxV
	}
	return v
}
