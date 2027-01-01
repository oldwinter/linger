package app

import (
	"github.com/simplexai-labs/linger/apps/teamhub/internal/opscanvas"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func fromPublicOpsCanvasLayoutRequest(req httpapi.OpsCanvasLayoutUpdateRequest) opscanvas.Layout {
	layout := opscanvas.Layout{
		Nodes:  make(map[string]opscanvas.NodeGeometry, len(req.Nodes)),
		Groups: []opscanvas.GroupGeometry{},
	}
	if req.Version != nil {
		layout.Version = *req.Version
	}
	if req.ViewMode != nil {
		layout.ViewMode = opscanvas.ViewMode(*req.ViewMode)
	}
	for id, g := range req.Nodes {
		layout.Nodes[id] = opscanvas.NodeGeometry{
			X:      g.X,
			Y:      g.Y,
			Width:  g.Width,
			Height: g.Height,
		}
	}
	if req.Groups != nil {
		layout.Groups = make([]opscanvas.GroupGeometry, 0, len(*req.Groups))
		for _, g := range *req.Groups {
			item := opscanvas.GroupGeometry{
				ID:     g.Id,
				Label:  g.Label,
				X:      g.X,
				Y:      g.Y,
				Width:  g.Width,
				Height: g.Height,
			}
			if g.Color != nil {
				item.Color = *g.Color
			}
			if g.NodeIds != nil {
				item.NodeIDs = append([]string(nil), (*g.NodeIds)...)
			}
			layout.Groups = append(layout.Groups, item)
		}
	}
	if req.Viewport != nil {
		layout.Viewport = &opscanvas.Viewport{
			X:    req.Viewport.X,
			Y:    req.Viewport.Y,
			Zoom: req.Viewport.Zoom,
		}
	}
	return layout
}

func toPublicOpsCanvasSnapshot(snap opscanvas.Snapshot) httpapi.OpsCanvasSnapshotResponse {
	nodes := make([]httpapi.OpsCanvasNode, 0, len(snap.Nodes))
	for _, n := range snap.Nodes {
		blockedBy := n.BlockedBy
		if blockedBy == nil {
			blockedBy = []string{}
		}
		triggers := make([]httpapi.OpsCanvasTrigger, 0, len(n.Triggers))
		for _, t := range n.Triggers {
			item := httpapi.OpsCanvasTrigger{
				Source: t.Source,
			}
			if t.TargetRoomID != "" {
				v := t.TargetRoomID
				item.TargetRoomId = &v
			}
			if t.TargetAgentID != "" {
				v := t.TargetAgentID
				item.TargetAgentId = &v
			}
			if t.DeliveryTarget != "" {
				v := t.DeliveryTarget
				item.DeliveryTarget = &v
			}
			triggers = append(triggers, item)
		}
		item := httpapi.OpsCanvasNode{
			Id:        n.ID,
			Kind:      httpapi.OpsCanvasNodeKind(n.Kind),
			Title:     n.Title,
			Status:    httpapi.OpsCanvasNodeStatus(n.Status),
			Summary:   n.Summary,
			BlockedBy: blockedBy,
			Triggers:  triggers,
			UpdatedAt: n.UpdatedAt.UTC(),
		}
		if n.RoomID != "" {
			v := n.RoomID
			item.RoomId = &v
		}
		if n.TaskID != "" {
			v := n.TaskID
			item.TaskId = &v
		}
		if n.ApprovalID != "" {
			v := n.ApprovalID
			item.ApprovalId = &v
		}
		if n.AgentID != "" {
			v := n.AgentID
			item.AgentId = &v
		}
		if n.ParentRoomID != "" {
			v := n.ParentRoomID
			item.ParentRoomId = &v
		}
		if n.RunID != "" {
			v := n.RunID
			item.RunId = &v
		}
		if n.AutomationID != "" {
			v := n.AutomationID
			item.AutomationId = &v
		}
		nodes = append(nodes, item)
	}

	edges := make([]httpapi.OpsCanvasEdge, 0, len(snap.Edges))
	for _, e := range snap.Edges {
		item := httpapi.OpsCanvasEdge{
			Id:         e.ID,
			FromNodeId: e.FromNodeID,
			ToNodeId:   e.ToNodeID,
			Kind:       httpapi.OpsCanvasEdgeKind(e.Kind),
		}
		if e.Label != "" {
			v := e.Label
			item.Label = &v
		}
		edges = append(edges, item)
	}

	conflicts := make([]httpapi.OpsCanvasConflict, 0, len(snap.Conflicts))
	for _, cfl := range snap.Conflicts {
		conflicts = append(conflicts, httpapi.OpsCanvasConflict{
			ConflictId:  cfl.ConflictID,
			NodeA:       cfl.NodeA,
			NodeB:       cfl.NodeB,
			ReasonKind:  httpapi.OpsCanvasConflictReasonKind(cfl.ReasonKind),
			ResourceKey: cfl.ResourceKey,
			Severity:    httpapi.OpsCanvasConflictSeverity(cfl.Severity),
		})
	}

	queueRules := make([]httpapi.OpsCanvasQueueRule, 0, len(snap.QueueRules))
	for _, r := range snap.QueueRules {
		queueRules = append(queueRules, toPublicOpsCanvasQueueRule(r))
	}

	handoffWires := make([]httpapi.OpsCanvasHandoffWire, 0, len(snap.HandoffWires))
	for _, w := range snap.HandoffWires {
		handoffWires = append(handoffWires, toPublicOpsCanvasHandoffWire(w))
	}

	zones := make([]httpapi.OpsCanvasProjectZone, 0, len(snap.Zones))
	for _, z := range snap.Zones {
		zones = append(zones, toPublicOpsCanvasProjectZone(z))
	}

	return httpapi.OpsCanvasSnapshotResponse{
		GeneratedAt:  snap.GeneratedAt.UTC(),
		Revision:     snap.Revision,
		Nodes:        nodes,
		Edges:        edges,
		Conflicts:    conflicts,
		QueueRules:   queueRules,
		HandoffWires: &handoffWires,
		Zones:        &zones,
		Layout:       toPublicOpsCanvasLayout(snap.Layout),
	}
}

func toPublicOpsCanvasHandoffRunReceipt(r opscanvas.HandoffRunReceipt) httpapi.OpsCanvasHandoffRunReceipt {
	out := httpapi.OpsCanvasHandoffRunReceipt{
		OperationId: r.OperationID,
		Status:      httpapi.OpsCanvasHandoffRunStatus(r.Status),
		HopCount:    r.HopCount,
		UpdatedAt:   r.UpdatedAt.UTC(),
	}
	if r.ChainID != "" {
		v := r.ChainID
		out.ChainId = &v
	}
	if r.ReasonCode != "" {
		v := r.ReasonCode
		out.ReasonCode = &v
	}
	if r.Message != "" {
		v := r.Message
		out.Message = &v
	}
	if r.ApprovalRequestID != "" {
		v := r.ApprovalRequestID
		out.ApprovalRequestId = &v
	}
	if r.SendBackCount > 0 {
		v := r.SendBackCount
		out.SendBackCount = &v
	}
	if r.SendBackLimit > 0 {
		v := r.SendBackLimit
		out.SendBackLimit = &v
	}
	if r.CircuitBreakerTripped {
		v := true
		out.CircuitBreakerTripped = &v
	}
	if r.LastSendBackFeedback != "" {
		v := r.LastSendBackFeedback
		out.LastSendBackFeedback = &v
	}
	if r.LastSendBackReason != "" {
		v := r.LastSendBackReason
		out.LastSendBackReason = &v
	}
	if len(r.SendBackHistory) > 0 {
		hist := make([]httpapi.OpsCanvasHandoffSendBackRecord, 0, len(r.SendBackHistory))
		for _, item := range r.SendBackHistory {
			rec := httpapi.OpsCanvasHandoffSendBackRecord{
				Attempt:  item.Attempt,
				Feedback: item.Feedback,
				SentAt:   item.SentAt.UTC(),
			}
			if item.SendBackOperationID != "" {
				v := item.SendBackOperationID
				rec.SendBackOperationId = &v
			}
			if item.Reason != "" {
				v := item.Reason
				rec.Reason = &v
			}
			hist = append(hist, rec)
		}
		out.SendBackHistory = &hist
	}
	return out
}

func toPublicOpsCanvasHandoffWire(w opscanvas.HandoffWire) httpapi.OpsCanvasHandoffWire {
	pending := make([]httpapi.OpsCanvasHandoffRunReceipt, 0, len(w.PendingRuns))
	for _, r := range w.PendingRuns {
		pending = append(pending, toPublicOpsCanvasHandoffRunReceipt(r))
	}
	youReview := w.YouReview
	sendBackLimit := w.SendBackLimit
	if sendBackLimit <= 0 {
		sendBackLimit = opscanvas.DefaultSendBackLimit
	}
	out := httpapi.OpsCanvasHandoffWire{
		WireId: w.WireID,
		Source: httpapi.OpsCanvasHandoffSource{
			Kind: httpapi.OpsCanvasHandoffSourceKind(w.Source.Kind),
			Id:   w.Source.ID,
		},
		Target: httpapi.OpsCanvasHandoffTarget{
			Kind: httpapi.OpsCanvasHandoffTargetKind(w.Target.Kind),
			Id:   w.Target.ID,
		},
		Trigger:               httpapi.OpsCanvasHandoffTrigger(w.Trigger),
		HandoffPromptTemplate: w.HandoffPromptTemplate,
		RequireOwnerApproval:  w.RequireOwnerApproval,
		YouReview:             &youReview,
		SendBackLimit:         &sendBackLimit,
		Enabled:               w.Enabled,
		MaxHops:               w.MaxHops,
		PendingRuns:           pending,
		CreatedAt:             w.CreatedAt.UTC(),
		UpdatedAt:             w.UpdatedAt.UTC(),
	}
	if w.WorkflowTemplateID != "" {
		v := w.WorkflowTemplateID
		out.WorkflowTemplateId = &v
	}
	if w.SourceStepID != "" {
		v := w.SourceStepID
		out.SourceStepId = &v
	}
	if w.TargetStepID != "" {
		v := w.TargetStepID
		out.TargetStepId = &v
	}
	if w.HandIn != "" {
		v := w.HandIn
		out.HandIn = &v
	}
	if w.OperationID != "" {
		v := w.OperationID
		out.OperationId = &v
	}
	if w.LastRunReceipt != nil {
		receipt := toPublicOpsCanvasHandoffRunReceipt(*w.LastRunReceipt)
		out.LastRunReceipt = &receipt
	}
	return out
}

func toPublicOpsCanvasQueueRule(r opscanvas.QueueRule) httpapi.OpsCanvasQueueRule {
	out := httpapi.OpsCanvasQueueRule{
		RuleId:        r.RuleID,
		OperationId:   r.OperationID,
		WaitForNodeId: r.WaitForNodeID,
		QueuedNodeId:  r.QueuedNodeID,
		Status:        httpapi.OpsCanvasQueueRuleStatus(r.Status),
		CreatedAt:     r.CreatedAt.UTC(),
		UpdatedAt:     r.UpdatedAt.UTC(),
	}
	if r.Note != "" {
		v := r.Note
		out.Note = &v
	}
	if r.TriggeredAt != nil {
		ts := r.TriggeredAt.UTC()
		out.TriggeredAt = &ts
	}
	if r.CancelledAt != nil {
		ts := r.CancelledAt.UTC()
		out.CancelledAt = &ts
	}
	return out
}

func toPublicOpsCanvasLayout(layout opscanvas.Layout) httpapi.OpsCanvasLayout {
	nodes := make(map[string]httpapi.OpsCanvasNodeGeometry, len(layout.Nodes))
	for id, g := range layout.Nodes {
		nodes[id] = httpapi.OpsCanvasNodeGeometry{
			X:      g.X,
			Y:      g.Y,
			Width:  g.Width,
			Height: g.Height,
		}
	}
	groups := make([]httpapi.OpsCanvasGroupGeometry, 0, len(layout.Groups))
	for _, g := range layout.Groups {
		item := httpapi.OpsCanvasGroupGeometry{
			Id:     g.ID,
			Label:  g.Label,
			X:      g.X,
			Y:      g.Y,
			Width:  g.Width,
			Height: g.Height,
		}
		if g.Color != "" {
			v := g.Color
			item.Color = &v
		}
		if len(g.NodeIDs) > 0 {
			ids := append([]string(nil), g.NodeIDs...)
			item.NodeIds = &ids
		}
		groups = append(groups, item)
	}
	out := httpapi.OpsCanvasLayout{
		Version:   layout.Version,
		ViewMode:  httpapi.OpsCanvasViewMode(layout.ViewMode),
		Nodes:     nodes,
		Groups:    groups,
		UpdatedAt: layout.UpdatedAt.UTC(),
	}
	if layout.Viewport != nil {
		out.Viewport = &httpapi.OpsCanvasViewport{
			X:    layout.Viewport.X,
			Y:    layout.Viewport.Y,
			Zoom: layout.Viewport.Zoom,
		}
	}
	return out
}

func toPublicObsidianCanvasDocument(doc opscanvas.ObsidianCanvasDocument) httpapi.ObsidianJsonCanvasDocument {
	nodes := make([]httpapi.ObsidianJsonCanvasNode, 0, len(doc.Nodes))
	for _, n := range doc.Nodes {
		item := httpapi.ObsidianJsonCanvasNode{
			Id:     n.ID,
			Type:   httpapi.ObsidianJsonCanvasNodeType(n.Type),
			X:      n.X,
			Y:      n.Y,
			Width:  n.Width,
			Height: n.Height,
		}
		if n.Color != "" {
			v := n.Color
			item.Color = &v
		}
		if n.Text != "" {
			v := n.Text
			item.Text = &v
		}
		if n.Label != "" {
			v := n.Label
			item.Label = &v
		}
		nodes = append(nodes, item)
	}
	edges := make([]httpapi.ObsidianJsonCanvasEdge, 0, len(doc.Edges))
	for _, e := range doc.Edges {
		item := httpapi.ObsidianJsonCanvasEdge{
			Id:       e.ID,
			FromNode: e.FromNode,
			ToNode:   e.ToNode,
		}
		if e.FromSide != "" {
			v := httpapi.ObsidianJsonCanvasSide(e.FromSide)
			item.FromSide = &v
		}
		if e.FromEnd != "" {
			v := httpapi.ObsidianJsonCanvasEnd(e.FromEnd)
			item.FromEnd = &v
		}
		if e.ToSide != "" {
			v := httpapi.ObsidianJsonCanvasSide(e.ToSide)
			item.ToSide = &v
		}
		if e.ToEnd != "" {
			v := httpapi.ObsidianJsonCanvasEnd(e.ToEnd)
			item.ToEnd = &v
		}
		if e.Color != "" {
			v := e.Color
			item.Color = &v
		}
		if e.Label != "" {
			v := e.Label
			item.Label = &v
		}
		edges = append(edges, item)
	}
	return httpapi.ObsidianJsonCanvasDocument{
		Nodes: nodes,
		Edges: edges,
	}
}
