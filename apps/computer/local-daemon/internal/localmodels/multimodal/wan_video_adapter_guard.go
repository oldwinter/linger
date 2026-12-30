package multimodal

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"math/bits"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

const (
	// extraVideoBytesPerBaselineVolume accounts for Wan2.1 3D DiT spatio-temporal
	// token activations and 3D Causal VAE decode working-set growth per additional
	// baseline (832x480x49) voxel-frame volume (~1.3 GiB per extra baseline unit).
	extraVideoBytesPerBaselineVolume uint64 = (1 << 30) + (307 << 20)
)

// EstimateVideoPeakBytes computes an overflow-safe 24 GiB UMA ExclusiveLease
// peak-memory reservation for preset and req, scaling 3D DiT and temporal VAE
// working set above the preset's baseline (width * height * default_frames).
func EstimateVideoPeakBytes(preset VideoPreset, req VideoGenerateRequest) (uint64, error) {
	if req.Width <= 0 || req.Height <= 0 || req.FPS <= 0 || req.DurationSeconds <= 0 || req.NumFrames <= 0 || req.Steps <= 0 {
		return 0, fmt.Errorf("%w: video geometry, frames, and steps must be positive", ErrInvalidVideoRequest)
	}
	hiPx, reqPixels := bits.Mul64(uint64(req.Width), uint64(req.Height))
	if hiPx != 0 || reqPixels == 0 {
		return 0, fmt.Errorf("%w: video dimensions overflow", ErrInvalidVideoRequest)
	}
	hiVol, reqVoxels := bits.Mul64(reqPixels, uint64(req.NumFrames))
	if hiVol != 0 || reqVoxels == 0 {
		return 0, fmt.Errorf("%w: video frame volume overflow", ErrInvalidVideoRequest)
	}

	baseW := uint64(max(1, preset.DefaultWidth))
	baseH := uint64(max(1, preset.DefaultHeight))
	baseRawFrames := max(1, preset.DefaultDurationSeconds) * max(1, preset.DefaultFPS)
	baseFrames := uint64(((baseRawFrames + 3) / 4 * 4) + 1)
	_, basePixels := bits.Mul64(baseW, baseH)
	_, baseVoxels := bits.Mul64(basePixels, baseFrames)
	if baseVoxels == 0 {
		baseVoxels = 832 * 480 * 49
	}

	peak := preset.EstimatedPeakBytes
	if reqVoxels > baseVoxels {
		extraVoxels := reqVoxels - baseVoxels
		volExtra := mulDivCeilUint64(extraVoxels, extraVideoBytesPerBaselineVolume, baseVoxels)
		peak = saturatingAddPeakBytes(peak, volExtra)
	}
	return peak, nil
}

func validateConfiguredWanModelDirOnDisk(configured string) error {
	cleaned := filepath.Clean(strings.TrimSpace(configured))
	if cleaned == "" || cleaned == "." || cleaned == ".." {
		return errors.New("model_dir is invalid")
	}
	info, err := os.Lstat(cleaned)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("inspect model_dir: %w", err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return errors.New("model_dir must not be a symlink")
	}
	if !info.IsDir() {
		return errors.New("model_dir must be a directory")
	}
	return nil
}

func normalizeVideoRequest(req VideoGenerateRequest) (VideoGenerateRequest, VideoPreset, error) {
	modelID := strings.TrimSpace(req.Model)
	if modelID == "" {
		modelID = PresetWan21T2V13BID
	}
	if IsRejectedHeavyVideoModel(modelID) {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf(
			"%w: %q is a 14B-class/heavy video model that triggers Metal OOM on 24 GB Macs; use %s instead",
			ErrUnsupportedHeavyVideoModel, modelID, PresetWan21T2V13BID,
		)
	}
	preset, ok := LookupVideoPreset(modelID)
	if !ok {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf(
			"%w: %q (supported: %s)",
			ErrUnknownVideoPreset, modelID, PresetWan21T2V13BID,
		)
	}
	prompt := strings.TrimSpace(req.Prompt)
	if prompt == "" || len(prompt) > MaxPromptLength || strings.ContainsRune(prompt, '\x00') || !utf8.ValidString(prompt) {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf("%w: prompt must be non-empty UTF-8 up to %d characters without NUL", ErrInvalidVideoRequest, MaxPromptLength)
	}
	if len(req.NegativePrompt) > MaxPromptLength || strings.ContainsRune(req.NegativePrompt, '\x00') || !utf8.ValidString(req.NegativePrompt) {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf("%w: negative_prompt is invalid", ErrInvalidVideoRequest)
	}

	width := req.Width
	if width == 0 {
		width = preset.DefaultWidth
	}
	height := req.Height
	if height == 0 {
		height = preset.DefaultHeight
	}
	if width < MinVideoDimension || width > MaxVideoWidth || width%16 != 0 {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf("%w: width must be between %d and %d and divisible by 16", ErrInvalidVideoRequest, MinVideoDimension, MaxVideoWidth)
	}
	if height < MinVideoDimension || height > MaxVideoHeight || height%16 != 0 {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf("%w: height must be between %d and %d and divisible by 16", ErrInvalidVideoRequest, MinVideoDimension, MaxVideoHeight)
	}

	fps := req.FPS
	if fps == 0 {
		fps = preset.DefaultFPS
	}
	if fps < MinVideoFPS || fps > MaxVideoFPS {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf("%w: fps must be between %d and %d", ErrInvalidVideoRequest, MinVideoFPS, MaxVideoFPS)
	}

	duration := req.DurationSeconds
	if duration == 0 {
		duration = preset.DefaultDurationSeconds
	}
	if duration < MinVideoDurationSeconds || duration > MaxVideoDurationSeconds {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf("%w: duration_seconds must be between %d and %d on 24 GB hosts", ErrInvalidVideoRequest, MinVideoDurationSeconds, MaxVideoDurationSeconds)
	}

	numFrames := req.NumFrames
	if numFrames == 0 {
		// Wan2.1 temporal VAE uses 4k+1 frames (for example 49 frames for 3s @ 16fps).
		raw := duration * fps
		numFrames = ((raw + 3) / 4 * 4) + 1
	}
	maxFrames := MaxVideoDurationSeconds*MaxVideoFPS + 1
	if numFrames < 5 || numFrames > maxFrames || (numFrames-1)%4 != 0 {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf("%w: num_frames must be between 5 and %d and satisfy 4n+1", ErrInvalidVideoRequest, maxFrames)
	}

	steps := req.Steps
	if steps == 0 {
		steps = preset.DefaultSteps
	}
	if steps < 1 || steps > MaxVideoInferenceSteps {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf("%w: steps must be between 1 and %d", ErrInvalidVideoRequest, MaxVideoInferenceSteps)
	}
	if req.Guidance != nil && (math.IsNaN(*req.Guidance) || math.IsInf(*req.Guidance, 0) || *req.Guidance < 0 || *req.Guidance > 30) {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf("%w: guidance must be between 0 and 30", ErrInvalidVideoRequest)
	}
	if req.Seed != nil && *req.Seed < 0 {
		return VideoGenerateRequest{}, VideoPreset{}, fmt.Errorf("%w: seed must be non-negative", ErrInvalidVideoRequest)
	}

	normalized := req
	normalized.Model = preset.ID
	normalized.Prompt = prompt
	normalized.NegativePrompt = strings.TrimSpace(req.NegativePrompt)
	normalized.Width = width
	normalized.Height = height
	normalized.FPS = fps
	normalized.DurationSeconds = duration
	normalized.NumFrames = numFrames
	normalized.Steps = steps
	normalized.Guidance = canonicalizeNonNegativeFloatPtr(req.Guidance)
	return normalized, preset, nil
}

func readBoundedVideo(r io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, fmt.Errorf("%w: read video bytes: %w", ErrWanWorkerFailed, err)
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("%w: video exceeds %d byte limit", ErrWanWorkerFailed, limit)
	}
	if len(data) == 0 {
		return nil, fmt.Errorf("%w: empty video body", ErrWanWorkerFailed)
	}
	return data, nil
}

// verifyVideoPayloadIntegrity validates complete, un-truncated ISO BMFF MP4
// box framing (requiring both moov/moof metadata and a non-empty mdat box while
// rejecting truncated or unfinalized mux outputs) and EBML WebM DocType="webm"
// containers whose Segment carries well-formed non-empty EBML child elements.
func verifyVideoPayloadIntegrity(data []byte) (string, bool) {
	if len(data) >= 16 && string(data[4:8]) == "ftyp" {
		if !isCompleteValidMP4(data) {
			return "", false
		}
		return "video/mp4", true
	}
	if len(data) >= 12 &&
		data[0] == 0x1A && data[1] == 0x45 && data[2] == 0xDF && data[3] == 0xA3 {
		if !isCompleteValidWebM(data) {
			return "", false
		}
		return "video/webm", true
	}
	return "", false
}

func isPrintableFourCC(raw []byte) bool {
	if len(raw) != 4 {
		return false
	}
	for _, b := range raw {
		if b < 0x20 || b > 0x7e {
			return false
		}
	}
	return true
}

func isCompleteValidMP4(data []byte) bool {
	total := uint64(len(data))
	if total < 16 {
		return false
	}
	ftypSize := uint64(binary.BigEndian.Uint32(data[0:4]))
	if ftypSize < 16 || ftypSize%4 != 0 || ftypSize > total {
		return false
	}
	if string(data[4:8]) != "ftyp" || !isPrintableFourCC(data[8:12]) {
		return false
	}

	pos := uint64(0)
	sawMeta := false
	sawMdat := false
	for pos < total {
		if total-pos < 8 {
			return false
		}
		size32 := binary.BigEndian.Uint32(data[pos : pos+4])
		typeBytes := data[pos+4 : pos+8]
		if !isPrintableFourCC(typeBytes) {
			return false
		}
		boxType := string(typeBytes)
		var boxSize uint64
		var headerSize uint64
		switch size32 {
		case 0:
			headerSize = 8
			boxSize = total - pos
			if boxSize <= headerSize {
				return false
			}
		case 1:
			if total-pos < 16 {
				return false
			}
			headerSize = 16
			boxSize = binary.BigEndian.Uint64(data[pos+8 : pos+16])
			if boxSize < 16 || boxSize > total-pos {
				return false
			}
		default:
			if size32 < 8 {
				return false
			}
			headerSize = 8
			boxSize = uint64(size32)
			if boxSize > total-pos {
				return false
			}
		}

		switch boxType {
		case "moov", "moof":
			if boxSize <= headerSize {
				return false
			}
			sawMeta = true
		case "mdat":
			if boxSize <= headerSize {
				return false
			}
			sawMdat = true
		}
		pos += boxSize
	}
	return pos == total && sawMeta && sawMdat
}

func isCanonicalEBMLVintID(id uint32, width int) bool {
	switch width {
	case 1:
		return id >= 0x81 && id <= 0xFE
	case 2:
		return id >= 0x407F && id <= 0x7FFE
	case 3:
		return id >= 0x203FFF && id <= 0x3FFFFE
	case 4:
		return id >= 0x101FFFFF && id <= 0x1FFFFFFE
	default:
		return false
	}
}

func readEBMLVintID(buf []byte) (id uint32, length int, ok bool) {
	if len(buf) == 0 || buf[0] == 0 {
		return 0, 0, false
	}
	first := buf[0]
	for width := 1; width <= 4; width++ {
		mask := byte(1 << (8 - width))
		if first&mask != 0 {
			if len(buf) < width {
				return 0, 0, false
			}
			var val uint32
			for i := 0; i < width; i++ {
				val = (val << 8) | uint32(buf[i])
			}
			if !isCanonicalEBMLVintID(val, width) {
				return 0, 0, false
			}
			return val, width, true
		}
	}
	return 0, 0, false
}

func readEBMLVintSize(buf []byte) (size uint64, unknown bool, length int, ok bool) {
	if len(buf) == 0 || buf[0] == 0 {
		return 0, false, 0, false
	}
	first := buf[0]
	for width := 1; width <= 8; width++ {
		mask := byte(1 << (8 - width))
		if first&mask != 0 {
			if len(buf) < width {
				return 0, false, 0, false
			}
			val := uint64(first & (mask - 1))
			allOnes := (first & (mask - 1)) == (mask - 1)
			for i := 1; i < width; i++ {
				val = (val << 8) | uint64(buf[i])
				if buf[i] != 0xFF {
					allOnes = false
				}
			}
			return val, allOnes, width, true
		}
	}
	return 0, false, 0, false
}

func isCompleteValidWebM(data []byte) bool {
	total := uint64(len(data))
	if total < 12 {
		return false
	}
	hdrSize, hdrUnknown, hdrLen, ok := readEBMLVintSize(data[4:])
	if !ok || hdrUnknown || hdrSize < 4 {
		return false
	}
	hdrStart := uint64(4 + hdrLen)
	if hdrStart > total || hdrSize > total-hdrStart {
		return false
	}
	hdrEnd := hdrStart + hdrSize

	// Parse EBML Header children and verify DocType (0x4282) == "webm".
	sawWebMDocType := false
	pos := hdrStart
	for pos < hdrEnd {
		elemID, idLen, idOK := readEBMLVintID(data[pos:hdrEnd])
		if !idOK {
			return false
		}
		pos += uint64(idLen)
		elemSize, elemUnknown, sizeLen, sizeOK := readEBMLVintSize(data[pos:hdrEnd])
		if !sizeOK || elemUnknown {
			return false
		}
		pos += uint64(sizeLen)
		if elemSize > hdrEnd-pos {
			return false
		}
		if elemID == 0x4282 {
			docType := strings.TrimRight(string(data[pos:pos+elemSize]), "\x00")
			if docType != "webm" {
				return false
			}
			sawWebMDocType = true
		}
		pos += elemSize
	}
	if !sawWebMDocType || pos != hdrEnd {
		return false
	}

	// Skip optional Void (0xEC) / CRC-32 (0xBF) elements before Matroska Segment (0x18538067).
	for pos < total {
		elemID, idLen, idOK := readEBMLVintID(data[pos:])
		if !idOK {
			return false
		}
		pos += uint64(idLen)
		segSize, segUnknown, sizeLen, sizeOK := readEBMLVintSize(data[pos:])
		if !sizeOK {
			return false
		}
		pos += uint64(sizeLen)
		if elemID == 0xEC || elemID == 0xBF {
			if segUnknown || segSize > total-pos {
				return false
			}
			pos += segSize
			continue
		}
		if elemID != 0x18538067 {
			return false
		}
		if segUnknown {
			return isValidWebMSegmentPayload(data[pos:total])
		}
		if segSize == 0 || segSize > total-pos {
			return false
		}
		if !isValidWebMSegmentPayload(data[pos : pos+segSize]) {
			return false
		}
		pos += segSize
		return hasOnlyTrailingEBMLGlobalPadding(data[pos:total])
	}
	return false
}

func isWebMSegmentMasterID(id uint32) bool {
	switch id {
	case 0x114D9B74, // SeekHead
		0x1549A966, // Info
		0x1654AE6B, // Tracks
		0x1043A770, // Chapters
		0x1F43B675, // Cluster
		0x1C53BB6B, // Cues
		0x1941A469, // Attachments
		0x1254C367: // Tags
		return true
	default:
		return false
	}
}

func hasValidKnownSizeEBMLChildren(buf []byte) bool {
	total := uint64(len(buf))
	if total == 0 {
		return false
	}
	pos := uint64(0)
	nonPaddingCount := 0
	for pos < total {
		elemID, idLen, idOK := readEBMLVintID(buf[pos:total])
		if !idOK {
			return false
		}
		pos += uint64(idLen)
		elemSize, elemUnknown, sizeLen, sizeOK := readEBMLVintSize(buf[pos:total])
		if !sizeOK || elemUnknown {
			return false
		}
		pos += uint64(sizeLen)
		if elemSize > total-pos {
			return false
		}
		if elemID != 0xEC && elemID != 0xBF {
			nonPaddingCount++
		}
		pos += elemSize
	}
	return pos == total && nonPaddingCount > 0
}

func consumeUnknownSizeWebMCluster(seg []byte, start, total uint64) (uint64, bool) {
	pos := start
	sawChild := false
	for pos < total {
		childID, idLen, idOK := readEBMLVintID(seg[pos:total])
		if !idOK {
			return 0, false
		}
		if isWebMSegmentMasterID(childID) || childID == 0x18538067 {
			return pos, sawChild
		}
		pos += uint64(idLen)
		childSize, childUnknown, sizeLen, sizeOK := readEBMLVintSize(seg[pos:total])
		if !sizeOK || childUnknown {
			return 0, false
		}
		pos += uint64(sizeLen)
		if childSize > total-pos {
			return 0, false
		}
		if childID != 0xEC && childID != 0xBF && childSize > 0 {
			sawChild = true
		}
		pos += childSize
	}
	return pos, sawChild
}

func isValidWebMSegmentPayload(seg []byte) bool {
	total := uint64(len(seg))
	if total == 0 {
		return false
	}
	pos := uint64(0)
	sawContent := false
	for pos < total {
		elemID, idLen, idOK := readEBMLVintID(seg[pos:total])
		if !idOK {
			return false
		}
		pos += uint64(idLen)
		elemSize, elemUnknown, sizeLen, sizeOK := readEBMLVintSize(seg[pos:total])
		if !sizeOK {
			return false
		}
		pos += uint64(sizeLen)

		if elemID == 0xEC || elemID == 0xBF {
			if elemUnknown || elemSize > total-pos {
				return false
			}
			pos += elemSize
			continue
		}
		if elemUnknown {
			if elemID != 0x1F43B675 {
				return false
			}
			nextPos, clusterOK := consumeUnknownSizeWebMCluster(seg, pos, total)
			if !clusterOK {
				return false
			}
			pos = nextPos
			sawContent = true
			continue
		}
		if elemSize > total-pos {
			return false
		}
		if isWebMSegmentMasterID(elemID) {
			if !hasValidKnownSizeEBMLChildren(seg[pos : pos+elemSize]) {
				return false
			}
			sawContent = true
		}
		pos += elemSize
	}
	return pos == total && sawContent
}

func hasOnlyTrailingEBMLGlobalPadding(buf []byte) bool {
	total := uint64(len(buf))
	pos := uint64(0)
	for pos < total {
		elemID, idLen, idOK := readEBMLVintID(buf[pos:total])
		if !idOK || (elemID != 0xEC && elemID != 0xBF) {
			return false
		}
		pos += uint64(idLen)
		elemSize, elemUnknown, sizeLen, sizeOK := readEBMLVintSize(buf[pos:total])
		if !sizeOK || elemUnknown {
			return false
		}
		pos += uint64(sizeLen)
		if elemSize > total-pos {
			return false
		}
		pos += elemSize
	}
	return pos == total
}
