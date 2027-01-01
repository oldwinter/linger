package meetingworkspace

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// ExportAudioSampleRate is the normalized PCM WAV sample rate for multi-segment #1937 clip export.
	ExportAudioSampleRate = 16_000
	// ExportAudioChannels is mono channel count for multi-segment #1937 clip export.
	ExportAudioChannels = 1
	// MaxExportAudioRanges caps trim selections per single export request.
	MaxExportAudioRanges = 500
	// MaxExportAudioTotalMS caps total exported WAV duration per request (30 minutes).
	MaxExportAudioTotalMS = 30 * 60 * 1000
)

// AudioTrimRange requests one meeting-timeline range [StartOffsetMS, EndOffsetMS)
// for multi-segment WAV + WebVTT export.
type AudioTrimRange struct {
	StartOffsetMS int64
	EndOffsetMS   int64
	Text          string
}

// AudioSegmentSliceDecoder decodes exact 16 kHz mono signed 16-bit PCM bytes
// for one immutable AudioSegmentTrimSlice [LocalStartMS, LocalEndMS).
type AudioSegmentSliceDecoder func(ctx context.Context, slice AudioSegmentTrimSlice) ([]byte, error)

// ExportAudioClipInput requests a #1937-compatible trimmed WAV + WebVTT export
// spanning one or more immutable capture segments.
type ExportAudioClipInput struct {
	TenantID     string
	OwnerActorID string
	MeetingID    string
	Ranges       []AudioTrimRange
}

// ExportAudioClipResult carries derived PCM WAV audio, aligned WebVTT cues,
// and the exact immutable per-segment slices consumed.
type ExportAudioClipResult struct {
	MeetingID  string
	DurationMS int64
	SampleRate int
	Channels   int
	WAVBytes   []byte
	WAVBase64  string
	WAVSHA256  string
	WebVTT     string
	Slices     []AudioSegmentTrimSlice
}

// ExportMeetingAudioClip wires ResolveMultiSegmentAudioTrimRanges directly into
// the real #1937 WAV + WebVTT clip export path, slicing immutable segment audio
// objects without mutating any stored recording.
func (s *Service) ExportMeetingAudioClip(ctx context.Context, input ExportAudioClipInput) (ExportAudioClipResult, error) {
	if len(input.Ranges) == 0 || len(input.Ranges) > MaxExportAudioRanges {
		return ExportAudioClipResult{}, fmt.Errorf("%w: ranges must contain 1..%d entries", ErrInvalidInput, MaxExportAudioRanges)
	}
	var totalRequestedMS int64
	for _, r := range input.Ranges {
		if r.StartOffsetMS < 0 || r.EndOffsetMS <= r.StartOffsetMS {
			return ExportAudioClipResult{}, fmt.Errorf("%w: each trim range must satisfy 0 <= start_offset_ms < end_offset_ms", ErrInvalidInput)
		}
		totalRequestedMS += r.EndOffsetMS - r.StartOffsetMS
		if totalRequestedMS > MaxExportAudioTotalMS {
			return ExportAudioClipResult{}, fmt.Errorf("%w: total exported duration exceeds limit", ErrInvalidInput)
		}
	}

	capture, err := s.authorizeCapture(ctx, input.TenantID, input.OwnerActorID, input.MeetingID)
	if err != nil {
		return ExportAudioClipResult{}, err
	}
	if capture.AudioDeletedAt.Valid {
		return ExportAudioClipResult{}, ErrAudioNotRetained
	}

	segments, err := s.listCaptureSegmentsSummaryTx(ctx, s.queries, input.OwnerActorID, capture)
	if err != nil {
		return ExportAudioClipResult{}, err
	}
	if s.decodeAudioSegmentSlice == nil {
		return ExportAudioClipResult{}, ErrSTTUnavailable
	}

	// Build a lookup of verified retained audio references so only server-verified
	// capture-bound audio objects can ever be read.
	segRows, err := s.queries.ListMeetingCaptureSegments(ctx, store.ListMeetingCaptureSegmentsParams{
		TenantID:                capture.TenantID,
		MeetingCaptureSessionID: capture.ID,
	})
	if err != nil {
		return ExportAudioClipResult{}, fmt.Errorf("list capture segments for export: %w", err)
	}
	deletedKeys := deletedObjectKeySet(capture.AudioDeletedObjectKeys)
	verifiedMediaTypeBySegID := make(map[string]string, len(segments))
	verifiedKeyBySegID := make(map[string]string, len(segments))
	if seg0Ref, ok, seg0Err := s.resolveSingleCaptureAudioRefTx(
		ctx, s.queries, capture.TenantID, capture.ID,
		pgTextAdapter{s: capture.SourceAudioDocumentVersionID.String, valid: capture.SourceAudioDocumentVersionID.Valid},
		pgTextAdapter{s: capture.DocumentVersionID.String, valid: capture.DocumentVersionID.Valid},
		pgTextAdapter{s: capture.TranscriptDocumentVersionID.String, valid: capture.TranscriptDocumentVersionID.Valid},
		deletedKeys,
	); seg0Err != nil {
		return ExportAudioClipResult{}, seg0Err
	} else if ok {
		verifiedKeyBySegID[capture.ID+":segment-0"] = seg0Ref.ObjectKey
		verifiedMediaTypeBySegID[capture.ID+":segment-0"] = seg0Ref.MediaType
	}
	for _, seg := range segRows {
		if seg.Status != "finalized" || seg.AudioDeletedAt.Valid {
			continue
		}
		if ref, ok, refErr := s.resolveContinuationSegmentAudioRefTx(ctx, s.queries, input.OwnerActorID, capture, seg, deletedKeys); refErr != nil {
			return ExportAudioClipResult{}, refErr
		} else if ok {
			verifiedKeyBySegID[seg.ID] = ref.ObjectKey
			verifiedMediaTypeBySegID[seg.ID] = ref.MediaType
		}
	}

	// Load transcript utterances once in case a range omits cue text.
	var transcriptCues []ResolvedSegment
	if ws, wsErr := s.buildTranscriptWorkspace(ctx, s.queries, capture, input.TenantID, input.OwnerActorID); wsErr == nil {
		transcriptCues = ws.Segments
	}
	baseOffsetMS := capture.RequestedTranscriptStartOffsetMs
	if capture.TranscriptStartOffsetMs.Valid {
		baseOffsetMS = capture.TranscriptStartOffsetMs.Int64
	}

	var combinedPCM bytes.Buffer
	allSlices := make([]AudioSegmentTrimSlice, 0, len(input.Ranges))
	vttCues := make([]string, 0, len(input.Ranges))
	var vttCursorMS int64

	for idx, r := range input.Ranges {
		trimSlices, trimErr := ResolveMultiSegmentAudioTrimRanges(segments, r.StartOffsetMS, r.EndOffsetMS)
		if trimErr != nil {
			return ExportAudioClipResult{}, trimErr
		}
		var rangePCMBytes int64
		for i := range trimSlices {
			sl := trimSlices[i]
			verifiedKey, ok := verifiedKeyBySegID[sl.SegmentID]
			if !ok || verifiedKey == "" || verifiedKey != sl.AudioObjectKey {
				return ExportAudioClipResult{}, ErrAudioNotRetained
			}
			extRefs, refErr := s.queries.CheckAudioObjectExternalReferenceCount(ctx, store.CheckAudioObjectExternalReferenceCountParams{
				CaptureSessionID: capture.ID,
				ObjectKey:        verifiedKey,
			})
			if refErr != nil {
				return ExportAudioClipResult{}, fmt.Errorf("verify exclusive audio ownership for export: %w", refErr)
			}
			if extRefs > 0 {
				return ExportAudioClipResult{}, ErrAudioNotRetained
			}
			sl.AudioMediaType = verifiedMediaTypeBySegID[sl.SegmentID]
			pcm, decErr := s.decodeAudioSegmentSlice(ctx, sl)
			if decErr != nil {
				return ExportAudioClipResult{}, decErr
			}
			if len(pcm)%2 != 0 {
				return ExportAudioClipResult{}, fmt.Errorf("decoded audio slice has odd PCM byte count (%d)", len(pcm))
			}
			expectedBytes := (sl.LocalEndMS - sl.LocalStartMS) * int64(ExportAudioSampleRate*ExportAudioChannels*2/1000)
			if int64(len(pcm)) == 0 && expectedBytes > 0 {
				return ExportAudioClipResult{}, ErrAudioNotRetained
			}
			_, _ = combinedPCM.Write(pcm)
			rangePCMBytes += int64(len(pcm))
			allSlices = append(allSlices, sl)
		}

		rangeDurMS := rangePCMBytes / int64(ExportAudioSampleRate*ExportAudioChannels*2/1000)
		if rangeDurMS <= 0 {
			rangeDurMS = r.EndOffsetMS - r.StartOffsetMS
		}
		cueText := strings.TrimSpace(r.Text)
		if cueText == "" {
			cueText = overlappingCueText(transcriptCues, baseOffsetMS, r.StartOffsetMS, r.EndOffsetMS)
		}
		if cueText == "" {
			cueText = fmt.Sprintf("Clip %d", idx+1)
		}
		cueStart := vttCursorMS
		vttCursorMS += rangeDurMS
		vttCues = append(vttCues, fmt.Sprintf("%d\n%s --> %s\n%s", idx+1, formatWebVTTTime(cueStart), formatWebVTTTime(vttCursorMS), cueText))
	}

	pcmBytes := combinedPCM.Bytes()
	if len(pcmBytes) == 0 {
		return ExportAudioClipResult{}, ErrAudioNotRetained
	}
	wavBytes := EncodePCM16WAV(pcmBytes, ExportAudioSampleRate, ExportAudioChannels)
	digest := sha256.Sum256(wavBytes)
	durationMS := int64(len(pcmBytes)) / int64(ExportAudioSampleRate*ExportAudioChannels*2/1000)
	vtt := "WEBVTT\n\n" + strings.Join(vttCues, "\n\n") + "\n"

	return ExportAudioClipResult{
		MeetingID:  capture.ID,
		DurationMS: durationMS,
		SampleRate: ExportAudioSampleRate,
		Channels:   ExportAudioChannels,
		WAVBytes:   wavBytes,
		WAVBase64:  base64.StdEncoding.EncodeToString(wavBytes),
		WAVSHA256:  hex.EncodeToString(digest[:]),
		WebVTT:     vtt,
		Slices:     allSlices,
	}, nil
}

// EncodePCM16WAV wraps signed 16-bit little-endian PCM bytes in a standard
// 44-byte RIFF/WAVE header.
func EncodePCM16WAV(pcm []byte, sampleRate, channels int) []byte {
	if sampleRate <= 0 {
		sampleRate = ExportAudioSampleRate
	}
	if channels <= 0 {
		channels = ExportAudioChannels
	}
	blockAlign := channels * 2
	byteRate := sampleRate * blockAlign
	dataSize := uint32(len(pcm))
	out := make([]byte, 44+len(pcm))
	copy(out[0:4], "RIFF")
	binary.LittleEndian.PutUint32(out[4:8], 36+dataSize)
	copy(out[8:12], "WAVE")
	copy(out[12:16], "fmt ")
	binary.LittleEndian.PutUint32(out[16:20], 16)
	binary.LittleEndian.PutUint16(out[20:22], 1)
	binary.LittleEndian.PutUint16(out[22:24], uint16(channels))
	binary.LittleEndian.PutUint32(out[24:28], uint32(sampleRate))
	binary.LittleEndian.PutUint32(out[28:32], uint32(byteRate))
	binary.LittleEndian.PutUint16(out[32:34], uint16(blockAlign))
	binary.LittleEndian.PutUint16(out[34:36], 16)
	copy(out[36:40], "data")
	binary.LittleEndian.PutUint32(out[40:44], dataSize)
	copy(out[44:], pcm)
	return out
}

func overlappingCueText(segments []ResolvedSegment, baseOffsetMS, startMS, endMS int64) string {
	parts := make([]string, 0, 4)
	for _, seg := range segments {
		relStart := max(int64(0), seg.StartOffsetMS-baseOffsetMS)
		relEnd := max(relStart, seg.EndOffsetMS-baseOffsetMS)
		if relEnd <= startMS || relStart >= endMS {
			continue
		}
		text := strings.TrimSpace(seg.Text)
		if text == "" {
			continue
		}
		if label := strings.TrimSpace(seg.SpeakerName); label != "" {
			parts = append(parts, label+": "+text)
		} else {
			parts = append(parts, text)
		}
	}
	return strings.Join(parts, " ")
}

func formatWebVTTTime(ms int64) string {
	if ms < 0 {
		ms = 0
	}
	wholeSeconds := ms / 1000
	millis := ms % 1000
	hours := wholeSeconds / 3600
	minutes := (wholeSeconds % 3600) / 60
	seconds := wholeSeconds % 60
	if hours > 0 {
		return fmt.Sprintf("%02d:%02d:%02d.%03d", hours, minutes, seconds, millis)
	}
	return fmt.Sprintf("%02d:%02d.%03d", minutes, seconds, millis)
}
