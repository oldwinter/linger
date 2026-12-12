package localmodels

import (
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// Snapshot returns a copy of the latest cached local speech snapshot, or nil
// when none has been observed yet.
func (l *SpeechLibrary) Snapshot() *wire.LocalSpeechSnapshot {
	if l == nil {
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.current == nil {
		return nil
	}
	copied := *l.current
	if l.current.Runtime != nil {
		rt := *l.current.Runtime
		copied.Runtime = &rt
	}
	return &copied
}

// Snapshot returns a copy of the latest cached local TTS snapshot, or nil
// when none has been observed yet.
func (l *TtsLibrary) Snapshot() *wire.LocalTtsSnapshot {
	if l == nil {
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.current == nil {
		return nil
	}
	copied := *l.current
	if l.current.Runtime != nil {
		rt := *l.current.Runtime
		copied.Runtime = &rt
	}
	return &copied
}
