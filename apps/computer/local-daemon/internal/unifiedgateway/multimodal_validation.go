package unifiedgateway

import (
	"errors"
	"math"
)

func validateSpeechTranscribeOutput(out SpeechTranscribeOutput) error {
	if out.Duration != nil {
		d := *out.Duration
		if math.IsNaN(d) || math.IsInf(d, 0) || d < 0 {
			return errors.New("local speech transcription engine returned an invalid audio duration")
		}
	}
	var prevStart, prevEnd float64
	for i, seg := range out.Segments {
		if math.IsNaN(seg.Start) || math.IsInf(seg.Start, 0) || seg.Start < 0 {
			return errors.New("local speech transcription engine returned an invalid segment start timestamp")
		}
		if math.IsNaN(seg.End) || math.IsInf(seg.End, 0) || seg.End < seg.Start {
			return errors.New("local speech transcription engine returned an invalid segment end timestamp")
		}
		if i > 0 && (seg.Start < prevStart || seg.End < prevEnd) {
			return errors.New("local speech transcription engine returned non-monotonic segment timestamps")
		}
		prevStart = seg.Start
		prevEnd = seg.End
	}
	return nil
}

func buildVerboseTranscriptionPayload(out SpeechTranscribeOutput) map[string]any {
	segments := make([]map[string]any, 0, len(out.Segments))
	for idx, seg := range out.Segments {
		segments = append(segments, map[string]any{
			"id":    idx,
			"start": seg.Start,
			"end":   seg.End,
			"text":  seg.Text,
		})
	}
	payload := map[string]any{
		"task":     "transcribe",
		"language": out.Language,
		"text":     out.Text,
		"segments": segments,
	}
	if out.Duration != nil {
		payload["duration"] = *out.Duration
	}
	return payload
}
