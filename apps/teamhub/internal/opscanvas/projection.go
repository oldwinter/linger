package opscanvas

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"
)

// BuildSnapshot deterministically projects authorized raw tenant state,
// persisted queue-after rules, and persisted layout into a redacted
// OpsCanvas Snapshot with zero nil slices or maps.
func BuildSnapshot(now time.Time, raw RawState, rules []QueueRule, layout Layout) Snapshot {
	return BuildSnapshotWithWires(now, raw, rules, nil, layout)
}

// BuildSnapshotWithWires deterministically projects authorized raw tenant state,
// persisted queue-after rules, live handoff wires, and persisted layout into a
// redacted OpsCanvas Snapshot with zero nil slices or maps.
func BuildSnapshotWithWires(now time.Time, raw RawState, rules []QueueRule, wires []HandoffWire, layout Layout) Snapshot {
	return BuildSnapshotWithWiresAndZones(now, raw, rules, wires, nil, layout)
}

// BuildSnapshotWithWiresAndZones deterministically projects authorized raw tenant
// state, persisted queue-after rules, live handoff wires, active Project Context
// Zones, and persisted layout into a redacted OpsCanvas Snapshot.
func BuildSnapshotWithWiresAndZones(now time.Time, raw RawState, rules []QueueRule, wires []HandoffWire, zones []ProjectZone, layout Layout) Snapshot {
	nowUTC := now.UTC()
	normalizedLayout := normalizeStoredLayout(layout, nowUTC)

	nodesByID := make(map[string]Node)
	edgesByKey := make(map[string]Edge)
	occupancy := make([]OccupancySignal, 0, len(raw.Agents)+len(raw.Tasks)+len(raw.Terminals)+len(raw.ExtraOccupancy))

	addEdge := func(kind EdgeKind, fromID, toID, label string) {
		fromID = strings.TrimSpace(fromID)
		toID = strings.TrimSpace(toID)
		if fromID == "" || toID == "" || fromID == toID {
			return
		}
		key := string(kind) + "\x00" + fromID + "\x00" + toID
		if _, exists := edgesByKey[key]; exists {
			return
		}
		edgesByKey[key] = Edge{
			ID:         fmt.Sprintf("edge:%s:%s->%s", kind, fromID, toID),
			FromNodeID: fromID,
			ToNodeID:   toID,
			Kind:       kind,
			Label:      SanitizeSingleLine(label, MaxLabelRunes),
		}
	}

	// Index agents by actor ID and active run ID, and tasks by ID so active
	// agent runs inherit worktree isolation from their running task and tasks
	// resolve occupancy from their actual executing agent (not AssigneeActorIDs[0]).
	agentsByID := make(map[string]AgentRecord, len(raw.Agents))
	agentByActiveRunID := make(map[string]AgentRecord, len(raw.Agents))
	for _, ag := range raw.Agents {
		agentsByID[ag.ActorID] = ag
		if ag.ActiveRunID != "" {
			agentByActiveRunID[ag.ActiveRunID] = ag
		}
	}
	tasksByID := make(map[string]TaskRecord, len(raw.Tasks))
	for _, tk := range raw.Tasks {
		tasksByID[tk.ID] = tk
	}

	// Index pending approvals by room, task, and agent so blockedBy stays accurate.
	approvalsByRoom := make(map[string][]string)
	approvalsByTask := make(map[string][]string)
	approvalsByAgent := make(map[string][]string)
	for _, ap := range raw.Approvals {
		apNodeID := ApprovalNodeID(ap.DecisionID)
		if ap.RoomID != "" {
			approvalsByRoom[ap.RoomID] = append(approvalsByRoom[ap.RoomID], apNodeID)
		}
		if ap.TaskID != "" {
			approvalsByTask[ap.TaskID] = append(approvalsByTask[ap.TaskID], apNodeID)
		}
		if ap.AgentID != "" {
			approvalsByAgent[ap.AgentID] = append(approvalsByAgent[ap.AgentID], apNodeID)
		}
	}

	// Index herdr terminal alerts by work item and room for real occupancy/needs_you.
	terminalsByTask := make(map[string][]TerminalAlertRecord)
	terminalsByRoom := make(map[string][]TerminalAlertRecord)
	for _, term := range raw.Terminals {
		if term.WorkItemID != "" {
			terminalsByTask[term.WorkItemID] = append(terminalsByTask[term.WorkItemID], term)
		}
		if term.RoomID != "" {
			terminalsByRoom[term.RoomID] = append(terminalsByRoom[term.RoomID], term)
		}
	}

	// Track canonical room IDs (whether projected as room:* or side_chat:*).
	roomCanonicalID := make(map[string]string, len(raw.Rooms))
	for _, rm := range raw.Rooms {
		if rm.SideChatOfRoomID != "" {
			roomCanonicalID[rm.ID] = SideChatNodeID(rm.ID)
		} else {
			roomCanonicalID[rm.ID] = RoomNodeID(rm.ID)
		}
	}

	// 1. Rooms & Side Chats.
	for _, rm := range raw.Rooms {
		isSideChat := rm.SideChatOfRoomID != ""
		nodeID := roomCanonicalID[rm.ID]
		kind := NodeKindRoom
		if isSideChat {
			kind = NodeKindSideChat
		}

		blockers := append([]string(nil), approvalsByRoom[rm.ID]...)
		for _, decID := range rm.PendingApprovalIDs {
			blockers = appendUnique(blockers, ApprovalNodeID(decID))
		}
		hasBlockedTerminal := len(terminalsByRoom[rm.ID]) > 0

		status := NodeStatusWaiting
		summary := "Idle room"
		if isSideChat {
			summary = "Side chat ready"
		}
		switch {
		case len(blockers) > 0 || hasBlockedTerminal:
			status = NodeStatusNeedsYou
			if len(blockers) > 0 {
				summary = fmt.Sprintf("Waiting for %d approval(s)", len(blockers))
			} else {
				summary = "Blocked terminal waiting for input"
			}
		case rm.ActiveRunCount > 0:
			status = NodeStatusWorking
			if title := SanitizeSingleLine(rm.ActiveRunTitle, 140); title != "" {
				summary = fmt.Sprintf("Running (%d active): %s", rm.ActiveRunCount, title)
			} else {
				summary = fmt.Sprintf("%d active agent run(s)", rm.ActiveRunCount)
			}
		case rm.FailedRunCount > 0:
			status = NodeStatusError
			summary = fmt.Sprintf("%d recent failed run(s)", rm.FailedRunCount)
		case rm.Archived:
			status = NodeStatusDone
			summary = "Archived"
		}

		title := SanitizeSingleLine(rm.Name, MaxTitleRunes)
		if title == "" {
			if isSideChat {
				title = "Untitled Side Chat"
			} else {
				title = "Untitled Room"
			}
		}

		node := Node{
			ID:           nodeID,
			Kind:         kind,
			Title:        title,
			Status:       status,
			Summary:      SanitizeSingleLine(summary, MaxSummaryRunes),
			RoomID:       rm.ID,
			ParentRoomID: rm.SideChatOfRoomID,
			TaskID:       rm.BoundWorkItemID,
			AgentID:      rm.DirectAgentActorID,
			RunID:        rm.ActiveRunID,
			BlockedBy:    sortUnique(blockers),
			Triggers:     []Trigger{},
			UpdatedAt:    nonZeroUTC(rm.UpdatedAt, nowUTC),
		}
		nodesByID[nodeID] = node

		if isSideChat {
			parentNodeID := roomCanonicalID[rm.SideChatOfRoomID]
			if parentNodeID == "" {
				parentNodeID = RoomNodeID(rm.SideChatOfRoomID)
			}
			addEdge(EdgeKindSideChatOf, parentNodeID, nodeID, "side chat")
		}
		if rm.DirectAgentActorID != "" {
			addEdge(EdgeKindAssignedTo, nodeID, AgentNodeID(rm.DirectAgentActorID), "direct agent")
		}
	}

	// 2. Agents.
	for _, ag := range raw.Agents {
		nodeID := AgentNodeID(ag.ActorID)
		blockers := append([]string(nil), approvalsByAgent[ag.ActorID]...)

		status := NodeStatusWaiting
		summary := "Idle"
		if ag.RuntimeModel != "" {
			summary = "Idle (" + SanitizeSingleLine(ag.RuntimeModel, 64) + ")"
		}
		switch {
		case len(blockers) > 0:
			status = NodeStatusNeedsYou
			summary = fmt.Sprintf("Awaiting %d approval(s)", len(blockers))
		case ag.ActiveRunStatus == "running":
			status = NodeStatusWorking
			if title := SanitizeSingleLine(ag.ActiveRunTitle, 140); title != "" {
				summary = "Working: " + title
			} else {
				summary = "Executing active run"
			}
		case ag.ActiveRunStatus == "queued":
			status = NodeStatusWaiting
			summary = "Queued for next run"
		case ag.ActiveRunStatus == "failed" || strings.TrimSpace(ag.LastError) != "":
			status = NodeStatusError
			if errMsg := SanitizeSingleLine(ag.LastError, 160); errMsg != "" {
				summary = "Error: " + errMsg
			} else {
				summary = "Latest run failed"
			}
		case ag.ActiveRunStatus == "succeeded":
			status = NodeStatusDone
			summary = "Completed latest run"
		}

		title := SanitizeSingleLine(ag.DisplayName, MaxTitleRunes)
		if title == "" {
			title = ag.ActorID
		}

		node := Node{
			ID:        nodeID,
			Kind:      NodeKindAgent,
			Title:     title,
			Status:    status,
			Summary:   SanitizeSingleLine(summary, MaxSummaryRunes),
			AgentID:   ag.ActorID,
			RoomID:    ag.ActiveRunRoomID,
			TaskID:    ag.ActiveRunTaskID,
			RunID:     ag.ActiveRunID,
			BlockedBy: sortUnique(blockers),
			Triggers:  []Trigger{},
			UpdatedAt: nonZeroUTC(ag.UpdatedAt, nowUTC),
		}
		nodesByID[nodeID] = node

		// Emit real occupancy ONLY for actively running executions (never queued-only).
		if ag.ActiveRunStatus == "running" {
			sig := OccupancySignal{
				NodeID:           nodeID,
				NodeKind:         NodeKindAgent,
				Active:           true,
				RunID:            ag.ActiveRunID,
				TaskID:           ag.ActiveRunTaskID,
				AgentID:          ag.ActorID,
				RoomID:           ag.ActiveRunRoomID,
				ComputerID:       ag.ComputerID,
				WorkspaceGrantID: ag.WorkspaceGrantID,
				WorkspacePath:    ag.WorkspacePath,
			}
			if ag.ActiveRunTaskID != "" {
				if runningTask, ok := tasksByID[ag.ActiveRunTaskID]; ok {
					sig.WorktreeIsolated = runningTask.WorktreeEnabled
					sig.WorktreeRef = runningTask.WorktreeRef
					sig.BranchRef = runningTask.BranchRef
				}
			}
			occupancy = append(occupancy, sig)
		}
	}

	// 3. Tasks (Work Items).
	for _, tk := range raw.Tasks {
		nodeID := TaskNodeID(tk.ID)
		blockers := append([]string(nil), approvalsByTask[tk.ID]...)
		for _, decID := range tk.PendingApprovalIDs {
			blockers = appendUnique(blockers, ApprovalNodeID(decID))
		}
		taskTerminals := terminalsByTask[tk.ID]

		status := deriveTaskStatus(tk, len(blockers) > 0, len(taskTerminals) > 0)
		summary := deriveTaskSummary(tk, status, len(blockers), len(taskTerminals))

		roomID := tk.OriginRoomID
		if roomID == "" {
			roomID = tk.WorkRoomID
		}

		// Resolve the actual executing agent from the active run rather than
		// blindly assuming AssigneeActorIDs[0].
		executingAgentID := strings.TrimSpace(tk.ActiveRunAgentID)
		if executingAgentID == "" && tk.ActiveRunID != "" {
			if ag, ok := agentByActiveRunID[tk.ActiveRunID]; ok {
				executingAgentID = ag.ActorID
			}
		}
		displayAgentID := executingAgentID
		if displayAgentID == "" && len(tk.AssigneeActorIDs) > 0 {
			displayAgentID = tk.AssigneeActorIDs[0]
		}

		title := SanitizeSingleLine(tk.Title, MaxTitleRunes)
		if title == "" {
			if tk.Number > 0 {
				title = fmt.Sprintf("Task #%d", tk.Number)
			} else {
				title = "Untitled Task"
			}
		}

		node := Node{
			ID:        nodeID,
			Kind:      NodeKindTask,
			Title:     title,
			Status:    status,
			Summary:   SanitizeSingleLine(summary, MaxSummaryRunes),
			RoomID:    roomID,
			TaskID:    tk.ID,
			AgentID:   displayAgentID,
			RunID:     tk.ActiveRunID,
			BlockedBy: sortUnique(blockers),
			Triggers:  []Trigger{},
			UpdatedAt: nonZeroUTC(tk.UpdatedAt, nowUTC),
		}
		nodesByID[nodeID] = node

		if roomID != "" {
			rNodeID := roomCanonicalID[roomID]
			if rNodeID == "" {
				rNodeID = RoomNodeID(roomID)
			}
			addEdge(EdgeKindContains, rNodeID, nodeID, "contains")
		}
		for _, assigneeID := range tk.AssigneeActorIDs {
			if _, ok := agentsByID[assigneeID]; ok {
				addEdge(EdgeKindAssignedTo, nodeID, AgentNodeID(assigneeID), "assigned")
			}
		}

		// Record real observable occupancy ONLY for actively running Local Runs
		// or live bound herdr terminals. Managed tasks set ExecutionStatus="running"
		// before their Local Run is claimed (ActiveRunStatus="queued"); queued-only
		// runs and non-running in_progress tasks MUST NOT produce occupancy signals.
		hasRunningExecution := strings.EqualFold(strings.TrimSpace(tk.ActiveRunStatus), "running")
		if hasRunningExecution {
			occupancyAgentID := executingAgentID
			if occupancyAgentID == "" && len(tk.AssigneeActorIDs) == 1 {
				occupancyAgentID = tk.AssigneeActorIDs[0]
			}
			var computerID, grantID, wsPath string
			if occupancyAgentID != "" {
				if ag, ok := agentsByID[occupancyAgentID]; ok {
					computerID = ag.ComputerID
					grantID = ag.WorkspaceGrantID
					wsPath = ag.WorkspacePath
				}
			}
			locks := append([]string(nil), tk.ResourceLocks...)
			for _, term := range taskTerminals {
				if term.ComputerID != "" && term.Address != "" {
					locks = append(locks, "terminal:"+term.ComputerID+"/"+term.Address)
				}
				if wsPath == "" && term.Cwd != "" {
					wsPath = term.Cwd
					if computerID == "" {
						computerID = term.ComputerID
					}
				}
			}
			occupancy = append(occupancy, OccupancySignal{
				NodeID:           nodeID,
				NodeKind:         NodeKindTask,
				Active:           true,
				RunID:            tk.ActiveRunID,
				TaskID:           tk.ID,
				AgentID:          occupancyAgentID,
				RoomID:           roomID,
				ComputerID:       computerID,
				WorkspaceGrantID: grantID,
				WorkspacePath:    wsPath,
				WorktreeIsolated: tk.WorktreeEnabled,
				WorktreeRef:      tk.WorktreeRef,
				BranchRef:        tk.BranchRef,
				ResourceLocks:    locks,
			})
		} else if len(taskTerminals) > 0 {
			for _, term := range taskTerminals {
				var locks []string
				if term.ComputerID != "" && term.Address != "" {
					locks = append(locks, "terminal:"+term.ComputerID+"/"+term.Address)
				}
				if len(locks) == 0 && term.Cwd == "" {
					continue
				}
				occupancy = append(occupancy, OccupancySignal{
					NodeID:        nodeID,
					NodeKind:      NodeKindTask,
					Active:        true,
					TaskID:        tk.ID,
					AgentID:       executingAgentID,
					RoomID:        roomID,
					ComputerID:    term.ComputerID,
					WorkspacePath: term.Cwd,
					ResourceLocks: locks,
				})
			}
		}
	}

	// 4. Automations (Room Routines).
	for _, auto := range raw.Automations {
		nodeID := AutomationNodeID(auto.ID)
		targetAgentID := auto.MentionAgentID
		if targetAgentID == "" {
			targetAgentID = auto.TemplateAgentID
		}

		status := NodeStatusWaiting
		summary := "Scheduled automation"
		switch {
		case auto.LatestRunStatus == "running":
			status = NodeStatusWorking
			summary = "Automation run in progress"
		case auto.LatestRunStatus == "failed":
			status = NodeStatusError
			if errMsg := SanitizeSingleLine(auto.LatestRunError, 160); errMsg != "" {
				summary = "Last run failed: " + errMsg
			} else {
				summary = "Last automation run failed"
			}
		case !auto.Enabled && auto.LatestRunStatus == "succeeded":
			status = NodeStatusDone
			summary = "Completed"
		case !auto.Enabled:
			status = NodeStatusWaiting
			summary = "Paused"
		case auto.LatestRunStatus == "succeeded":
			status = NodeStatusWaiting
			if sum := SanitizeSingleLine(auto.LatestRunSummary, 160); sum != "" {
				summary = "Last run ok: " + sum
			} else {
				summary = "Active; last run succeeded"
			}
		}

		triggerSource := deriveAutomationTriggerSource(auto)
		deliveryTarget := deriveAutomationDeliveryTarget(auto)
		triggers := []Trigger{
			{
				Source:         SanitizeSingleLine(triggerSource, 160),
				TargetRoomID:   auto.RoomID,
				TargetAgentID:  targetAgentID,
				DeliveryTarget: SanitizeSingleLine(deliveryTarget, MaxSummaryRunes),
			},
		}

		title := SanitizeSingleLine(auto.Name, MaxTitleRunes)
		if title == "" {
			title = "Untitled Automation"
		}

		node := Node{
			ID:           nodeID,
			Kind:         NodeKindAutomation,
			Title:        title,
			Status:       status,
			Summary:      SanitizeSingleLine(summary, MaxSummaryRunes),
			RoomID:       auto.RoomID,
			TaskID:       auto.WorkItemID,
			AgentID:      targetAgentID,
			AutomationID: auto.ID,
			BlockedBy:    []string{},
			Triggers:     triggers,
			UpdatedAt:    nonZeroUTC(auto.UpdatedAt, nowUTC),
		}
		nodesByID[nodeID] = node

		if auto.RoomID != "" {
			rNodeID := roomCanonicalID[auto.RoomID]
			if rNodeID == "" {
				rNodeID = RoomNodeID(auto.RoomID)
			}
			addEdge(EdgeKindTriggers, nodeID, rNodeID, triggerSource)
		}
		if targetAgentID != "" {
			if _, ok := agentsByID[targetAgentID]; ok {
				addEdge(EdgeKindTriggers, nodeID, AgentNodeID(targetAgentID), "notifies")
			}
		}
	}

	// 5. Approvals (Pending Decisions).
	for _, ap := range raw.Approvals {
		nodeID := ApprovalNodeID(ap.DecisionID)
		defaultTitle, defaultSummary := approvalCategoryTemplates(ap.DecisionKind)
		title := defaultTitle
		if !strings.EqualFold(strings.TrimSpace(ap.DecisionKind), "question") {
			if candidate := SanitizeSingleLine(ap.Title, MaxTitleRunes); candidate != "" {
				title = candidate
			}
		}
		summary := defaultSummary
		if !strings.EqualFold(strings.TrimSpace(ap.DecisionKind), "question") {
			if candidate := SanitizeSingleLine(ap.Summary, MaxSummaryRunes); candidate != "" && !strings.EqualFold(candidate, "decision_requested") {
				summary = candidate
			}
		}

		node := Node{
			ID:         nodeID,
			Kind:       NodeKindApproval,
			Title:      title,
			Status:     NodeStatusNeedsYou,
			Summary:    summary,
			RoomID:     ap.RoomID,
			TaskID:     ap.TaskID,
			ApprovalID: ap.DecisionID,
			AgentID:    ap.AgentID,
			BlockedBy:  []string{},
			Triggers:   []Trigger{},
			UpdatedAt:  nonZeroUTC(ap.CreatedAt, nowUTC),
		}
		nodesByID[nodeID] = node

		if ap.TaskID != "" {
			tNodeID := TaskNodeID(ap.TaskID)
			addEdge(EdgeKindApprovalFor, nodeID, tNodeID, "approval required")
			addEdge(EdgeKindBlocks, nodeID, tNodeID, "blocks")
		} else if ap.RoomID != "" {
			rNodeID := roomCanonicalID[ap.RoomID]
			if rNodeID == "" {
				rNodeID = RoomNodeID(ap.RoomID)
			}
			addEdge(EdgeKindApprovalFor, nodeID, rNodeID, "approval required")
			addEdge(EdgeKindBlocks, nodeID, rNodeID, "blocks")
		}
	}

	// 6. Real occupancy signals from herdr terminals not tied to an active task.
	for _, term := range raw.Terminals {
		if term.WorkItemID != "" {
			continue
		}
		if term.RoomID == "" || term.Cwd == "" {
			continue
		}
		rNodeID := roomCanonicalID[term.RoomID]
		if rNodeID == "" {
			continue
		}
		var locks []string
		if term.ComputerID != "" && term.Address != "" {
			locks = append(locks, "terminal:"+term.ComputerID+"/"+term.Address)
		}
		occupancy = append(occupancy, OccupancySignal{
			NodeID:        rNodeID,
			NodeKind:      nodesByID[rNodeID].Kind,
			Active:        true,
			RoomID:        term.RoomID,
			ComputerID:    term.ComputerID,
			WorkspacePath: term.Cwd,
			ResourceLocks: locks,
		})
	}
	occupancy = append(occupancy, raw.ExtraOccupancy...)

	// 7. Apply account-owned queue-after rules onto edges & blockedBy, strictly
	// filtering to rules whose referenced nodes remain visible to this caller.
	cleanRules := make([]QueueRule, 0, len(rules))
	for _, rule := range rules {
		if _, hasA := nodesByID[rule.WaitForNodeID]; !hasA {
			continue
		}
		if _, hasB := nodesByID[rule.QueuedNodeID]; !hasB {
			continue
		}
		copied := cloneQueueRule(rule)
		copied.Note = SanitizeSingleLine(copied.Note, MaxNoteRunes)
		cleanRules = append(cleanRules, copied)
		if copied.Status == QueueRuleStatusQueued || copied.Status == QueueRuleStatusReady {
			target := nodesByID[copied.QueuedNodeID]
			target.BlockedBy = sortUnique(append(target.BlockedBy, copied.WaitForNodeID))
			nodesByID[copied.QueuedNodeID] = target
			addEdge(EdgeKindQueuedAfter, copied.WaitForNodeID, copied.QueuedNodeID, "queued after")
		}
	}
	sortQueueRules(cleanRules)

	// 7b. Apply account-owned live handoff wires onto edges and project any
	// awaiting_approval runs as red needs_you approval nodes blocking the target.
	cleanWires := make([]HandoffWire, 0, len(wires))
	for _, wire := range wires {
		srcNode, hasSrc := resolveVisibleEndpointNode(nodesByID, wire.Source)
		if !hasSrc {
			continue
		}
		dstNode, hasDst := resolveVisibleEndpointNode(nodesByID, wire.Target)
		if !hasDst {
			continue
		}
		copied := cloneHandoffWire(wire)
		copied.HandoffPromptTemplate = SanitizeMultiline(copied.HandoffPromptTemplate, MaxHandoffPromptRunes)
		cleanWires = append(cleanWires, copied)

		edgeLabel := "handoff (" + string(copied.Trigger) + ")"
		if !copied.Enabled {
			edgeLabel = "handoff (paused)"
		}
		if srcNode.ID != dstNode.ID {
			edgeKey := string(EdgeKindHandoffWire) + "\x00" + copied.WireID
			edgesByKey[edgeKey] = Edge{
				ID:         fmt.Sprintf("edge:%s:%s", EdgeKindHandoffWire, copied.WireID),
				FromNodeID: srcNode.ID,
				ToNodeID:   dstNode.ID,
				Kind:       EdgeKindHandoffWire,
				Label:      SanitizeSingleLine(edgeLabel, MaxLabelRunes),
			}
		}

		for _, pending := range copied.PendingRuns {
			if strings.TrimSpace(pending.ApprovalRequestID) == "" {
				continue
			}
			var apTitle, apSummary string
			switch pending.Status {
			case HandoffRunStatusAwaitingApproval:
				apTitle = "Handoff approval required"
				apSummary = "Awaiting owner approval for live handoff"
			case HandoffRunStatusAwaitingReview:
				apTitle = "Review required before handoff"
				apSummary = "Awaiting owner review (approve or send back)"
			case HandoffRunStatusNeedsYouEscalated:
				apTitle = "Review send-back limit reached"
				apSummary = "Send-back circuit breaker tripped; manual owner decision required"
			default:
				continue
			}
			apNodeID := ApprovalNodeID(pending.ApprovalRequestID)
			apNode := Node{
				ID:         apNodeID,
				Kind:       NodeKindApproval,
				Title:      apTitle,
				Status:     NodeStatusNeedsYou,
				Summary:    apSummary,
				RoomID:     dstNode.RoomID,
				AgentID:    dstNode.AgentID,
				ApprovalID: pending.ApprovalRequestID,
				BlockedBy:  []string{},
				Triggers:   []Trigger{},
				UpdatedAt:  nonZeroUTC(pending.UpdatedAt, nowUTC),
			}
			nodesByID[apNodeID] = apNode

			targetNode := nodesByID[dstNode.ID]
			targetNode.BlockedBy = sortUnique(append(targetNode.BlockedBy, apNodeID))
			targetNode.Status = NodeStatusNeedsYou
			nodesByID[dstNode.ID] = targetNode

			addEdge(EdgeKindApprovalFor, apNodeID, dstNode.ID, "approval required")
			addEdge(EdgeKindBlocks, apNodeID, dstNode.ID, "blocks")
		}
	}
	sortHandoffWires(cleanWires)

	// 8. Honest Conflict Radar: strictly active overlapping signals only.
	filteredOccupancy := make([]OccupancySignal, 0, len(occupancy))
	for _, sig := range occupancy {
		if _, exists := nodesByID[sig.NodeID]; exists {
			filteredOccupancy = append(filteredOccupancy, sig)
		}
	}
	conflicts := DetectConflicts(filteredOccupancy)
	for _, cfl := range conflicts {
		addEdge(EdgeKindConflict, cfl.NodeA, cfl.NodeB, string(cfl.ReasonKind))
	}

	// Materialize deterministic sorted slices, filtering edges to live nodes.
	nodes := make([]Node, 0, len(nodesByID))
	for _, n := range nodesByID {
		if n.BlockedBy == nil {
			n.BlockedBy = []string{}
		}
		if n.Triggers == nil {
			n.Triggers = []Trigger{}
		}
		nodes = append(nodes, n)
	}
	sort.Slice(nodes, func(i, j int) bool {
		if nodes[i].Kind != nodes[j].Kind {
			return nodes[i].Kind < nodes[j].Kind
		}
		return nodes[i].ID < nodes[j].ID
	})

	edges := make([]Edge, 0, len(edgesByKey))
	for _, edge := range edgesByKey {
		if _, okA := nodesByID[edge.FromNodeID]; !okA {
			continue
		}
		if _, okB := nodesByID[edge.ToNodeID]; !okB {
			continue
		}
		edges = append(edges, edge)
	}
	sort.Slice(edges, func(i, j int) bool {
		return edges[i].ID < edges[j].ID
	})

	cleanZones := make([]ProjectZone, 0, len(zones))
	for _, z := range zones {
		if z.IsArchived() {
			continue
		}
		copied := z
		copied.Title = SanitizeSingleLine(z.Title, MaxZoneTitleRunes)
		if copied.SharedWikiRefs == nil {
			copied.SharedWikiRefs = []ZoneWikiRef{}
		}
		if copied.MemberRoomIDs == nil {
			copied.MemberRoomIDs = []string{}
		}
		if copied.MemberAgentIDs == nil {
			copied.MemberAgentIDs = []string{}
		}
		copied.MountedSlotCount = computeZoneMountedSlotCount(copied)
		cleanZones = append(cleanZones, copied)
	}
	sortProjectZones(cleanZones)

	revision := computeSnapshotRevision(nodes, edges, conflicts, cleanRules, cleanWires, cleanZones, normalizedLayout)

	return Snapshot{
		GeneratedAt:  nowUTC,
		Revision:     revision,
		Nodes:        nodes,
		Edges:        edges,
		Conflicts:    conflicts,
		QueueRules:   cleanRules,
		HandoffWires: cleanWires,
		Zones:        cleanZones,
		Layout:       normalizedLayout,
	}
}

func deriveTaskStatus(tk TaskRecord, hasApproval, hasBlockedTerminal bool) NodeStatus {
	execStatus := strings.ToLower(strings.TrimSpace(tk.ExecutionStatus))
	runStatus := strings.ToLower(strings.TrimSpace(tk.ActiveRunStatus))
	state := strings.ToLower(strings.TrimSpace(tk.State))

	if hasApproval || hasBlockedTerminal || execStatus == "waiting_for_approval" {
		return NodeStatusNeedsYou
	}
	if runStatus == "running" {
		return NodeStatusWorking
	}
	if state == "resolved" {
		if strings.EqualFold(tk.Resolution, "failed") || execStatus == "failed" {
			return NodeStatusError
		}
		return NodeStatusDone
	}
	if runStatus == "failed" || execStatus == "failed" {
		return NodeStatusError
	}
	if runStatus == "queued" || execStatus == "queued" {
		return NodeStatusWaiting
	}
	if execStatus == "running" || state == "in_progress" {
		return NodeStatusWorking
	}
	return NodeStatusWaiting
}

// approvalCategoryTemplates maps DecisionKind values to minimal-disclosure
// fixed templates that never expose private prompts, paths, or raw intent enums.
func approvalCategoryTemplates(decisionKind string) (title, summary string) {
	switch strings.ToLower(strings.TrimSpace(decisionKind)) {
	case "question":
		return "Question awaiting reply", "Waiting for human response"
	case "runtime_permission":
		return "Runtime permission approval", "Awaiting runtime permission decision"
	case "computer_permission":
		return "Computer permission approval", "Awaiting computer permission decision"
	case "cli_action_confirmation":
		return "CLI action confirmation", "Awaiting CLI action confirmation"
	case "connector_write":
		return "Connector write approval", "Awaiting external write approval"
	case "agent_change":
		return "Agent change approval", "Awaiting agent configuration decision"
	case "room_creation":
		return "Room creation approval", "Awaiting room creation decision"
	case "external_access_request":
		return "External access approval", "Awaiting external access decision"
	case "secure_form":
		return "Secure form awaiting input", "Awaiting human form submission"
	case "web_site_auth", "connection_auth", "browser_connection", "provider_key", "search_key":
		return "Connection setup approval", "Awaiting connection authorization"
	default:
		return "Pending approval", "Awaiting human approval"
	}
}

func deriveTaskSummary(tk TaskRecord, status NodeStatus, approvalCount, terminalCount int) string {
	switch status {
	case NodeStatusNeedsYou:
		if approvalCount > 0 {
			return fmt.Sprintf("Waiting for %d approval(s)", approvalCount)
		}
		if terminalCount > 0 {
			return "Blocked terminal awaiting human input"
		}
		if reason := SanitizeSingleLine(tk.WaitReason, 160); reason != "" {
			return "Needs you: " + reason
		}
		return "Waiting for human action"
	case NodeStatusWorking:
		if tk.BranchRef != "" {
			return "In progress on branch " + SanitizeSingleLine(tk.BranchRef, 80)
		}
		return "In progress"
	case NodeStatusDone:
		if tk.Resolution != "" {
			return "Resolved (" + SanitizeSingleLine(tk.Resolution, 40) + ")"
		}
		return "Completed"
	case NodeStatusError:
		if tk.ExecutionReasonCode != "" {
			return "Failed (" + SanitizeSingleLine(tk.ExecutionReasonCode, 64) + ")"
		}
		return "Execution failed"
	default:
		if reason := SanitizeSingleLine(tk.WaitReason, 160); reason != "" {
			return "Waiting: " + reason
		}
		return "Queued / waiting"
	}
}

func deriveAutomationTriggerSource(auto AutomationRecord) string {
	if src := strings.TrimSpace(auto.WaitEventSource); src != "" {
		return "event:" + src
	}
	if cadence := strings.TrimSpace(auto.CadenceKind); cadence != "" {
		return "schedule:" + cadence
	}
	return "manual"
}

func deriveAutomationDeliveryTarget(auto AutomationRecord) string {
	mode := strings.TrimSpace(auto.ResultsToMode)
	target := strings.TrimSpace(auto.ResultsToTarget)
	switch {
	case mode != "" && target != "":
		return mode + ":" + target
	case target != "":
		return target
	case mode != "":
		return mode
	case auto.RoomID != "":
		return "room:" + auto.RoomID
	default:
		return "room"
	}
}

func computeSnapshotRevision(nodes []Node, edges []Edge, conflicts []Conflict, rules []QueueRule, wires []HandoffWire, zones []ProjectZone, layout Layout) string {
	payload := struct {
		Nodes        []Node        `json:"nodes"`
		Edges        []Edge        `json:"edges"`
		Conflicts    []Conflict    `json:"conflicts"`
		QueueRules   []QueueRule   `json:"queueRules"`
		HandoffWires []HandoffWire `json:"handoffWires"`
		Zones        []ProjectZone `json:"zones,omitempty"`
		Layout       Layout        `json:"layout"`
	}{
		Nodes:        nodes,
		Edges:        edges,
		Conflicts:    conflicts,
		QueueRules:   rules,
		HandoffWires: wires,
		Zones:        zones,
		Layout:       layout,
	}
	encoded, _ := json.Marshal(payload)
	sum := sha256.Sum256(encoded)
	return "rev_" + hex.EncodeToString(sum[:8])
}

func nonZeroUTC(ts, fallback time.Time) time.Time {
	if ts.IsZero() {
		return fallback.UTC()
	}
	return ts.UTC()
}

func appendUnique(items []string, candidate string) []string {
	if candidate == "" {
		return items
	}
	for _, existing := range items {
		if existing == candidate {
			return items
		}
	}
	return append(items, candidate)
}

func sortUnique(items []string) []string {
	if len(items) == 0 {
		return []string{}
	}
	seen := make(map[string]struct{}, len(items))
	out := make([]string, 0, len(items))
	for _, item := range items {
		trimmed := strings.TrimSpace(item)
		if trimmed == "" {
			continue
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	sort.Strings(out)
	return out
}
