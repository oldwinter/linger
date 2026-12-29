package opscanvas

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

// LayoutConflictError reports that a conditional layout save observed a newer
// persisted layout concurrency token inside the shared storage lock.
type LayoutConflictError struct {
	CurrentToken string
}

func (e *LayoutConflictError) Error() string {
	return "ops canvas layout changed before save"
}

// SaveLayoutConditionalOptions configures conditional persisted-layout CAS and
// optional non-destructive preservation of persisted nodes/group members that
// were not visible in the caller's snapshot when the layout edit was projected.
type SaveLayoutConditionalOptions struct {
	ExpectedToken    string
	HasKnownNodeIDs  bool
	KnownNodeIDs     []string
	HasKnownGroupIDs bool
	KnownGroupIDs    []string
}

// ComputeLayoutConcurrencyToken computes a deterministic 64-char lowercase hex
// SHA-256 token strictly over the canonical persisted Layout document
// (version, viewMode, viewport, sorted node geometries, sorted group frames
// with sorted deduplicated nodeIds). Volatile timestamps (UpdatedAt) and live
// DB topology/status fields are excluded so the token is 100% atomic with the
// shared layout file lock and cannot drift from the persisted layout payload.
func ComputeLayoutConcurrencyToken(layout Layout) (string, error) {
	type layoutNodeEntry struct {
		ID     string  `json:"id"`
		X      float64 `json:"x"`
		Y      float64 `json:"y"`
		Width  float64 `json:"width"`
		Height float64 `json:"height"`
	}
	type layoutGroupSig struct {
		ID      string   `json:"id"`
		Label   string   `json:"label"`
		X       float64  `json:"x"`
		Y       float64  `json:"y"`
		Width   float64  `json:"width"`
		Height  float64  `json:"height"`
		Color   string   `json:"color"`
		NodeIDs []string `json:"nodeIds"`
	}
	type layoutSig struct {
		Version  int               `json:"version"`
		ViewMode string            `json:"viewMode"`
		Viewport *Viewport         `json:"viewport"`
		Nodes    []layoutNodeEntry `json:"nodes"`
		Groups   []layoutGroupSig  `json:"groups"`
	}

	version := layout.Version
	if version < 1 {
		version = 1
	}
	viewMode := layout.ViewMode
	if !ValidViewMode(viewMode) {
		viewMode = ViewModeTopology
	}

	layoutNodes := make([]layoutNodeEntry, 0, len(layout.Nodes))
	for id, g := range layout.Nodes {
		layoutNodes = append(layoutNodes, layoutNodeEntry{
			ID:     id,
			X:      g.X,
			Y:      g.Y,
			Width:  g.Width,
			Height: g.Height,
		})
	}
	sort.Slice(layoutNodes, func(i, j int) bool { return layoutNodes[i].ID < layoutNodes[j].ID })

	layoutGroups := make([]layoutGroupSig, 0, len(layout.Groups))
	for _, g := range layout.Groups {
		nodeIDs := make([]string, 0, len(g.NodeIDs))
		if len(g.NodeIDs) > 0 {
			seen := make(map[string]struct{}, len(g.NodeIDs))
			for _, id := range g.NodeIDs {
				trimmed := strings.TrimSpace(id)
				if trimmed == "" {
					continue
				}
				if _, dup := seen[trimmed]; dup {
					continue
				}
				seen[trimmed] = struct{}{}
				nodeIDs = append(nodeIDs, trimmed)
			}
			sort.Strings(nodeIDs)
		}
		layoutGroups = append(layoutGroups, layoutGroupSig{
			ID:      g.ID,
			Label:   g.Label,
			X:       g.X,
			Y:       g.Y,
			Width:   g.Width,
			Height:  g.Height,
			Color:   g.Color,
			NodeIDs: nodeIDs,
		})
	}
	sort.Slice(layoutGroups, func(i, j int) bool { return layoutGroups[i].ID < layoutGroups[j].ID })

	payload := layoutSig{
		Version:  version,
		ViewMode: string(viewMode),
		Viewport: layout.Viewport,
		Nodes:    layoutNodes,
		Groups:   layoutGroups,
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return "", fmt.Errorf("encode ops canvas layout concurrency token: %w", err)
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:]), nil
}

// ComputeConcurrencyToken returns the canonical persisted-layout concurrency
// token for a snapshot.
func ComputeConcurrencyToken(snap Snapshot) (string, error) {
	return ComputeLayoutConcurrencyToken(snap.Layout)
}

// CurrentLayoutConcurrencyToken loads the persisted layout inside the shared
// storage lock and returns its exact strong concurrency token.
func (s *Service) CurrentLayoutConcurrencyToken(ctx context.Context, scope Scope) (string, error) {
	if s == nil || s.store == nil {
		return "", ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return "", err
	}
	now := s.now().UTC()
	var token string
	if err := s.store.withLayoutLockCtx(ctx, scope.TenantID, scope.AccountID, func() error {
		existing, err := s.store.LoadLayout(scope.TenantID, scope.AccountID, now)
		if err != nil {
			return err
		}
		tok, tokErr := ComputeLayoutConcurrencyToken(existing)
		if tokErr != nil {
			return tokErr
		}
		token = tok
		return nil
	}); err != nil {
		return "", err
	}
	return token, nil
}

func mergePreservedUnseenLayout(existing, incoming Layout, opts SaveLayoutConditionalOptions) Layout {
	if !opts.HasKnownNodeIDs && !opts.HasKnownGroupIDs {
		return incoming
	}
	knownNodes := make(map[string]struct{}, len(opts.KnownNodeIDs))
	if opts.HasKnownNodeIDs {
		for _, rawID := range opts.KnownNodeIDs {
			if id := strings.TrimSpace(rawID); id != "" {
				knownNodes[id] = struct{}{}
			}
		}
	}
	knownGroups := make(map[string]struct{}, len(opts.KnownGroupIDs))
	if opts.HasKnownGroupIDs {
		for _, rawID := range opts.KnownGroupIDs {
			if id := strings.TrimSpace(rawID); id != "" {
				knownGroups[id] = struct{}{}
			}
		}
	}

	merged := cloneLayout(incoming)
	if merged.Nodes == nil {
		merged.Nodes = make(map[string]NodeGeometry, len(existing.Nodes))
	}
	if opts.HasKnownNodeIDs {
		for nodeID, savedGeom := range existing.Nodes {
			if _, inIncoming := merged.Nodes[nodeID]; inIncoming {
				continue
			}
			if _, wasKnown := knownNodes[nodeID]; wasKnown {
				continue
			}
			merged.Nodes[nodeID] = savedGeom
		}
	}

	existingGroupsByID := make(map[string]GroupGeometry, len(existing.Groups))
	for _, g := range existing.Groups {
		existingGroupsByID[g.ID] = g
	}
	incomingGroupIDs := make(map[string]struct{}, len(merged.Groups))
	// [R21 P2-2]: Track ONLY nodes newly assigned into an incoming group
	// (absent from that group's persisted membership) so pre-existing
	// overlapping memberships across visible group V and unseen group U are
	// never stripped on an unrelated save!
	newlyAssignedInIncomingGroups := make(map[string]struct{})
	for i := range merged.Groups {
		g := &merged.Groups[i]
		incomingGroupIDs[g.ID] = struct{}{}
		prev, existed := existingGroupsByID[g.ID]
		prevMemberSet := make(map[string]struct{}, len(prev.NodeIDs))
		if existed {
			for _, id := range prev.NodeIDs {
				prevMemberSet[id] = struct{}{}
			}
		}
		for _, id := range g.NodeIDs {
			if _, alreadyInGroup := prevMemberSet[id]; !alreadyInGroup {
				newlyAssignedInIncomingGroups[id] = struct{}{}
			}
		}
		if !opts.HasKnownNodeIDs {
			continue
		}
		if !existed || len(prev.NodeIDs) == 0 {
			continue
		}
		memberSet := make(map[string]struct{}, len(g.NodeIDs))
		for _, id := range g.NodeIDs {
			memberSet[id] = struct{}{}
		}
		for _, prevMember := range prev.NodeIDs {
			if _, present := memberSet[prevMember]; present {
				continue
			}
			if _, wasKnown := knownNodes[prevMember]; wasKnown {
				continue
			}
			g.NodeIDs = append(g.NodeIDs, prevMember)
			memberSet[prevMember] = struct{}{}
		}
		sort.Strings(g.NodeIDs)
	}

	// [R20 P2-02 / R21 P2-2]: Preserve omitted persisted group frames cleanly
	// across BOTH full and partial knownNodeIds/knownGroupIds envelopes:
	//  - When HasKnownGroupIDs is true: ANY persisted group absent from
	//    knownGroupIds is preserved regardless of member count (empty 0-member
	//    frames and frames containing exclusively known nodes both survive!),
	//    dropping only members explicitly newly reassigned by the client into
	//    an incoming group (preserving pre-existing overlapping memberships).
	//  - When HasKnownGroupIDs is false and HasKnownNodeIDs is true: preserve
	//    omitted groups carrying unseen node memberships with those unseen
	//    members intact.
	for _, prev := range existing.Groups {
		if _, inIncoming := incomingGroupIDs[prev.ID]; inIncoming {
			continue
		}
		if opts.HasKnownGroupIDs {
			if _, wasKnownGroup := knownGroups[prev.ID]; wasKnownGroup {
				continue
			}
			keptMembers := make([]string, 0, len(prev.NodeIDs))
			for _, memberID := range prev.NodeIDs {
				if _, reassigned := newlyAssignedInIncomingGroups[memberID]; reassigned {
					continue
				}
				keptMembers = append(keptMembers, memberID)
			}
			sort.Strings(keptMembers)
			preserved := prev
			preserved.NodeIDs = keptMembers
			merged.Groups = append(merged.Groups, preserved)
			continue
		}
		if opts.HasKnownNodeIDs {
			unseenMembers := make([]string, 0, len(prev.NodeIDs))
			for _, memberID := range prev.NodeIDs {
				if _, wasKnown := knownNodes[memberID]; !wasKnown {
					unseenMembers = append(unseenMembers, memberID)
				}
			}
			if len(unseenMembers) == 0 {
				continue
			}
			sort.Strings(unseenMembers)
			preserved := prev
			preserved.NodeIDs = unseenMembers
			merged.Groups = append(merged.Groups, preserved)
		}
	}
	return merged
}

// SaveLayoutConditional atomically validates, checks opts.ExpectedToken (when
// non-empty) against the persisted layout inside the cross-instance/cross-
// process shared layout file lock, non-destructively preserves unseen persisted
// node geometries and group frames/memberships when opts.HasKnownNodeIDs or
// opts.HasKnownGroupIDs is true, writes the merged layout, and computes the
// exact post-save concurrency token directly from the committed layout before
// releasing the lock.
//
// When opts.ExpectedToken is empty, executes a backward-compatible unconditional
// save under the exact same shared storage lock and still returns the exact
// committed post-save concurrency token.
func (s *Service) SaveLayoutConditional(
	ctx context.Context,
	scope Scope,
	input Layout,
	opts SaveLayoutConditionalOptions,
) (Layout, string, error) {
	if s == nil || s.store == nil {
		return Layout{}, "", ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return Layout{}, "", err
	}
	expectedToken := strings.TrimSpace(opts.ExpectedToken)

	now := s.now().UTC()
	normalizedInput, initialEncoded, err := prepareEncodedLayout(scope.TenantID, scope.AccountID, input, now)
	if err != nil {
		return Layout{}, "", err
	}

	var saved Layout
	var postSaveToken string
	lockErr := s.store.withLayoutLockCtx(ctx, scope.TenantID, scope.AccountID, func() error {
		var existingLayout Layout
		needExisting := expectedToken != "" || opts.HasKnownNodeIDs || opts.HasKnownGroupIDs
		if needExisting {
			var loadErr error
			existingLayout, loadErr = s.store.LoadLayout(scope.TenantID, scope.AccountID, now)
			if loadErr != nil {
				return loadErr
			}
		}
		if expectedToken != "" {
			currentToken, tokErr := ComputeLayoutConcurrencyToken(existingLayout)
			if tokErr != nil {
				return tokErr
			}
			if currentToken != expectedToken {
				return &LayoutConflictError{CurrentToken: currentToken}
			}
		}

		finalLayout := normalizedInput
		finalEncoded := initialEncoded
		if opts.HasKnownNodeIDs || opts.HasKnownGroupIDs {
			merged := mergePreservedUnseenLayout(existingLayout, normalizedInput, opts)
			var prepErr error
			finalLayout, finalEncoded, prepErr = prepareEncodedLayout(scope.TenantID, scope.AccountID, merged, now)
			if prepErr != nil {
				return prepErr
			}
		}

		if writeErr := s.store.writePreparedLayoutLocked(scope.TenantID, scope.AccountID, finalLayout, finalEncoded); writeErr != nil {
			return writeErr
		}
		saved = cloneLayout(finalLayout)
		tok, tokErr := ComputeLayoutConcurrencyToken(saved)
		if tokErr != nil {
			return tokErr
		}
		postSaveToken = tok
		return nil
	})
	if lockErr != nil {
		return Layout{}, "", lockErr
	}

	if s.publisher != nil {
		s.publisher(ctx, scope.TenantID)
	}
	return saved, postSaveToken, nil
}

// SaveLayout validates and atomically persists the caller's canvas layout in
// tenant-and-account isolated 0600 sidecar storage and broadcasts an invalidation hint.
func (s *Service) SaveLayout(ctx context.Context, scope Scope, input Layout) (Layout, error) {
	if s == nil || s.store == nil {
		return Layout{}, ErrUnavailable
	}
	if err := validateScope(scope); err != nil {
		return Layout{}, err
	}
	saved, err := s.store.SaveLayout(scope.TenantID, scope.AccountID, input, s.now().UTC())
	if err != nil {
		return Layout{}, err
	}
	if s.publisher != nil {
		s.publisher(ctx, scope.TenantID)
	}
	return saved, nil
}
