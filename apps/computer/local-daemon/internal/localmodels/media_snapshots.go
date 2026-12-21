package localmodels

import (
	"slices"
	"strings"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func cloneSpeechError(err *wire.LocalSpeechError) *wire.LocalSpeechError {
	if err == nil {
		return nil
	}
	copied := *err
	return &copied
}

func cloneSpeechSnapshotLocked(src *wire.LocalSpeechSnapshot) *wire.LocalSpeechSnapshot {
	if src == nil {
		return nil
	}
	copied := *src
	if src.Reason != nil {
		reason := *src.Reason
		copied.Reason = &reason
	}
	if src.Config != nil {
		cfg := *src.Config
		copied.Config = &cfg
	}
	if src.Runtime != nil {
		rt := *src.Runtime
		rt.IdleRemainingSeconds = cloneUint64Ptr(src.Runtime.IdleRemainingSeconds)
		copied.Runtime = &rt
	}
	if src.Models != nil {
		models := make([]wire.LocalSpeechModel, len(src.Models))
		for i, m := range src.Models {
			m.Languages = slices.Clone(m.Languages)
			m.Download = cloneSpeechDownloadProgress(m.Download)
			m.Error = cloneSpeechError(m.Error)
			models[i] = m
		}
		copied.Models = models
	}
	return &copied
}

func cloneTtsVoices(src []wire.LocalTtsVoice) []wire.LocalTtsVoice {
	if src == nil {
		return nil
	}
	out := make([]wire.LocalTtsVoice, len(src))
	for i, v := range src {
		v.IsClone = cloneBoolPtr(v.IsClone)
		out[i] = v
	}
	return out
}

func cloneTtsSnapshotLocked(src *wire.LocalTtsSnapshot) *wire.LocalTtsSnapshot {
	if src == nil {
		return nil
	}
	copied := *src
	if src.Reason != nil {
		reason := *src.Reason
		copied.Reason = &reason
	}
	if src.Config != nil {
		cfg := *src.Config
		copied.Config = &cfg
	}
	if src.Runtime != nil {
		rt := *src.Runtime
		rt.IdleRemainingSeconds = cloneUint64Ptr(src.Runtime.IdleRemainingSeconds)
		copied.Runtime = &rt
	}
	if src.Models != nil {
		models := make([]wire.LocalTtsModel, len(src.Models))
		for i, m := range src.Models {
			m.Languages = slices.Clone(m.Languages)
			m.OptInOnly = cloneBoolPtr(m.OptInOnly)
			m.Streaming = cloneBoolPtr(m.Streaming)
			m.SampleRate = cloneUint64Ptr(m.SampleRate)
			m.SupportsClone = cloneBoolPtr(m.SupportsClone)
			m.VoiceCount = cloneUint64Ptr(m.VoiceCount)
			m.Voices = cloneTtsVoices(m.Voices)
			m.Download = cloneSpeechDownloadProgress(m.Download)
			m.Error = cloneSpeechError(m.Error)
			models[i] = m
		}
		copied.Models = models
	}
	return &copied
}

// Snapshot returns a deep copy of the latest cached local speech snapshot, or
// nil when none has been observed yet.
func (s *SpeechLibrary) Snapshot() *wire.LocalSpeechSnapshot {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return cloneSpeechSnapshotLocked(s.current)
}

// Snapshot returns a deep copy of the latest cached local TTS snapshot, or nil
// when none has been observed yet.
func (t *TtsLibrary) Snapshot() *wire.LocalTtsSnapshot {
	if t == nil {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return cloneTtsSnapshotLocked(t.current)
}

// BusyModelIDs returns the IDs of local LLM/embedding models currently in the
// "downloading" or "loading" state, extracted safely under the library mutex.
func (l *Library) BusyModelIDs() []string {
	if l == nil {
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.current == nil {
		return nil
	}
	var ids []string
	for _, m := range l.current.Models {
		if m.State == "downloading" || m.State == "loading" {
			if trimmed := strings.TrimSpace(m.ID); trimmed != "" {
				ids = append(ids, trimmed)
			}
		}
	}
	return ids
}

// BusyModelIDs returns the IDs of local speech models currently in the
// "downloading" or "loading" state, extracted safely under the library mutex.
func (s *SpeechLibrary) BusyModelIDs() []string {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.current == nil {
		return nil
	}
	var ids []string
	for _, m := range s.current.Models {
		if m.State == "downloading" || m.State == "loading" {
			if trimmed := strings.TrimSpace(m.ID); trimmed != "" {
				ids = append(ids, trimmed)
			}
		}
	}
	return ids
}

// BusyModelIDs returns the IDs of local TTS models currently in the
// "downloading" or "loading" state, extracted safely under the library mutex.
func (t *TtsLibrary) BusyModelIDs() []string {
	if t == nil {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.current == nil {
		return nil
	}
	var ids []string
	for _, m := range t.current.Models {
		if m.State == "downloading" || m.State == "loading" {
			if trimmed := strings.TrimSpace(m.ID); trimmed != "" {
				ids = append(ids, trimmed)
			}
		}
	}
	return ids
}
