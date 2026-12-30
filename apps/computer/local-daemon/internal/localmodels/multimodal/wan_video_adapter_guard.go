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
	if ftypSize < 16 || ftypSize%4 != 0 || ftypSize > total || string(data[4:8]) != "ftyp" || !isPrintableFourCC(data[8:12]) {
		return false
	}
	pos, sawMeta, sawMdat := uint64(0), false, false
	for pos < total {
		if total-pos < 8 || !isPrintableFourCC(data[pos+4:pos+8]) {
			return false
		}
		size32, boxType := binary.BigEndian.Uint32(data[pos:pos+4]), string(data[pos+4:pos+8])
		headerSize, boxSize := uint64(8), uint64(size32)
		switch size32 {
		case 0:
			boxSize = total - pos
		case 1:
			if total-pos < 16 {
				return false
			}
			headerSize, boxSize = 16, binary.BigEndian.Uint64(data[pos+8:pos+16])
		}
		if boxSize < headerSize || boxSize > total-pos || (size32 == 0 && boxSize <= headerSize) {
			return false
		}
		if (boxType == "moov" || boxType == "moof" || boxType == "mdat") && boxSize <= headerSize {
			return false
		}
		sawMeta = sawMeta || boxType == "moov" || boxType == "moof"
		sawMdat = sawMdat || boxType == "mdat"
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

func readEBMLVintID(buf []byte) (uint32, int, bool) {
	if len(buf) == 0 || buf[0] == 0 {
		return 0, 0, false
	}
	width := bits.LeadingZeros8(buf[0]) + 1
	if width > 4 || len(buf) < width {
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

func readEBMLVintSize(buf []byte) (uint64, bool, int, bool) {
	if len(buf) == 0 || buf[0] == 0 {
		return 0, false, 0, false
	}
	width := bits.LeadingZeros8(buf[0]) + 1
	if len(buf) < width {
		return 0, false, 0, false
	}
	mask := byte(1 << (8 - width))
	val := uint64(buf[0] & (mask - 1))
	allOnes := val == uint64(mask-1)
	for i := 1; i < width; i++ {
		val = (val << 8) | uint64(buf[i])
		allOnes = allOnes && buf[i] == 0xFF
	}
	return val, allOnes, width, true
}

func readMatroskaNumericVint(buf []byte) (uint64, int, bool) {
	val, _, width, ok := readEBMLVintSize(buf)
	return val, width, ok
}

func isCompleteValidWebM(data []byte) bool {
	total := uint64(len(data))
	if total < 12 {
		return false
	}
	hdrSize, hdrUnknown, hdrLen, ok := readEBMLVintSize(data[4:])
	hdrStart := uint64(4 + hdrLen)
	if !ok || hdrUnknown || hdrSize < 4 || hdrStart > total || hdrSize > total-hdrStart {
		return false
	}
	hdrEnd := hdrStart + hdrSize

	sawWebMDocType, pos := false, hdrStart
	for pos < hdrEnd {
		elemID, payload, nextPos, childOK := readKnownEBMLChild(data, pos, hdrEnd)
		if !childOK {
			return false
		}
		if elemID == 0x4282 {
			if strings.TrimRight(string(payload), "\x00") != "webm" {
				return false
			}
			sawWebMDocType = true
		}
		pos = nextPos
	}
	if !sawWebMDocType || pos != hdrEnd {
		return false
	}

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
		if segSize == 0 || segSize > total-pos || !isValidWebMSegmentPayload(data[pos:pos+segSize]) {
			return false
		}
		return hasOnlyTrailingEBMLGlobalPadding(data[pos+segSize : total])
	}
	return false
}

func readKnownEBMLChild(buf []byte, pos, total uint64) (uint32, []byte, uint64, bool) {
	elemID, idLen, idOK := readEBMLVintID(buf[pos:total])
	if !idOK {
		return 0, nil, 0, false
	}
	pos += uint64(idLen)
	elemSize, elemUnknown, sizeLen, sizeOK := readEBMLVintSize(buf[pos:total])
	if !sizeOK || elemUnknown {
		return 0, nil, 0, false
	}
	pos += uint64(sizeLen)
	if elemSize > total-pos {
		return 0, nil, 0, false
	}
	return elemID, buf[pos : pos+elemSize], pos + elemSize, true
}

func isWebMSegmentMasterID(id uint32) bool {
	return id == 0x114D9B74 || id == 0x1549A966 || id == 0x1654AE6B || id == 0x1043A770 ||
		id == 0x1F43B675 || id == 0x1C53BB6B || id == 0x1941A469 || id == 0x1254C367
}

func isWebMLevel2MasterID(id uint32) bool {
	return id == 0x4DBB || id == 0xAE || id == 0x45B9 || id == 0xBB || id == 0x61A7 || id == 0x7373
}

func hasValidKnownSizeEBMLChildren(buf []byte, checkNestedMasters bool) bool {
	total := uint64(len(buf))
	pos, nonPaddingCount := uint64(0), 0
	for pos < total {
		elemID, payload, nextPos, ok := readKnownEBMLChild(buf, pos, total)
		if !ok || elemID == 0x18538067 || elemID == 0x1A45DFA3 || isWebMSegmentMasterID(elemID) ||
			elemID == 0xA0 || elemID == 0xA1 || elemID == 0xA3 {
			return false
		}
		if elemID != 0xEC && elemID != 0xBF {
			if checkNestedMasters && isWebMLevel2MasterID(elemID) {
				if !hasValidKnownSizeEBMLChildren(payload, false) {
					return false
				}
				nonPaddingCount++
			} else if len(payload) > 0 {
				nonPaddingCount++
			}
		}
		pos = nextPos
	}
	return total > 0 && pos == total && nonPaddingCount > 0
}

func hasValidXiphLacedFrames(frameData []byte) bool {
	if len(frameData) < 2 || frameData[0] == 0 {
		return false
	}
	numLaces, pos := int(frameData[0]), 1
	var sum uint64
	for i := 0; i < numLaces; i++ {
		var frameSize uint64
		for {
			if pos >= len(frameData) {
				return false
			}
			b := frameData[pos]
			pos++
			frameSize += uint64(b)
			if b < 0xFF {
				break
			}
		}
		rem := uint64(len(frameData) - pos)
		if frameSize == 0 || sum >= rem || frameSize >= rem-sum {
			return false
		}
		sum += frameSize
	}
	return uint64(len(frameData)-pos) > sum
}

func stepEBMLLaceSize(prevSize, rawDelta, bias, rem, sum uint64) (uint64, bool) {
	if sum >= rem {
		return 0, false
	}
	if rawDelta >= bias {
		if rawDelta-bias >= rem-prevSize {
			return 0, false
		}
		cur := prevSize + (rawDelta - bias)
		return cur, cur < rem-sum
	}
	if bias-rawDelta >= prevSize {
		return 0, false
	}
	cur := prevSize - (bias - rawDelta)
	return cur, cur < rem-sum
}

func hasValidEBMLLacedFrames(frameData []byte) bool {
	if len(frameData) < 2 || frameData[0] == 0 {
		return false
	}
	numLaces := int(frameData[0])
	prevSize, pos, ok := readMatroskaNumericVint(frameData[1:])
	pos++
	if !ok || prevSize == 0 || pos >= len(frameData) || prevSize >= uint64(len(frameData)-pos) {
		return false
	}
	sum := prevSize
	for i := 1; i < numLaces; i++ {
		rawDelta, w, deltaOK := readMatroskaNumericVint(frameData[pos:])
		pos += w
		if !deltaOK || pos >= len(frameData) {
			return false
		}
		bias := (uint64(1) << (7*uint(w) - 1)) - 1
		var stepOK bool
		if prevSize, stepOK = stepEBMLLaceSize(prevSize, rawDelta, bias, uint64(len(frameData)-pos), sum); !stepOK {
			return false
		}
		sum += prevSize
	}
	return uint64(len(frameData)-pos) > sum
}

func isValidWebMBlockPayload(buf []byte) bool {
	trackNum, trackLen, ok := readMatroskaNumericVint(buf)
	if !ok || trackNum == 0 || len(buf) <= trackLen+3 {
		return false
	}
	frameData := buf[trackLen+3:]
	switch (buf[trackLen+2] >> 1) & 0x03 {
	case 0x00:
		return len(frameData) > 0
	case 0x01:
		return hasValidXiphLacedFrames(frameData)
	case 0x02:
		if len(frameData) < 2 || frameData[0] == 0 {
			return false
		}
		numFrames, payloadLen := int(frameData[0])+1, len(frameData)-1
		return payloadLen >= numFrames && payloadLen%numFrames == 0
	default:
		return hasValidEBMLLacedFrames(frameData)
	}
}

func isValidWebMBlockGroup(buf []byte) bool {
	total := uint64(len(buf))
	pos, sawBlock := uint64(0), false
	for pos < total {
		elemID, payload, nextPos, ok := readKnownEBMLChild(buf, pos, total)
		if !ok || elemID == 0x18538067 || elemID == 0x1A45DFA3 || isWebMSegmentMasterID(elemID) ||
			elemID == 0xA0 || elemID == 0xA3 {
			return false
		}
		if elemID == 0xA1 {
			if sawBlock || !isValidWebMBlockPayload(payload) {
				return false
			}
			sawBlock = true
		}
		pos = nextPos
	}
	return total > 0 && pos == total && sawBlock
}

func consumeWebMCluster(buf []byte, start, total uint64, stopAtSegmentMaster bool) (uint64, bool) {
	pos, sawMediaBlock := start, false
	for pos < total {
		childID, _, idOK := readEBMLVintID(buf[pos:total])
		if !idOK || childID == 0x18538067 || childID == 0x1A45DFA3 {
			return 0, false
		}
		if isWebMSegmentMasterID(childID) {
			if !stopAtSegmentMaster {
				return 0, false
			}
			return pos, sawMediaBlock
		}
		_, payload, nextPos, childOK := readKnownEBMLChild(buf, pos, total)
		if !childOK || childID == 0xA1 ||
			(childID == 0xA3 && !isValidWebMBlockPayload(payload)) ||
			(childID == 0xA0 && !isValidWebMBlockGroup(payload)) {
			return 0, false
		}
		if childID == 0xA3 || childID == 0xA0 {
			sawMediaBlock = true
		}
		pos = nextPos
	}
	return pos, sawMediaBlock
}

func isValidWebMSegmentPayload(seg []byte) bool {
	total := uint64(len(seg))
	pos, sawContent := uint64(0), false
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
			nextPos, clusterOK := consumeWebMCluster(seg, pos, total, true)
			if !clusterOK {
				return false
			}
			pos, sawContent = nextPos, true
			continue
		}
		if elemSize > total-pos {
			return false
		}
		switch elemID {
		case 0x1A45DFA3, 0x18538067, 0xA0, 0xA1, 0xA3:
			return false
		case 0x1F43B675:
			clusterBuf := seg[pos : pos+elemSize]
			if endPos, ok := consumeWebMCluster(clusterBuf, 0, uint64(len(clusterBuf)), false); !ok || endPos != uint64(len(clusterBuf)) {
				return false
			}
			sawContent = true
		default:
			if isWebMSegmentMasterID(elemID) {
				if !hasValidKnownSizeEBMLChildren(seg[pos:pos+elemSize], true) {
					return false
				}
				sawContent = true
			}
		}
		pos += elemSize
	}
	return total > 0 && pos == total && sawContent
}

func hasOnlyTrailingEBMLGlobalPadding(buf []byte) bool {
	total := uint64(len(buf))
	for pos := uint64(0); pos < total; {
		elemID, _, nextPos, ok := readKnownEBMLChild(buf, pos, total)
		if !ok || (elemID != 0xEC && elemID != 0xBF) {
			return false
		}
		pos = nextPos
	}
	return true
}
