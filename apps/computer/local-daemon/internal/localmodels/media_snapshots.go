package localmodels

import (
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// Snapshot returns a copy of the latest cached local speech snapshot, or nil
// when none has been observed yet.
func (s *SpeechLibrary) Snapshot() *wire.LocalSpeechSnapshot {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.current == nil {
		return nil
	}
	copied := *s.current
	if s.current.Runtime != nil {
		rt := *s.current.Runtime
		copied.Runtime = &rt
	}
	return &copied
}

// Snapshot returns a copy of the latest cached local TTS snapshot, or nil
// when none has been observed yet.
func (t *TtsLibrary) Snapshot() *wire.LocalTtsSnapshot {
	if t == nil {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.current == nil {
		return nil
	}
	copied := *t.current
	if t.current.Runtime != nil {
		rt := *t.current.Runtime
		copied.Runtime = &rt
	}
	return &copied
}
