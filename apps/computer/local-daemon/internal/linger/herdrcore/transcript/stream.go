package transcript

import (
	"context"
	"encoding/json"
	"time"
)

const (
	// DefaultStreamInterval is the ~350ms SSE poll cadence for conversation streams.
	DefaultStreamInterval = 350 * time.Millisecond
	streamQueueCapacity   = 64
)

// StreamOptions configures live transcript streaming.
type StreamOptions struct {
	FromOffset   int64
	ImageURLBase string
	Interval     time.Duration
	// ResolveTerminal optionally refreshes terminal metadata (e.g., foreground
	// PID/CWD) on each poll tick so session switches are detected immediately.
	ResolveTerminal func(ctx context.Context) (TerminalContext, bool)
}

// Stream produces ordered SSE events (`items`, `todos`, `queued`, `settings`,
// `subagents`, `session_changed`, `tick`) at ~350ms cadence over a serialized
// queue: initial catch-up is always delivered strictly before incremental
// updates, queued events drain cleanly before EOF, and ctx cancellation
// terminates all goroutines and timers immediately.
func (e *Engine) Stream(
	ctx context.Context,
	initialTerm TerminalContext,
	opts StreamOptions,
	emit func(StreamEvent) error,
) error {
	if e == nil || emit == nil {
		return nil
	}
	interval := opts.Interval
	if interval <= 0 {
		interval = DefaultStreamInterval
	}

	queue := make(chan StreamEvent, streamQueueCapacity)
	prodCtx, cancelProd := context.WithCancel(ctx)
	prodDone := make(chan struct{})

	enqueue := func(ev StreamEvent) bool {
		select {
		case queue <- ev:
			return true
		case <-prodCtx.Done():
			return false
		}
	}

	go func() {
		defer close(prodDone)
		defer close(queue)

		term := initialTerm
		fromOffset := opts.FromOffset
		if fromOffset < 0 {
			fromOffset = 0
		}

		var (
			lastSourcePath    string
			lastSessionID     string
			lastEnd           = fromOffset
			lastTodosJSON     string
			lastQueuedJSON    string
			lastSettingsJSON  string
			lastSubagentsJSON string
			initialized       bool
		)

		emitDiff := func(page ConversationPage, isInitial bool) bool {
			if !page.Supported {
				return enqueue(StreamEvent{
					Type: StreamEventTick,
					Data: map[string]any{"supported": false, "offset": lastEnd},
				})
			}

			// Detect session file switch or file truncation/reset.
			sessionChanged := initialized &&
				((page.SourcePath != "" && lastSourcePath != "" && page.SourcePath != lastSourcePath) ||
					(page.SessionID != "" && lastSessionID != "" && page.SessionID != lastSessionID) ||
					page.End < lastEnd)

			if sessionChanged {
				lastEnd = 0
				if !enqueue(StreamEvent{
					Type: StreamEventSessionChanged,
					Data: map[string]any{
						"agent":      page.Agent,
						"session_id": page.SessionID,
						"start":      0,
						"end":        page.End,
					},
				}) {
					return false
				}
				// Re-read from offset 0 after session switch so client gets fresh items.
				zero := int64(0)
				if fresh, err := e.ReadConversation(prodCtx, term, PageOptions{
					Since:        &zero,
					Limit:        maxPageLimit,
					ImageURLBase: opts.ImageURLBase,
				}); err == nil && fresh.Supported {
					page = fresh
				}
			}

			lastSourcePath = page.SourcePath
			lastSessionID = page.SessionID
			initialized = true

			emittedContent := sessionChanged
			if len(page.Items) > 0 || isInitial {
				if !enqueue(StreamEvent{
					Type: StreamEventItems,
					Data: map[string]any{
						"agent":      page.Agent,
						"session_id": page.SessionID,
						"start":      page.Start,
						"end":        page.End,
						"has_more":   page.HasMore,
						"items":      page.Items,
					},
				}) {
					return false
				}
				emittedContent = true
			}
			if page.End > lastEnd {
				lastEnd = page.End
			}

			if todosJSON := stableJSON(page.Todos); todosJSON != lastTodosJSON && (len(page.Todos) > 0 || lastTodosJSON != "") {
				lastTodosJSON = todosJSON
				todos := page.Todos
				if todos == nil {
					todos = []TodoItem{}
				}
				if !enqueue(StreamEvent{Type: StreamEventTodos, Data: map[string]any{"todos": todos}}) {
					return false
				}
				emittedContent = true
			}

			if queuedJSON := stableJSON(page.Queued); queuedJSON != lastQueuedJSON && (len(page.Queued) > 0 || lastQueuedJSON != "") {
				lastQueuedJSON = queuedJSON
				queued := page.Queued
				if queued == nil {
					queued = []QueuedMessage{}
				}
				if !enqueue(StreamEvent{Type: StreamEventQueued, Data: map[string]any{"queued": queued}}) {
					return false
				}
				emittedContent = true
			}

			if settingsJSON := stableJSON(page.Settings); settingsJSON != lastSettingsJSON && page.Settings != nil {
				lastSettingsJSON = settingsJSON
				if !enqueue(StreamEvent{Type: StreamEventSettings, Data: map[string]any{"settings": page.Settings}}) {
					return false
				}
				emittedContent = true
			}

			if subJSON := stableJSON(page.PendingSubagents); subJSON != lastSubagentsJSON && (len(page.PendingSubagents) > 0 || lastSubagentsJSON != "") {
				lastSubagentsJSON = subJSON
				subs := page.PendingSubagents
				if subs == nil {
					subs = []PendingSubagent{}
				}
				if !enqueue(StreamEvent{Type: StreamEventSubagents, Data: map[string]any{"pending_subagents": subs}}) {
					return false
				}
				emittedContent = true
			}

			if !emittedContent {
				if !enqueue(StreamEvent{
					Type: StreamEventTick,
					Data: map[string]any{
						"supported":  true,
						"agent":      page.Agent,
						"session_id": page.SessionID,
						"offset":     lastEnd,
					},
				}) {
					return false
				}
			}
			return true
		}

		// Initial catch-up strictly before starting the incremental ticker.
		initOpts := PageOptions{
			Limit:        maxPageLimit,
			ImageURLBase: opts.ImageURLBase,
		}
		if opts.FromOffset > 0 {
			since := opts.FromOffset
			initOpts.Since = &since
		}
		if page, err := e.ReadConversation(prodCtx, term, initOpts); err == nil {
			if !emitDiff(page, true) {
				return
			}
		} else if prodCtx.Err() != nil {
			return
		} else if !enqueue(StreamEvent{
			Type: StreamEventTick,
			Data: map[string]any{"supported": false, "offset": lastEnd},
		}) {
			return
		}

		ticker := time.NewTicker(interval)
		defer ticker.Stop()

		for {
			select {
			case <-prodCtx.Done():
				return
			case <-ticker.C:
				if opts.ResolveTerminal != nil {
					if updated, ok := opts.ResolveTerminal(prodCtx); ok {
						term = updated
					}
				}
				since := lastEnd
				page, err := e.ReadConversation(prodCtx, term, PageOptions{
					Since:        &since,
					Limit:        maxPageLimit,
					ImageURLBase: opts.ImageURLBase,
				})
				if err != nil {
					if prodCtx.Err() != nil {
						return
					}
					if !enqueue(StreamEvent{
						Type: StreamEventTick,
						Data: map[string]any{"supported": false, "offset": lastEnd},
					}) {
						return
					}
					continue
				}
				if !emitDiff(page, false) {
					return
				}
			}
		}
	}()

	var emitErr error
	for ev := range queue {
		if err := emit(ev); err != nil {
			emitErr = err
			cancelProd()
			// Drain remaining queued items so producer exits without leaking.
			for range queue {
			}
			break
		}
	}
	cancelProd()
	<-prodDone

	if emitErr != nil {
		return emitErr
	}
	return ctx.Err()
}

func stableJSON(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return ""
	}
	return string(b)
}
