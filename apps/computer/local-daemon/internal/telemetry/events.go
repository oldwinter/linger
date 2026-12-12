package telemetry

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// DefaultEventRingCapacity retains the last 64 structured lifecycle and incident events.
const DefaultEventRingCapacity = 64

// Structured incident event kinds recorded in the Daemon lifecycle ring buffer.
const (
	EventKindSoftYield        = "soft_yield"
	EventKindExclusiveLease   = "exclusive_lease"
	EventKindOOMStepdown      = "oom_stepdown"
	EventKindForcedOvercommit = "forced_overcommit"
	EventKindThermalThrottle  = "thermal_throttle"
	EventKindOMLXStall        = "omlx_stall"
	EventKindDeviceFallback   = "device_fallback"
	EventKindAirlockHotSkip   = "airlock_hot_skip"
)

// Structured incident event severity levels.
const (
	EventSeverityInfo  = "info"
	EventSeverityWarn  = "warn"
	EventSeverityError = "error"
)

// IncidentEventInput describes one structured local AI lifecycle or incident event.
// Callers must never place prompt text, credentials, or user filesystem paths in Summary or Detail.
type IncidentEventInput struct {
	Timestamp time.Time
	Kind      string
	Severity  string
	ModelID   string
	Subsystem string
	Summary   string
	Detail    map[string]any
}

// EventRing is a thread-safe fixed-capacity ring buffer of the last 64 structured
// local AI lifecycle and incident events.
type EventRing struct {
	mu       sync.Mutex
	capacity int
	now      func() time.Time
	buf      []wire.SystemTelemetryEvent
	start    int
	count    int
	seq      uint64
}

// NewEventRing builds an EventRing with capacity (defaulting to DefaultEventRingCapacity).
func NewEventRing(capacity int, now func() time.Time) *EventRing {
	if capacity <= 0 {
		capacity = DefaultEventRingCapacity
	}
	if now == nil {
		now = time.Now
	}
	return &EventRing{
		capacity: capacity,
		now:      now,
		buf:      make([]wire.SystemTelemetryEvent, capacity),
	}
}

// Record appends a validated structured event to the ring buffer and returns it.
func (r *EventRing) Record(input IncidentEventInput) (wire.SystemTelemetryEvent, bool) {
	if r == nil || r.capacity <= 0 {
		return wire.SystemTelemetryEvent{}, false
	}
	kind := normalizeEventKind(input.Kind)
	if kind == "" {
		return wire.SystemTelemetryEvent{}, false
	}
	severity := normalizeEventSeverity(input.Severity)
	subsystem := clipTelemetryString(input.Subsystem, 64)
	if subsystem == "" {
		subsystem = "telemetry"
	}
	summary := clipTelemetryString(input.Summary, 320)
	if summary == "" {
		summary = kind
	}
	ts := input.Timestamp
	if ts.IsZero() {
		ts = r.now()
	}
	tsMs := uint64(max(ts.UnixMilli(), 0))

	var detailRaw json.RawMessage
	if len(input.Detail) > 0 {
		if encoded, err := json.Marshal(input.Detail); err == nil && len(encoded) <= 2048 {
			detailRaw = encoded
		}
	}

	r.mu.Lock()
	defer r.mu.Unlock()
	r.seq++
	ev := wire.SystemTelemetryEvent{
		ID:          fmt.Sprintf("ev-%d-%d", tsMs, r.seq),
		TimestampMs: tsMs,
		Kind:        kind,
		Severity:    severity,
		ModelID:     clipTelemetryString(input.ModelID, 160),
		Subsystem:   subsystem,
		Summary:     summary,
		Detail:      detailRaw,
	}
	if r.count < r.capacity {
		r.buf[(r.start+r.count)%r.capacity] = cloneTelemetryEvent(ev)
		r.count++
	} else {
		r.buf[r.start] = cloneTelemetryEvent(ev)
		r.start = (r.start + 1) % r.capacity
	}
	return ev, true
}

// Snapshot returns retained events in chronological order (oldest to newest).
func (r *EventRing) Snapshot() []wire.SystemTelemetryEvent {
	if r == nil {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.count == 0 {
		return []wire.SystemTelemetryEvent{}
	}
	out := make([]wire.SystemTelemetryEvent, r.count)
	for i := range r.count {
		out[i] = cloneTelemetryEvent(r.buf[(r.start+i)%r.capacity])
	}
	return out
}

// Len returns the number of retained events.
func (r *EventRing) Len() int {
	if r == nil {
		return 0
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.count
}

func normalizeEventKind(kind string) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case EventKindSoftYield:
		return EventKindSoftYield
	case EventKindExclusiveLease:
		return EventKindExclusiveLease
	case EventKindOOMStepdown:
		return EventKindOOMStepdown
	case EventKindForcedOvercommit:
		return EventKindForcedOvercommit
	case EventKindThermalThrottle:
		return EventKindThermalThrottle
	case EventKindOMLXStall:
		return EventKindOMLXStall
	case EventKindDeviceFallback:
		return EventKindDeviceFallback
	case EventKindAirlockHotSkip:
		return EventKindAirlockHotSkip
	default:
		return ""
	}
}

func normalizeEventSeverity(sev string) string {
	switch strings.ToLower(strings.TrimSpace(sev)) {
	case EventSeverityError:
		return EventSeverityError
	case EventSeverityWarn, "warning":
		return EventSeverityWarn
	default:
		return EventSeverityInfo
	}
}

func cloneTelemetryEvent(ev wire.SystemTelemetryEvent) wire.SystemTelemetryEvent {
	var detailCopy json.RawMessage
	if len(ev.Detail) > 0 {
		detailCopy = append(json.RawMessage(nil), ev.Detail...)
	}
	return wire.SystemTelemetryEvent{
		ID:          ev.ID,
		TimestampMs: ev.TimestampMs,
		Kind:        ev.Kind,
		Severity:    ev.Severity,
		ModelID:     ev.ModelID,
		Subsystem:   ev.Subsystem,
		Summary:     ev.Summary,
		Detail:      detailCopy,
	}
}
