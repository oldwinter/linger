package composio

import (
	"container/list"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const maxSearchCandidateSlugs = 100

var (
	ErrToolDiscovery         = errors.New("Composio tool discovery failed")
	searchToolSlugPattern    = regexp.MustCompile(`^[A-Z0-9][A-Z0-9_]{1,199}$`)
	searchToolVersionPattern = regexp.MustCompile(`^[0-9]{8}_[0-9]{2}$`)
)

// ToolSearchRequest contains routing resolved by TeamHub from an active grant.
// None of these provider identity coordinates are accepted from the model.
type ToolSearchRequest struct {
	UserID, ConnectedAccountID, ToolkitSlug, Query string
	Limit                                          int
}

type routerSearchResponse struct {
	Error      json.RawMessage `json:"error"`
	Successful *bool           `json:"successful"`
	Data       struct {
		Success *bool           `json:"success"`
		Error   json.RawMessage `json:"error"`
		Results []struct {
			Primary []string `json:"primary_tool_slugs"`
			Related []string `json:"related_tool_slugs"`
		} `json:"results"`
		ToolSchemas map[string]json.RawMessage `json:"tool_schemas"`
	} `json:"data"`
}

// SearchTools uses task discovery, not the literal tool-catalog query endpoint.
// A fresh discovery-only session avoids stale routing across revocation, account
// changes or process restarts. It is never exposed or reused for execution.
func (c *Client) SearchTools(ctx context.Context, input ToolSearchRequest) ([]Tool, error) {
	binding, err := c.authorizeConnection(ctx, input.ConnectedAccountID)
	if err != nil {
		return nil, err
	}
	if binding.UserID != "" && (binding.UserID != input.UserID || binding.ToolkitSlug != input.ToolkitSlug) {
		return nil, ErrConnectionScope
	}
	if input.UserID == "" || input.ConnectedAccountID == "" || input.ToolkitSlug == "" ||
		strings.TrimSpace(input.Query) == "" || input.Limit < 1 || input.Limit > 50 {
		return nil, errors.New("invalid tool discovery request")
	}
	var session struct {
		ID string `json:"session_id"`
	}
	request := map[string]any{
		"user_id":            input.UserID,
		"connected_accounts": map[string]string{input.ToolkitSlug: input.ConnectedAccountID},
		"toolkits":           map[string]any{"enable": []string{input.ToolkitSlug}},
		"manage_connections": map[string]bool{"enable": false},
		"workbench":          map[string]bool{"enable": false},
	}
	if err := c.requestJSONOnce(ctx, http.MethodPost, "/api/v3/tool_router/session", request, &session, "create tool discovery session"); err != nil {
		return nil, err
	}
	if strings.TrimSpace(session.ID) == "" {
		return nil, ErrToolDiscovery
	}
	// An empty cached plan is not evidence that the application has no tools.
	// Retry discovery once using the provider's direct-search strategy. Neither
	// pass executes an app action; execution retries remain forbidden elsewhere.
	for _, strategy := range []string{"auto", "tool_search"} {
		var response routerSearchResponse
		request := map[string]any{
			"slug": "COMPOSIO_SEARCH_TOOLS",
			"arguments": map[string]any{
				"queries":         []map[string]string{{"use_case": input.Query}},
				"session":         map[string]bool{"generate_id": true},
				"search_strategy": strategy,
			},
		}
		endpoint := "/api/v3/tool_router/session/" + url.PathEscape(session.ID) + "/execute_meta"
		if err := c.requestJSON(ctx, http.MethodPost, endpoint, request, &response, "discover tools"); err != nil {
			return nil, err
		}
		if providerSearchFailed(response) {
			return nil, ErrToolDiscovery
		}
		tools, err := c.resolveSearchTools(ctx, input, response)
		if err != nil || len(tools) > 0 {
			return tools, err
		}
	}
	return []Tool{}, nil
}

func providerSearchFailed(response routerSearchResponse) bool {
	if response.Successful != nil && !*response.Successful || response.Data.Success != nil && !*response.Data.Success {
		return true
	}
	for _, raw := range []json.RawMessage{response.Error, response.Data.Error} {
		value := strings.TrimSpace(string(raw))
		if value != "" && value != "null" && value != `""` {
			return true
		}
	}
	// The API currently supplies data.success; older envelopes use successful.
	// A malformed 200 response must not masquerade as an empty search result.
	return response.Data.Success == nil && response.Successful == nil && response.Data.Results == nil && response.Data.ToolSchemas == nil
}

func (c *Client) resolveSearchTools(ctx context.Context, input ToolSearchRequest, response routerSearchResponse) ([]Tool, error) {
	slugs := make([]string, 0)
	for _, result := range response.Data.Results {
		slugs = append(slugs, result.Primary...)
	}
	for _, result := range response.Data.Results {
		slugs = append(slugs, result.Related...)
	}
	// Include schema-only candidates, deterministically after the ranked results.
	schemaSlugs := make([]string, 0, len(response.Data.ToolSchemas))
	for slug := range response.Data.ToolSchemas {
		schemaSlugs = append(schemaSlugs, slug)
	}
	sort.Strings(schemaSlugs)
	slugs = append(slugs, schemaSlugs...)

	candidates := make([]string, 0, min(len(slugs), maxSearchCandidateSlugs))
	seen := make(map[string]struct{}, min(len(slugs), maxSearchCandidateSlugs))
	for _, slug := range slugs {
		if _, duplicate := seen[slug]; duplicate || !searchToolSlugPattern.MatchString(slug) {
			continue
		}
		seen[slug] = struct{}{}
		if len(seen) > maxSearchCandidateSlugs {
			break
		}
		candidates = append(candidates, slug)
	}
	if len(candidates) == 0 {
		return []Tool{}, nil
	}

	type resolvedCandidate struct {
		done  bool
		valid bool
		tool  Tool
		err   error
	}

	results := make([]resolvedCandidate, len(candidates))
	workCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	concurrency := min(c.effectiveFetchConcurrency(), len(candidates))
	var (
		mu             sync.Mutex
		cond           = sync.NewCond(&mu)
		nextIdx        int
		settledPrefix  int
		validCount     int
		inFlight       int
		unsettledValid int
		earliestErrIdx = len(candidates)
		stop           bool
	)
	stopAfterCancel := context.AfterFunc(workCtx, func() {
		mu.Lock()
		stop = true
		cond.Broadcast()
		mu.Unlock()
	})
	defer stopAfterCancel()

	speculativeCaps := func() (viableCap, windowCap int) {
		needed := input.Limit - validCount
		if needed <= 0 {
			return 0, 0
		}
		lookahead := min(needed, max(0, concurrency-1))
		viableCap = needed + lookahead
		windowCap = max(viableCap, needed*2+2)
		return viableCap, windowCap
	}

	var wg sync.WaitGroup
	wg.Add(concurrency)
	for range concurrency {
		go func() {
			defer wg.Done()
			for {
				mu.Lock()
				for {
					if stop || workCtx.Err() != nil || nextIdx >= len(candidates) || nextIdx >= earliestErrIdx {
						mu.Unlock()
						return
					}
					viableCap, windowCap := speculativeCaps()
					viable := inFlight + unsettledValid
					window := nextIdx - settledPrefix
					if viable < viableCap && window < windowCap {
						break
					}
					cond.Wait()
				}
				idx := nextIdx
				nextIdx++
				inFlight++
				mu.Unlock()

				slug := candidates[idx]
				// Search hints/schemaRefs are not execution metadata. Resolve the current
				// concrete version and full schema, then enforce toolkit provenance.
				tool, err := c.GetTool(workCtx, slug, "latest")
				entry := resolvedCandidate{done: true}
				switch {
				case err != nil:
					if status, ok := ErrorStatus(err); !ok || status != http.StatusNotFound {
						entry.err = err
					}
				case tool.Slug == slug && tool.Toolkit.Slug == input.ToolkitSlug && !tool.IsDeprecated &&
					searchToolVersionPattern.MatchString(tool.Version) && tool.InputParameters != nil:
					entry.valid = true
					entry.tool = tool
				}

				mu.Lock()
				results[idx] = entry
				inFlight--
				if entry.err != nil && idx < earliestErrIdx {
					earliestErrIdx = idx
				}
				if entry.valid {
					unsettledValid++
				}
				for settledPrefix < len(candidates) && results[settledPrefix].done {
					settled := results[settledPrefix]
					if settled.err != nil {
						stop = true
						cancel()
						break
					}
					if settled.valid {
						unsettledValid--
						validCount++
						if validCount >= input.Limit {
							stop = true
							cancel()
							break
						}
					}
					settledPrefix++
				}
				cond.Broadcast()
				mu.Unlock()
			}
		}()
	}
	wg.Wait()

	tools := make([]Tool, 0, min(input.Limit, len(candidates)))
	for _, res := range results {
		if !res.done {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			break
		}
		if res.err != nil {
			return nil, res.err
		}
		if res.valid {
			tools = append(tools, res.tool)
			if len(tools) >= input.Limit {
				break
			}
		}
	}
	return tools, nil
}

func (c *Client) effectiveFetchConcurrency() int {
	if c != nil && c.fetchConcurrency > 0 {
		return c.fetchConcurrency
	}
	return defaultFetchConcurrency
}

// latestToolCache keeps bounded short-TTL metadata for read-only
// GetTool(slug, "latest") lookups and deduplicates concurrent misses while
// canceling detached flights as soon as their last active waiter leaves.
type latestToolCache struct {
	mu         sync.Mutex
	entries    map[string]*list.Element
	order      *list.List
	ttl        time.Duration
	maxEntries int
	now        func() time.Time
	flightsMu  sync.Mutex
	flights    map[string]*latestToolFlight
}

type latestToolFlightWaiter struct {
	id                uint64
	ctx               context.Context
	authorize         func(context.Context) error
	authorizedAttempt int
	ejected           chan struct{}
	ejectedErr        error
}

type latestToolFlight struct {
	done          chan struct{}
	deadlineCtx   context.Context
	cancelWaiters context.CancelFunc
	flightKey     string
	attempt       int
	nextWaiterID  uint64
	waiters       []*latestToolFlightWaiter
	tool          Tool
	err           error
}

type cachedLatestTool struct {
	slug      string
	tool      Tool
	expiresAt time.Time
}

func (cache *latestToolCache) currentTime() time.Time {
	if cache.now != nil {
		return cache.now()
	}
	return time.Now()
}

func (cache *latestToolCache) effectiveTTL() time.Duration {
	if cache.ttl > 0 {
		return cache.ttl
	}
	return defaultToolCacheTTL
}

func (cache *latestToolCache) effectiveMaxEntries() int {
	if cache.maxEntries > 0 {
		return cache.maxEntries
	}
	return defaultToolCacheMaxEntries
}

func (cache *latestToolCache) get(slug string) (Tool, bool) {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	if cache.entries == nil || cache.order == nil {
		return Tool{}, false
	}
	elem, ok := cache.entries[slug]
	if !ok {
		return Tool{}, false
	}
	entry := elem.Value.(*cachedLatestTool)
	if !cache.currentTime().Before(entry.expiresAt) {
		cache.order.Remove(elem)
		delete(cache.entries, slug)
		return Tool{}, false
	}
	cache.order.MoveToFront(elem)
	return cloneTool(entry.tool), true
}

func (cache *latestToolCache) set(slug string, tool Tool) {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	if cache.entries == nil {
		cache.entries = make(map[string]*list.Element)
		cache.order = list.New()
	}
	now := cache.currentTime()
	expiresAt := now.Add(cache.effectiveTTL())
	cloned := cloneTool(tool)
	if elem, ok := cache.entries[slug]; ok {
		entry := elem.Value.(*cachedLatestTool)
		entry.tool = cloned
		entry.expiresAt = expiresAt
		cache.order.MoveToFront(elem)
		return
	}
	elem := cache.order.PushFront(&cachedLatestTool{
		slug:      slug,
		tool:      cloned,
		expiresAt: expiresAt,
	})
	cache.entries[slug] = elem
	limit := cache.effectiveMaxEntries()
	for cache.order.Len() > limit {
		oldest := cache.order.Back()
		if oldest == nil {
			break
		}
		cache.order.Remove(oldest)
		delete(cache.entries, oldest.Value.(*cachedLatestTool).slug)
	}
}

func (cache *latestToolCache) clear() {
	cache.mu.Lock()
	cache.entries = nil
	cache.order = nil
	cache.mu.Unlock()
}

func (c *Client) latestToolSnapshot(slug string) (apiKey string, epoch uint64, tool Tool, ok bool) {
	c.apiKeyMu.RLock()
	apiKey = c.apiKey
	epoch = c.apiKeyEpoch
	if apiKey != "" {
		tool, ok = c.latestTools.get(slug)
	}
	c.apiKeyMu.RUnlock()
	return apiKey, epoch, tool, ok
}

func (c *Client) latestToolForEpoch(slug string, epoch uint64) (Tool, bool) {
	c.apiKeyMu.RLock()
	var tool Tool
	var ok bool
	if c.apiKey != "" && c.apiKeyEpoch == epoch {
		tool, ok = c.latestTools.get(slug)
	}
	c.apiKeyMu.RUnlock()
	return tool, ok
}

func (c *Client) setLatestToolForEpoch(slug string, epoch uint64, tool Tool) {
	c.apiKeyMu.RLock()
	if c.apiKey != "" && c.apiKeyEpoch == epoch {
		c.latestTools.set(slug, tool)
	}
	c.apiKeyMu.RUnlock()
}

func isCacheableLatestTool(requestedSlug string, tool Tool) bool {
	return requestedSlug != "" &&
		tool.Slug == requestedSlug &&
		strings.TrimSpace(tool.Name) != "" &&
		strings.TrimSpace(tool.Toolkit.Slug) != "" &&
		!tool.IsDeprecated &&
		searchToolVersionPattern.MatchString(tool.Version) &&
		tool.InputParameters != nil
}

func (cache *latestToolCache) leaveFlight(flightKey string, flight *latestToolFlight, waiterID uint64) {
	var cancel context.CancelFunc
	cache.flightsMu.Lock()
	for i, waiter := range flight.waiters {
		if waiter.id == waiterID {
			flight.waiters = slices.Delete(flight.waiters, i, i+1)
			break
		}
	}
	if len(flight.waiters) == 0 {
		if cache.flights[flightKey] == flight {
			delete(cache.flights, flightKey)
		}
		cancel = flight.cancelWaiters
	}
	cache.flightsMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (cache *latestToolCache) ejectWaiter(flight *latestToolFlight, waiter *latestToolFlightWaiter, err error) {
	var cancel context.CancelFunc
	cache.flightsMu.Lock()
	removed := false
	for i, current := range flight.waiters {
		if current.id == waiter.id {
			flight.waiters = slices.Delete(flight.waiters, i, i+1)
			removed = true
			break
		}
	}
	if removed {
		waiter.ejectedErr = err
		close(waiter.ejected)
	}
	if len(flight.waiters) == 0 {
		if cache.flights[flight.flightKey] == flight {
			delete(cache.flights, flight.flightKey)
		}
		cancel = flight.cancelWaiters
	}
	cache.flightsMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (c *Client) withLatestToolTimeout(ctx context.Context) (context.Context, context.CancelFunc) {
	timeout := defaultSingleflightTimeout
	if c != nil && c.httpClient != nil && c.httpClient.Timeout > 0 {
		timeout = c.httpClient.Timeout
	}
	return context.WithTimeout(ctx, timeout)
}

// getLatestToolCached serves "latest" tool schemas from the epoch-scoped LRU
// cache with waiter-tracked flight deduplication. Every caller (cache hit,
// coalesced waiter, or flight leader) passes CheckRequestAuthorization at
// admission so unauthorized callers fail closed before observing cached or
// in-flight metadata. Callers carrying explicit attempt budgets or outbound
// reservations bypass shared coalesced flights on cache misses so they never
// inherit or contaminate another caller's retry policy or reservation. For
// shared flights, attempt 0 relies on the leader's admission check and each
// subsequent retry evaluates every active waiter independently, ejecting
// revoked waiters individually before issuing any upstream retry.
func (c *Client) getLatestToolCached(ctx context.Context, toolSlug string) (Tool, error) {
	if err := ctx.Err(); err != nil {
		return Tool{}, err
	}
	if !c.Configured() {
		return Tool{}, ErrNotConfigured
	}
	if err := CheckRequestAuthorization(ctx); err != nil {
		return Tool{}, err
	}
	apiKey, fetchedEpoch, cachedTool, hit := c.latestToolSnapshot(toolSlug)
	if apiKey == "" {
		return Tool{}, ErrNotConfigured
	}
	if hit {
		return cachedTool, nil
	}
	authorize, _ := ctx.Value(requestAuthorizationKey{}).(func(context.Context) error)
	if providerAttemptAuthorityFromContext(ctx) {
		callCtx, cancelCall := c.withLatestToolTimeout(ctx)
		defer cancelCall()
		if authorize != nil {
			var skipped atomic.Bool
			callCtx = WithRequestAuthorization(callCtx, func(reqCtx context.Context) error {
				if skipped.CompareAndSwap(false, true) {
					return nil
				}
				return authorize(reqCtx)
			})
		}
		tool, err := c.fetchToolUncachedWithAPIKey(callCtx, apiKey, toolSlug, "latest")
		if err != nil {
			return Tool{}, err
		}
		if isCacheableLatestTool(toolSlug, tool) {
			c.setLatestToolForEpoch(toolSlug, fetchedEpoch, tool)
		}
		return cloneTool(tool), nil
	}
	flightKey := fmt.Sprintf("%d:%s", fetchedEpoch, toolSlug)
	c.latestTools.flightsMu.Lock()
	flight := c.latestTools.flights[flightKey]
	var waiter *latestToolFlightWaiter
	if flight == nil {
		waiter = &latestToolFlightWaiter{
			id:                1,
			ctx:               ctx,
			authorize:         authorize,
			authorizedAttempt: 0,
			ejected:           make(chan struct{}),
		}
		flight = &latestToolFlight{
			done:         make(chan struct{}),
			flightKey:    flightKey,
			nextWaiterID: waiter.id,
			waiters:      []*latestToolFlightWaiter{waiter},
		}
		fetchBaseCtx := c.latestTools.withFlightRetryAuthorization(context.WithoutCancel(ctx), flight)
		deadlineCtx, cancelDeadline := c.withLatestToolTimeout(fetchBaseCtx)
		fetchCtx, cancelWaiters := context.WithCancel(deadlineCtx)
		flight.deadlineCtx = deadlineCtx
		flight.cancelWaiters = cancelWaiters
		if c.latestTools.flights == nil {
			c.latestTools.flights = make(map[string]*latestToolFlight)
		}
		c.latestTools.flights[flightKey] = flight
		go func() {
			defer func() {
				cancelWaiters()
				cancelDeadline()
				c.latestTools.flightsMu.Lock()
				if c.latestTools.flights[flightKey] == flight {
					delete(c.latestTools.flights, flightKey)
				}
				c.latestTools.flightsMu.Unlock()
				close(flight.done)
			}()
			if tool, ok := c.latestToolForEpoch(toolSlug, fetchedEpoch); ok {
				flight.tool = tool
				return
			}
			tool, err := c.fetchToolUncachedWithAPIKey(fetchCtx, apiKey, toolSlug, "latest")
			if err != nil {
				flight.err = err
				return
			}
			if isCacheableLatestTool(toolSlug, tool) {
				c.setLatestToolForEpoch(toolSlug, fetchedEpoch, tool)
			}
			flight.tool = tool
		}()
	} else {
		flight.nextWaiterID++
		waiter = &latestToolFlightWaiter{
			id:                flight.nextWaiterID,
			ctx:               ctx,
			authorize:         authorize,
			authorizedAttempt: flight.attempt,
			ejected:           make(chan struct{}),
		}
		flight.waiters = append(flight.waiters, waiter)
	}
	c.latestTools.flightsMu.Unlock()

	select {
	case <-ctx.Done():
		c.latestTools.leaveFlight(flightKey, flight, waiter.id)
		return Tool{}, ctx.Err()
	case <-waiter.ejected:
		return Tool{}, waiter.ejectedErr
	case <-flight.done:
		c.latestTools.leaveFlight(flightKey, flight, waiter.id)
		select {
		case <-waiter.ejected:
			return Tool{}, waiter.ejectedErr
		default:
		}
		if flight.err != nil {
			return Tool{}, flight.err
		}
		return cloneTool(flight.tool), nil
	}
}

type sanitizedTransportError struct {
	message string
	cause   error
}

func (e *sanitizedTransportError) Error() string { return e.message }
func (e *sanitizedTransportError) Unwrap() error { return e.cause }

// sanitizedRequestError preserves a static, secret-free error message while
// retaining typed timeout/cancellation causes for unwrap classification.
func sanitizedRequestError(message string, cause error) error {
	if cause == nil {
		return errors.New(message)
	}
	var netErr net.Error
	if errors.Is(cause, context.DeadlineExceeded) || errors.Is(cause, context.Canceled) || (errors.As(cause, &netErr) && netErr.Timeout()) {
		return &sanitizedTransportError{message: message, cause: cause}
	}
	return errors.New(message)
}

func (cache *latestToolCache) withFlightRetryAuthorization(ctx context.Context, flight *latestToolFlight) context.Context {
	var skipped atomic.Bool
	return WithRequestAuthorization(ctx, func(callCtx context.Context) error {
		if skipped.CompareAndSwap(false, true) {
			return nil
		}
		return cache.authorizeFlightRetry(callCtx, flight)
	})
}

func (cache *latestToolCache) authorizeFlightRetry(ctx context.Context, flight *latestToolFlight) error {
	if err := flight.deadlineCtx.Err(); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}

	cache.flightsMu.Lock()
	flight.attempt++
	targetAttempt := flight.attempt
	cache.flightsMu.Unlock()

	tried := make(map[uint64]struct{})
	for {
		if err := flight.deadlineCtx.Err(); err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}

		cache.flightsMu.Lock()
		var selected *latestToolFlightWaiter
		activeApproved := 0
		keep := flight.waiters[:0]
		for _, waiter := range flight.waiters {
			if waiter.ctx.Err() != nil {
				tried[waiter.id] = struct{}{}
				continue
			}
			keep = append(keep, waiter)
			if waiter.authorizedAttempt >= targetAttempt {
				tried[waiter.id] = struct{}{}
				activeApproved++
				continue
			}
			if _, seen := tried[waiter.id]; seen {
				continue
			}
			if selected == nil {
				selected = waiter
			}
		}
		clear(flight.waiters[len(keep):])
		flight.waiters = keep
		var cancel context.CancelFunc
		if len(flight.waiters) == 0 {
			if cache.flights[flight.flightKey] == flight {
				delete(cache.flights, flight.flightKey)
			}
			cancel = flight.cancelWaiters
		}
		cache.flightsMu.Unlock()
		if cancel != nil {
			cancel()
		}

		if selected == nil {
			if err := flight.deadlineCtx.Err(); err != nil {
				return err
			}
			if activeApproved > 0 {
				if err := ctx.Err(); err != nil {
					return err
				}
				return nil
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			return context.Canceled
		}
		tried[selected.id] = struct{}{}

		if selected.authorize == nil {
			if selected.ctx.Err() != nil {
				cache.leaveFlight(flight.flightKey, flight, selected.id)
				continue
			}
			cache.flightsMu.Lock()
			selected.authorizedAttempt = targetAttempt
			cache.flightsMu.Unlock()
			continue
		}

		authCtx, cancelAuth := context.WithCancel(selected.ctx)
		stopWatch := context.AfterFunc(ctx, cancelAuth)
		err := selected.authorize(authCtx)
		stopWatch()
		cancelAuth()
		if err == nil {
			if dErr := flight.deadlineCtx.Err(); dErr != nil {
				return dErr
			}
			if selected.ctx.Err() != nil {
				cache.leaveFlight(flight.flightKey, flight, selected.id)
				continue
			}
			cache.flightsMu.Lock()
			selected.authorizedAttempt = targetAttempt
			cache.flightsMu.Unlock()
			continue
		}
		if dErr := flight.deadlineCtx.Err(); dErr != nil {
			return dErr
		}
		if selected.ctx.Err() != nil {
			cache.leaveFlight(flight.flightKey, flight, selected.id)
			continue
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		cache.ejectWaiter(flight, selected, err)
	}
}

func cloneTool(tool Tool) Tool {
	cloned := tool
	if tool.InputParameters != nil {
		cloned.InputParameters = cloneMap(tool.InputParameters)
	}
	if tool.Tags != nil {
		cloned.Tags = slices.Clone(tool.Tags)
	}
	if tool.Annotations != nil {
		annotations := *tool.Annotations
		if annotations.ReadOnlyHint != nil {
			v := *annotations.ReadOnlyHint
			annotations.ReadOnlyHint = &v
		}
		if annotations.DestructiveHint != nil {
			v := *annotations.DestructiveHint
			annotations.DestructiveHint = &v
		}
		if annotations.IdempotentHint != nil {
			v := *annotations.IdempotentHint
			annotations.IdempotentHint = &v
		}
		if annotations.OpenWorldHint != nil {
			v := *annotations.OpenWorldHint
			annotations.OpenWorldHint = &v
		}
		cloned.Annotations = &annotations
	}
	return cloned
}

func cloneMap(src map[string]any) map[string]any {
	if src == nil {
		return nil
	}
	dst := make(map[string]any, len(src))
	for k, v := range src {
		dst[k] = cloneValue(v)
	}
	return dst
}

func cloneValue(v any) any {
	switch typed := v.(type) {
	case map[string]any:
		return cloneMap(typed)
	case []any:
		dst := make([]any, len(typed))
		for i, item := range typed {
			dst[i] = cloneValue(item)
		}
		return dst
	case []string:
		return slices.Clone(typed)
	default:
		return v
	}
}
