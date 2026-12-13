package networkactivity

// ObservedEvent delivers a recorded network activity Event together with its
// authenticated Scope owner to registered observer sinks.
// It carries only bounded metadata (target host/IP, boundary, byte counts, and
// state) and never includes URLs, headers, request/response bodies, or secrets.
type ObservedEvent struct {
	Owner string
	Event Event
}

// Sink receives a copy of each Event recorded by a Ledger.
// Sinks are invoked after the Ledger releases its internal lock and inside a
// panic-recovery guard so observer failures never disrupt application traffic
// or corrupt the ring buffer.
type Sink func(ObservedEvent)

type sinkEntry struct {
	id   uint64
	sink Sink
}

// RegisterSink attaches an observer callback to l and returns an idempotent
// unregister function. Calling RegisterSink on a nil Ledger or with a nil Sink
// returns a no-op unregister function.
func (l *Ledger) RegisterSink(sink Sink) func() {
	if l == nil || sink == nil {
		return func() {}
	}
	l.mu.Lock()
	l.nextSinkID++
	id := l.nextSinkID
	l.sinks = append(l.sinks, sinkEntry{id: id, sink: sink})
	l.mu.Unlock()

	return func() {
		l.mu.Lock()
		defer l.mu.Unlock()
		for i, entry := range l.sinks {
			if entry.id == id {
				copy(l.sinks[i:], l.sinks[i+1:])
				l.sinks[len(l.sinks)-1] = sinkEntry{}
				l.sinks = l.sinks[:len(l.sinks)-1]
				return
			}
		}
	}
}

// IsAuditableBoundary reports whether boundary represents a network boundary
// relevant to enterprise egress compliance auditing ("internet", "lan",
// "blocked", or "proxy").
func IsAuditableBoundary(boundary string) bool {
	switch boundary {
	case "internet", "lan", "blocked", "proxy":
		return true
	default:
		return false
	}
}

func (l *Ledger) snapshotSinksLocked() []Sink {
	if len(l.sinks) == 0 {
		return nil
	}
	out := make([]Sink, len(l.sinks))
	for i, entry := range l.sinks {
		out[i] = entry.sink
	}
	return out
}

func dispatchSinks(sinks []Sink, obs ObservedEvent) {
	for _, sink := range sinks {
		invokeSinkSafely(sink, obs)
	}
}

func invokeSinkSafely(sink Sink, obs ObservedEvent) {
	defer func() {
		_ = recover()
	}()
	sink(obs)
}
