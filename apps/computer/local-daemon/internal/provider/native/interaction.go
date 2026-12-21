package native

import (
	"encoding/json"
	"errors"
	"sync"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

var _ permission.Requester = (*HumanInteractionBridge)(nil)

const interactionCapacity = 32

var (
	errInteractionCapacity = errors.New("Runtime interaction capacity is unavailable")
	errInteractionPending  = errors.New("Runtime request is already pending")
)

func interactionNotPending() *SteerError {
	return &SteerError{Effect: "definitely_not_applied", Reason: "no_active_turn", Message: "Runtime interaction is no longer pending"}
}

// HumanInteractionBridge holds the response callbacks of one Operation's
// requests that pause on TeamHub/Agent Service or a human. TeamHub stays the
// authority for cards and decisions. It also serves permission reviews and
// runtime stop hooks as a permission.Requester.
type pendingInteraction struct {
	respond         func(json.RawMessage) error
	kind            string
	waitingForHuman bool
}

type HumanInteractionBridge struct {
	emit    func(Event)
	mu      sync.Mutex
	pending map[string]pendingInteraction
	closed  bool
}

func NewHumanInteractionBridge(emit func(Event)) *HumanInteractionBridge {
	return &HumanInteractionBridge{emit: emit, pending: map[string]pendingInteraction{}}
}

func classifyHumanWaitingRequest(request map[string]any) (string, bool) {
	if request == nil {
		return "", false
	}
	kind, _ := request["kind"].(string)
	if explicit, ok := request["waiting_for_human"].(bool); ok {
		return kind, explicit
	}
	switch kind {
	case "native_question":
		return kind, true
	case "runtime_hook", "permission_review":
		return kind, false
	default:
		return kind, false
	}
}

// Request registers respond under id and emits the request as a
// human-interaction event before returning.
func (b *HumanInteractionBridge) Request(id string, request map[string]any, respond func(json.RawMessage) error) error {
	if respond == nil {
		respond = func(json.RawMessage) error { return nil }
	}
	kind, waitingForHuman := classifyHumanWaitingRequest(request)
	b.mu.Lock()
	switch {
	case b.closed || len(b.pending) >= interactionCapacity:
		b.mu.Unlock()
		return errInteractionCapacity
	case b.pending[id].respond != nil:
		b.mu.Unlock()
		return errInteractionPending
	}
	b.pending[id] = pendingInteraction{
		respond:         respond,
		kind:            kind,
		waitingForHuman: waitingForHuman,
	}
	b.mu.Unlock()
	if request == nil {
		request = map[string]any{}
	}
	request["request_id"] = id
	if b.emit != nil {
		b.emit(Event{Kind: EventHumanPrompt, InvocationID: id, Input: request})
	}
	return nil
}

// MarkWaitingForHuman transitions an already-pending request (for example a
// permission review escalated from automated machine judgment to human
// approval) into the waiting-for-human stage. Returns false if id is not
// currently pending.
func (b *HumanInteractionBridge) MarkWaitingForHuman(id string) bool {
	if b == nil {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	entry, ok := b.pending[id]
	if !ok {
		return false
	}
	entry.waitingForHuman = true
	b.pending[id] = entry
	return true
}

// Respond delivers TeamHub's reply. The entry is removed before its callback
// runs, so an id is answered at most once.
func (b *HumanInteractionBridge) Respond(id string, payload json.RawMessage) error {
	b.mu.Lock()
	entry, ok := b.pending[id]
	delete(b.pending, id)
	b.mu.Unlock()
	if !ok || entry.respond == nil {
		return interactionNotPending()
	}
	return entry.respond(payload)
}

// Forget drops a pending request without answering it.
func (b *HumanInteractionBridge) Forget(id string) {
	b.mu.Lock()
	delete(b.pending, id)
	b.mu.Unlock()
}

// Waiting reports whether any bridge request (automated hook, permission
// review, or human question) is currently in flight, used to pause silence
// timeouts while waiting on a bridge round trip.
func (b *HumanInteractionBridge) Waiting() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.pending) > 0
}

// WaitingForHuman reports whether the bridge is blocked exclusively on human
// input/approval with no automated machine requests (such as Pi stop hooks or
// automated permission reviews) concurrently in flight.
func (b *HumanInteractionBridge) WaitingForHuman() bool {
	if b == nil {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	humanWaiting := false
	for _, entry := range b.pending {
		if !entry.waitingForHuman {
			return false
		}
		humanWaiting = true
	}
	return humanWaiting
}

// HasActiveMachineRequest reports whether any automated non-human bridge
// request (such as a runtime stop hook or machine permission review) is
// currently in flight.
func (b *HumanInteractionBridge) HasActiveMachineRequest() bool {
	if b == nil {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, entry := range b.pending {
		if !entry.waitingForHuman {
			return true
		}
	}
	return false
}

// Close drops every pending request; later requests fail.
func (b *HumanInteractionBridge) Close() {
	b.mu.Lock()
	b.closed = true
	b.pending = map[string]pendingInteraction{}
	b.mu.Unlock()
}
