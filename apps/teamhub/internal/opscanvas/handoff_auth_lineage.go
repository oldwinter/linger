package opscanvas

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"
)

const inLockEndpointLookupTimeout = 5 * time.Second

func withBoundedTimeout(ctx context.Context, limit time.Duration) (context.Context, context.CancelFunc) {
	if ctx == nil {
		ctx = context.Background()
	}
	if limit <= 0 {
		limit = inLockEndpointLookupTimeout
	}
	if deadline, ok := ctx.Deadline(); ok && time.Until(deadline) <= limit {
		return ctx, func() {}
	}
	return context.WithTimeout(ctx, limit)
}

// withBoundedInLockLookupTimeout ensures endpoint authorization lookups run
// under a bounded deadline ceiling (<= inLockEndpointLookupTimeout) when
// invoked inside per-tenant wire locks, while preserving any tighter caller
// deadline.
func withBoundedInLockLookupTimeout(ctx context.Context) (context.Context, context.CancelFunc) {
	return withBoundedTimeout(ctx, inLockEndpointLookupTimeout)
}

func (e *handoffWireEngine) inLockLookupLimit() time.Duration {
	if e != nil && e.inLockLookupTimeout > 0 {
		return e.inLockLookupTimeout
	}
	return inLockEndpointLookupTimeout
}

func (e *handoffWireEngine) withInLockLookupTimeout(ctx context.Context) (context.Context, context.CancelFunc) {
	return withBoundedTimeout(ctx, e.inLockLookupLimit())
}

type endpointAuthorizerFn func(ctx context.Context, scope Scope, endpoints []HandoffEndpoint) (map[string]bool, error)

func dedupeHandoffEndpoints(endpoints []HandoffEndpoint) []HandoffEndpoint {
	if len(endpoints) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(endpoints))
	out := make([]HandoffEndpoint, 0, len(endpoints))
	for _, ep := range endpoints {
		norm := ep.Normalize()
		key := norm.CanonicalNodeID()
		if key == "" {
			continue
		}
		if _, exists := seen[key]; exists {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, norm)
	}
	return out
}

func parseCanonicalHandoffEndpoint(canonical string) (HandoffEndpoint, bool) {
	kindStr, rawID, ok := strings.Cut(strings.TrimSpace(canonical), ":")
	if !ok || rawID == "" {
		return HandoffEndpoint{}, false
	}
	switch kindStr {
	case string(HandoffEndpointKindRoom), string(NodeKindSideChat):
		ep := HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: rawID}.Normalize()
		return ep, ep.ValidSource()
	case string(HandoffEndpointKindAgent):
		ep := HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: rawID}.Normalize()
		return ep, ep.ValidSource()
	case string(HandoffEndpointKindTask):
		ep := HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: rawID}.Normalize()
		return ep, ep.ValidSource()
	default:
		return HandoffEndpoint{}, false
	}
}

func (e *handoffWireEngine) SetEndpointAuthorizer(fn endpointAuthorizerFn) {
	e.cbMu.Lock()
	e.endpointAuthorizer = fn
	e.cbMu.Unlock()
}

func (e *handoffWireEngine) getEndpointAuthorizer() endpointAuthorizerFn {
	e.cbMu.RLock()
	defer e.cbMu.RUnlock()
	return e.endpointAuthorizer
}

func (e *handoffWireEngine) hasEndpointVerifier() bool {
	return e.getEndpointAuthorizer() != nil || e.getVisibleNodesLoader() != nil
}

func (e *handoffWireEngine) authorizeEndpoints(
	ctx context.Context,
	scope Scope,
	endpoints ...HandoffEndpoint,
) (map[string]bool, error) {
	authorizer := e.getEndpointAuthorizer()
	loader := e.getVisibleNodesLoader()
	if authorizer == nil && loader == nil {
		return nil, fmt.Errorf("%w: endpoint visibility verifier is not configured", ErrUnavailable)
	}
	unique := dedupeHandoffEndpoints(endpoints)
	if len(unique) == 0 {
		return map[string]bool{}, nil
	}
	lookupCtx, cancel := e.withInLockLookupTimeout(ctx)
	defer cancel()
	if authorizer != nil {
		authMap, err := authorizer(lookupCtx, scope, unique)
		if err != nil {
			return nil, err
		}
		if authMap == nil {
			return map[string]bool{}, nil
		}
		return authMap, nil
	}
	visible, err := loader(lookupCtx, scope)
	if err != nil {
		return nil, err
	}
	if visible == nil {
		visible = map[string]Node{}
	}
	authorized := make(map[string]bool, len(unique))
	for _, ep := range unique {
		authorized[ep.CanonicalNodeID()] = isEndpointAuthorized(visible, ep)
	}
	return authorized, nil
}

func (e *handoffWireEngine) authorizeEndpointsForMutation(
	ctx context.Context,
	scope Scope,
	fallbackVisible map[string]Node,
	endpoints ...HandoffEndpoint,
) (map[string]bool, error) {
	if e.hasEndpointVerifier() {
		return e.authorizeEndpoints(ctx, scope, endpoints...)
	}
	if fallbackVisible == nil {
		return nil, fmt.Errorf("%w: endpoint visibility verifier is not configured", ErrUnavailable)
	}
	unique := dedupeHandoffEndpoints(endpoints)
	authorized := make(map[string]bool, len(unique))
	for _, ep := range unique {
		authorized[ep.CanonicalNodeID()] = isEndpointAuthorized(fallbackVisible, ep)
	}
	return authorized, nil
}

func (e *handoffWireEngine) sanitizeCyclePath(
	ctx context.Context,
	scope Scope,
	path []string,
	fallbackVisible map[string]Node,
) ([]string, error) {
	if len(path) == 0 {
		return nil, nil
	}
	if !e.hasEndpointVerifier() {
		return sanitizeCyclePathForCaller(path, fallbackVisible), nil
	}
	endpoints := make([]HandoffEndpoint, 0, len(path))
	for _, node := range path {
		if ep, ok := parseCanonicalHandoffEndpoint(node); ok {
			endpoints = append(endpoints, ep)
		}
	}
	authMap, err := e.authorizeEndpoints(ctx, scope, endpoints...)
	if err != nil {
		return nil, fmt.Errorf("verify cycle path visibility: %w", err)
	}
	out := make([]string, len(path))
	for i, node := range path {
		if ep, ok := parseCanonicalHandoffEndpoint(node); ok && authMap[ep.CanonicalNodeID()] {
			out[i] = node
		} else {
			out[i] = "[restricted-node]"
		}
	}
	return out, nil
}

func resolveIncomingLineage(
	explicit *HandoffLineage,
	active []persistedActiveLineage,
	sourceKey string,
	lookupKeys []string,
) (HandoffLineage, string, string) {
	if explicit != nil {
		chainID := strings.TrimSpace(explicit.ChainID)
		if chainID == "" {
			chainID = newRandomHexID("hchain")
		}
		return HandoffLineage{
			ChainID:        chainID,
			HopCount:       max(0, explicit.HopCount),
			VisitedNodeIDs: append([]string(nil), explicit.VisitedNodeIDs...),
		}, "", ""
	}
	var best *persistedActiveLineage
	for i := range active {
		entry := &active[i]
		if !containsString(lookupKeys, entry.NodeKey) {
			continue
		}
		if best == nil ||
			entry.HopCount > best.HopCount ||
			(entry.HopCount == best.HopCount && len(entry.VisitedNodeIDs) > len(best.VisitedNodeIDs)) ||
			(entry.HopCount == best.HopCount && len(entry.VisitedNodeIDs) == len(best.VisitedNodeIDs) && entry.UpdatedAt.After(best.UpdatedAt)) {
			best = entry
		}
	}
	if best != nil {
		visited := append([]string(nil), best.VisitedNodeIDs...)
		for i := range active {
			entry := &active[i]
			if entry.ChainID == best.ChainID {
				for _, v := range entry.VisitedNodeIDs {
					visited = appendUnique(visited, v)
				}
			}
		}
		return HandoffLineage{
			ChainID:        best.ChainID,
			HopCount:       max(0, best.HopCount),
			VisitedNodeIDs: visited,
		}, best.ChainID, best.SourceWireID
	}
	return HandoffLineage{
		ChainID:        newRandomHexID("hchain"),
		HopCount:       0,
		VisitedNodeIDs: []string{sourceKey},
	}, "", ""
}

// upsertActiveLineage keys active lineage entries by (ChainID, NodeKey) so a
// fresh lower-hop dispatch into the same NodeKey can never overwrite or
// downgrade a higher-hop lineage marker. Bounded pruning preserves the highest
// hop-count entries per node and overall.
func upsertActiveLineage(entries []persistedActiveLineage, next persistedActiveLineage) []persistedActiveLineage {
	out := make([]persistedActiveLineage, 0, len(entries)+1)
	merged := false
	for _, entry := range entries {
		if entry.NodeKey == next.NodeKey && entry.ChainID == next.ChainID {
			if !merged {
				combined := entry
				if next.HopCount > combined.HopCount {
					combined.HopCount = next.HopCount
					combined.AccountID = next.AccountID
					combined.SourceWireID = next.SourceWireID
				} else if next.HopCount == combined.HopCount && !next.UpdatedAt.Before(combined.UpdatedAt) {
					combined.AccountID = next.AccountID
					combined.SourceWireID = next.SourceWireID
				}
				if next.UpdatedAt.After(combined.UpdatedAt) {
					combined.UpdatedAt = next.UpdatedAt
				}
				visited := append([]string(nil), entry.VisitedNodeIDs...)
				for _, v := range next.VisitedNodeIDs {
					visited = appendUnique(visited, v)
				}
				combined.VisitedNodeIDs = visited
				out = append(out, combined)
				merged = true
			}
			continue
		}
		out = append(out, entry)
	}
	if !merged {
		out = append(out, next)
	}
	return pruneBoundedActiveLineage(out)
}

func pruneBoundedActiveLineage(entries []persistedActiveLineage) []persistedActiveLineage {
	if len(entries) <= MaxActiveLineagePerNode && len(entries) <= MaxActiveLineageEntries {
		return entries
	}
	sorted := append([]persistedActiveLineage(nil), entries...)
	sort.Slice(sorted, func(i, j int) bool {
		if sorted[i].HopCount != sorted[j].HopCount {
			return sorted[i].HopCount > sorted[j].HopCount
		}
		if !sorted[i].UpdatedAt.Equal(sorted[j].UpdatedAt) {
			return sorted[i].UpdatedAt.After(sorted[j].UpdatedAt)
		}
		if sorted[i].NodeKey != sorted[j].NodeKey {
			return sorted[i].NodeKey < sorted[j].NodeKey
		}
		return sorted[i].ChainID < sorted[j].ChainID
	})

	perNodeCount := make(map[string]int, len(sorted))
	out := make([]persistedActiveLineage, 0, min(len(sorted), MaxActiveLineageEntries))
	for _, entry := range sorted {
		if perNodeCount[entry.NodeKey] >= MaxActiveLineagePerNode {
			continue
		}
		perNodeCount[entry.NodeKey]++
		out = append(out, entry)
		if len(out) >= MaxActiveLineageEntries {
			break
		}
	}
	return out
}
