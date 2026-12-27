package voicetranscription

import (
	"context"
	"errors"
	"strings"
)

// ErrProviderNotConfigured is returned while no Soniox key is in effect.
var ErrProviderNotConfigured = errors.New("voice transcription provider has no API key")

// KeyedSonioxTranscriber reads the Soniox key at each call, so a key saved
// while TeamHub runs applies to the next block and every replica agrees.
type KeyedSonioxTranscriber struct {
	key func(context.Context) (string, error)
	cfg SonioxConfig
}

// NewKeyedSonioxTranscriber transcribes with cfg and the key key returns; an
// empty key means Soniox is not configured. cfg.APIKey is ignored.
func NewKeyedSonioxTranscriber(key func(context.Context) (string, error), cfg SonioxConfig) *KeyedSonioxTranscriber {
	return &KeyedSonioxTranscriber{key: key, cfg: cfg}
}

// WithSpeechOptions returns a derived transcriber sharing the same key source
// and transport configuration with per-session language hints and personal
// vocabulary terms applied. Passing empty languageHints explicitly clears any
// base hints so Soniox auto-detects language instead of falling back to defaults.
func (t *KeyedSonioxTranscriber) WithSpeechOptions(languageHints, customVocabulary []string) *KeyedSonioxTranscriber {
	if t == nil {
		return nil
	}
	if slicesEqual(t.cfg.LanguageHints, languageHints) && slicesEqual(t.cfg.CustomVocabulary, customVocabulary) {
		return t
	}
	cfg := t.cfg
	if len(languageHints) > 0 {
		cfg.LanguageHints = append([]string(nil), languageHints...)
	} else {
		cfg.LanguageHints = nil
	}
	if len(customVocabulary) > 0 {
		cfg.CustomVocabulary = append([]string(nil), customVocabulary...)
	} else {
		cfg.CustomVocabulary = nil
	}
	return &KeyedSonioxTranscriber{key: t.key, cfg: cfg}
}

func slicesEqual(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// Ready reports whether a Soniox key is in effect now. A failed key read is
// an error, not "no key", so the caller retries instead of giving up on
// archive recovery.
func (t *KeyedSonioxTranscriber) Ready(ctx context.Context) (bool, error) {
	if t == nil || t.key == nil {
		return false, nil
	}
	key, err := t.key(ctx)
	if err != nil {
		return false, err
	}
	return strings.TrimSpace(key) != "", nil
}

// TranscribeArchivePCM transcribes one block with the key in effect now.
func (t *KeyedSonioxTranscriber) TranscribeArchivePCM(ctx context.Context, pcm []byte) ([]StreamingResult, error) {
	if t == nil || t.key == nil {
		return nil, ErrProviderNotConfigured
	}
	key, err := t.key(ctx)
	if err != nil {
		return nil, errors.Join(ErrProviderFailure, err)
	}
	key = strings.TrimSpace(key)
	if key == "" {
		return nil, ErrProviderNotConfigured
	}
	cfg := t.cfg
	cfg.APIKey = key
	transcriber, err := NewSonioxTranscriber(cfg)
	if err != nil {
		return nil, err
	}
	return transcriber.TranscribeArchivePCM(ctx, pcm)
}
