package multimodal

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"hash/crc32"
	"image/jpeg"
	"image/png"
	"io"
	"math"
	"math/bits"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	// defaultMultimodalPipeWaitDelay bounds stdout/stderr pipe draining after a
	// one-shot CLI root process exits or is killed so detached descendants
	// inheriting pipes can never stall cmd.Wait() indefinitely.
	defaultMultimodalPipeWaitDelay = 250 * time.Millisecond
	// defaultMultimodalLineageReapBudget bounds post-exit lineage reaping for
	// detached new-session (setsid) descendants before releasing UMA leases.
	defaultMultimodalLineageReapBudget = 1500 * time.Millisecond

	// extraImageBytesPerMegapixel accounts for MLX DiT sequence attention and
	// full-resolution VAE decode working-set growth above baseline 1024x1024.
	extraImageBytesPerMegapixel uint64 = 1 << 30
	// extraImageEditReferenceBytes accounts for VAE encoding and concatenated
	// reference-image latent tokens during instruction-based image editing.
	extraImageEditReferenceBytes uint64 = 512 << 20
)

// EstimateImagePeakBytes computes an overflow-safe 24 GiB UMA peak-memory
// reservation for preset and req, scaling above the preset's baseline pixel
// area and charging edit-mode reference latent overhead.
func EstimateImagePeakBytes(preset ImagePreset, req ImageGenerateRequest) (uint64, error) {
	tier, err := ParseMFluxQuantTier(req.Quantization)
	if err != nil {
		return 0, err
	}
	if tier == "" {
		tier = MFluxQuantTierQ4
	}
	return EstimateImagePeakBytesForPlan(preset, req, MFluxExecutionPlan{
		PresetID:             preset.ID,
		QuantTier:            tier,
		QuantBits:            MFluxQuantBitsForTier(tier),
		PrequantizedFastPath: true,
	})
}

func mulDivCeilUint64(a, b, denom uint64) uint64 {
	if a == 0 || b == 0 || denom == 0 {
		return 0
	}
	hi, lo := bits.Mul64(a, b)
	if hi >= denom {
		return math.MaxUint64
	}
	q, r := bits.Div64(hi, lo, denom)
	if r > 0 && q < math.MaxUint64 {
		q++
	}
	return q
}

func saturatingAddPeakBytes(a, b uint64) uint64 {
	sum, carry := bits.Add64(a, b, 0)
	if carry != 0 {
		return math.MaxUint64
	}
	return sum
}

func canonicalizeNonNegativeFloatPtr(ptr *float64) *float64 {
	if ptr == nil {
		return nil
	}
	if *ptr == 0 {
		zero := 0.0
		return &zero
	}
	return ptr
}

func isRegularExecutableBinary(path string) bool {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() || !info.Mode().IsRegular() {
		return false
	}
	if runtime.GOOS == "windows" {
		return true
	}
	return info.Mode()&0o111 != 0
}

func validateSafeConfigDirPath(fieldName, dir string) error {
	if !utf8.ValidString(dir) {
		return fmt.Errorf("%s contains invalid UTF-8", fieldName)
	}
	for _, r := range dir {
		if unicode.IsControl(r) {
			return fmt.Errorf("%s contains forbidden control characters", fieldName)
		}
	}
	if strings.ContainsAny(dir, ";|&$`<>") {
		return fmt.Errorf("%s contains forbidden shell characters", fieldName)
	}
	if strings.HasPrefix(dir, "-") {
		return fmt.Errorf("%s must not start with '-'", fieldName)
	}
	cleaned := filepath.Clean(dir)
	if cleaned == "." || cleaned == ".." {
		return fmt.Errorf("%s is invalid", fieldName)
	}
	normalized := strings.ReplaceAll(filepath.ToSlash(dir), `\`, "/")
	for _, seg := range strings.Split(normalized, "/") {
		if seg == ".." {
			return fmt.Errorf("%s must not contain path traversal segments", fieldName)
		}
	}
	return nil
}

func writeExclusiveTempInputFile(tmpDir, relName string, data []byte) (string, error) {
	if strings.TrimSpace(relName) == "" || strings.ContainsAny(relName, `/\`) || relName == "." || relName == ".." {
		return "", errors.New("invalid temporary input filename")
	}
	fullPath := filepath.Join(tmpDir, relName)
	if err := ensureNoSymlinkPath(tmpDir, fullPath); err != nil {
		return "", err
	}
	root, err := os.OpenRoot(tmpDir)
	if err != nil {
		return "", err
	}
	defer func() { _ = root.Close() }()

	f, err := root.OpenFile(relName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return "", err
	}
	if !isSingleLinkRegularFile(f) {
		_ = f.Close()
		return "", errors.New("temporary input file failed single-link regular check")
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		return "", err
	}
	if err := f.Close(); err != nil {
		return "", err
	}
	return fullPath, nil
}

func readSingleLinkConfinementOutput(tmpDir, relName string, maxBytes int64, errSentinel error) ([]byte, error) {
	if strings.TrimSpace(relName) == "" || strings.ContainsAny(relName, `/\`) || relName == "." || relName == ".." {
		return nil, fmt.Errorf("%w: invalid generated output filename", errSentinel)
	}
	fullPath := filepath.Join(tmpDir, relName)
	if err := ensureNoSymlinkPath(tmpDir, fullPath); err != nil {
		return nil, fmt.Errorf("%w: generated output escaped temporary root: %w", errSentinel, err)
	}
	root, err := os.OpenRoot(tmpDir)
	if err != nil {
		return nil, fmt.Errorf("%w: open temporary output root: %w", errSentinel, err)
	}
	defer func() { _ = root.Close() }()

	lstatInfo, err := root.Lstat(relName)
	if err != nil {
		return nil, fmt.Errorf("%w: generated output file missing: %w", errSentinel, err)
	}
	if lstatInfo.Mode()&os.ModeSymlink != 0 || !lstatInfo.Mode().IsRegular() {
		return nil, fmt.Errorf("%w: generated output path is not a regular file", errSentinel)
	}
	if lstatInfo.Size() <= 0 {
		return nil, fmt.Errorf("%w: generated output file is empty", errSentinel)
	}
	if lstatInfo.Size() > maxBytes {
		return nil, fmt.Errorf("%w: generated output exceeds %d byte limit", errSentinel, maxBytes)
	}

	f, err := root.OpenFile(relName, multimodalOutputOpenFlags, 0)
	if err != nil {
		return nil, fmt.Errorf("%w: open generated output: %w", errSentinel, err)
	}
	defer func() { _ = f.Close() }()

	fstatInfo, err := f.Stat()
	if err != nil {
		return nil, fmt.Errorf("%w: stat generated output descriptor: %w", errSentinel, err)
	}
	if !os.SameFile(lstatInfo, fstatInfo) || !isSingleLinkRegularFile(f) {
		return nil, fmt.Errorf("%w: generated output failed single-link regular file verification", errSentinel)
	}

	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, fmt.Errorf("%w: read generated output: %w", errSentinel, err)
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("%w: generated output exceeds %d byte limit", errSentinel, maxBytes)
	}
	if len(data) == 0 {
		return nil, fmt.Errorf("%w: generated output file is empty", errSentinel)
	}
	return data, nil
}

func buildTrackedMultimodalCLIEnv(hostEnv, extraEnv []string, resolvedBin string, extraPathDirs []string) []string {
	env := appendOfflineInferenceEnv(buildIsolatedCLIEnv(hostEnv, extraEnv, resolvedBin, extraPathDirs))
	return append(
		env,
		process.EnvManaged+"=1",
		process.EnvDaemonInstance+"="+process.CurrentDaemonInstanceID(),
		process.EnvDaemonPID+"="+strconv.Itoa(os.Getpid()),
		process.EnvOperationID+"="+randomMultimodalOpID(),
	)
}

func waitErrSucceededAfterPipeDelay(waitErr error, cmd *exec.Cmd, runCtxErr error) bool {
	return errors.Is(waitErr, exec.ErrWaitDelay) &&
		runCtxErr == nil &&
		cmd != nil &&
		cmd.ProcessState != nil &&
		cmd.ProcessState.Success()
}

func sanitizeSidecarHTTPErrorBody(raw []byte) string {
	if len(raw) == 0 {
		return ""
	}
	validUTF8 := strings.ToValidUTF8(string(raw), " ")
	return sanitizeCLIDiagnostic(validUTF8)
}

type loopbackOnlyRoundTripper struct {
	base http.RoundTripper
}

func (rt loopbackOnlyRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	if req == nil || req.URL == nil || validatedLoopbackHTTPURL(req.URL.Scheme+"://"+req.URL.Host) == "" {
		return nil, errors.New("refusing non-loopback sidecar HTTP request")
	}
	return rt.base.RoundTrip(req)
}

func resolveVerifiedLoopbackDialAddr(ctx context.Context, address string) (string, error) {
	host, portStr, err := net.SplitHostPort(address)
	if err != nil {
		return "", fmt.Errorf("invalid loopback dial target %q: %w", address, err)
	}
	portNum, err := strconv.Atoi(portStr)
	if err != nil || portNum < 1 || portNum > 65535 {
		return "", fmt.Errorf("invalid loopback dial port %q", portStr)
	}
	if !isLoopbackHost(host) {
		return "", fmt.Errorf("refusing non-loopback dial target %q", host)
	}
	trimmed := strings.TrimPrefix(strings.TrimSuffix(strings.TrimSpace(host), "]"), "[")
	if addr, parseErr := netip.ParseAddr(trimmed); parseErr == nil {
		if addr.Zone() != "" || addr.Is4In6() || !addr.IsLoopback() {
			return "", fmt.Errorf("refusing non-loopback IP %q", host)
		}
		return net.JoinHostPort(addr.String(), strconv.Itoa(portNum)), nil
	}
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return "", err
	}
	for _, resolved := range ips {
		unmapped := resolved
		if resolved.Is4In6() {
			continue
		}
		if unmapped.IsValid() && unmapped.Zone() == "" && unmapped.IsLoopback() {
			return net.JoinHostPort(unmapped.String(), strconv.Itoa(portNum)), nil
		}
	}
	return "", fmt.Errorf("loopback host %q resolved to non-loopback address", host)
}

func wrapDialLoopbackOnly(orig func(ctx context.Context, network, addr string) (net.Conn, error)) func(ctx context.Context, network, addr string) (net.Conn, error) {
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		verifiedAddr, err := resolveVerifiedLoopbackDialAddr(ctx, address)
		if err != nil {
			return nil, err
		}
		if orig != nil {
			return orig(ctx, network, verifiedAddr)
		}
		dialer := &net.Dialer{Timeout: 5 * time.Second}
		return dialer.DialContext(ctx, network, verifiedAddr)
	}
}

func validateStrictLoopbackHTTPURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || !utf8.ValidString(trimmed) {
		return ""
	}
	for _, r := range trimmed {
		if unicode.IsControl(r) {
			return ""
		}
	}
	if strings.Contains(trimmed, `\`) {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme != "http" || parsed.Opaque != "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return ""
	}
	host := parsed.Hostname()
	portStr := parsed.Port()
	if host == "" || portStr == "" {
		return ""
	}
	if strings.Contains(parsed.Host, "%") {
		return ""
	}
	portNum, err := strconv.Atoi(portStr)
	if err != nil || portNum < 1 || portNum > 65535 {
		return ""
	}
	if !isLoopbackHost(host) {
		return ""
	}
	for _, seg := range strings.Split(parsed.Path, "/") {
		if seg == "." || seg == ".." {
			return ""
		}
	}
	for _, seg := range strings.Split(parsed.EscapedPath(), "/") {
		decoded, decErr := url.PathUnescape(seg)
		if decErr != nil || decoded == "." || decoded == ".." || strings.Contains(decoded, `\`) {
			return ""
		}
	}
	return strings.TrimRight(parsed.Scheme+"://"+parsed.Host+parsed.Path, "/")
}

func isStrictLoopbackHost(host string) bool {
	trimmed := strings.TrimSpace(host)
	if strings.EqualFold(trimmed, "localhost") {
		return true
	}
	trimmed = strings.TrimPrefix(strings.TrimSuffix(trimmed, "]"), "[")
	addr, err := netip.ParseAddr(trimmed)
	if err != nil || !addr.IsValid() || addr.Zone() != "" || addr.Is4In6() {
		return false
	}
	return addr.IsLoopback()
}

// verifyImagePayloadIntegrity verifies container magic, positive dimensions,
// and complete un-truncated framing for PNG, JPEG, and WebP payloads.
func verifyImagePayloadIntegrity(data []byte) (string, bool) {
	if len(data) >= 8 && bytes.Equal(data[:8], []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A}) {
		if !isCompleteValidPNG(data) {
			return "", false
		}
		return "image/png", true
	}
	if len(data) >= 4 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF {
		if !isCompleteValidJPEG(data) {
			return "", false
		}
		return "image/jpeg", true
	}
	if len(data) >= 20 && string(data[0:4]) == "RIFF" && string(data[8:12]) == "WEBP" {
		if !isCompleteValidWebP(data) {
			return "", false
		}
		return "image/webp", true
	}
	return "", false
}

func isCompleteValidPNG(data []byte) bool {
	cfg, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 {
		return false
	}
	total := uint64(len(data))
	pos := uint64(8)
	chunkIndex := 0
	sawIDAT := false
	for pos < total {
		if total-pos < 12 {
			return false
		}
		chunkLen := uint64(binary.BigEndian.Uint32(data[pos : pos+4]))
		if chunkLen > total-pos-12 {
			return false
		}
		chunkType := string(data[pos+4 : pos+8])
		payloadEnd := pos + 8 + chunkLen
		wantCRC := binary.BigEndian.Uint32(data[payloadEnd : payloadEnd+4])
		gotCRC := crc32.ChecksumIEEE(data[pos+4 : payloadEnd])
		if gotCRC != wantCRC {
			return false
		}
		if chunkIndex == 0 && (chunkType != "IHDR" || chunkLen != 13) {
			return false
		}
		if chunkType == "IDAT" && chunkLen > 0 {
			sawIDAT = true
		}
		pos = payloadEnd + 4
		chunkIndex++
		if chunkType == "IEND" {
			return chunkLen == 0 && sawIDAT && pos == total
		}
	}
	return false
}

func isCompleteValidJPEG(data []byte) bool {
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 {
		return false
	}
	// Walk markers to confirm SOS scan data and terminating EOI (0xFF 0xD9).
	pos := 2
	n := len(data)
	for pos < n {
		if data[pos] != 0xFF {
			return false
		}
		for pos < n && data[pos] == 0xFF {
			pos++
		}
		if pos >= n {
			return false
		}
		marker := data[pos]
		pos++
		if marker == 0xD9 {
			return pos == n
		}
		if marker == 0x00 || (marker >= 0xD0 && marker <= 0xD8) || marker == 0x01 {
			continue
		}
		if pos+2 > n {
			return false
		}
		segLen := int(binary.BigEndian.Uint16(data[pos : pos+2]))
		if segLen < 2 || pos+segLen > n {
			return false
		}
		pos += segLen
		if marker == 0xDA {
			// Scan entropy-coded payload until final EOI marker.
			for i := n - 2; i >= pos; i-- {
				if data[i] == 0xFF && data[i+1] == 0xD9 {
					for _, trailing := range data[i+2:] {
						if trailing != 0x00 && trailing != 0xFF {
							return false
						}
					}
					return true
				}
			}
			return false
		}
	}
	return false
}

func isValidVP8LossyPayload(payload []byte) bool {
	if len(payload) < 10 || payload[0]&0x01 != 0 {
		return false
	}
	if payload[3] != 0x9d || payload[4] != 0x01 || payload[5] != 0x2a {
		return false
	}
	w := binary.LittleEndian.Uint16(payload[6:8]) & 0x3fff
	h := binary.LittleEndian.Uint16(payload[8:10]) & 0x3fff
	return w > 0 && h > 0
}

func isValidVP8LosslessPayload(payload []byte) bool {
	if len(payload) < 5 || payload[0] != 0x2f {
		return false
	}
	bits32 := binary.LittleEndian.Uint32(payload[1:5])
	w := (bits32 & 0x3fff) + 1
	h := ((bits32 >> 14) & 0x3fff) + 1
	return w > 0 && h > 0
}

func readRIFFChunkChecked(buf []byte) (fourCC string, payload []byte, next uint64, ok bool) {
	total := uint64(len(buf))
	if total < 8 || !isPrintableFourCC(buf[0:4]) {
		return "", nil, 0, false
	}
	chunkLen := uint64(binary.LittleEndian.Uint32(buf[4:8]))
	padded := chunkLen + (chunkLen & 1)
	if padded > total-8 {
		return "", nil, 0, false
	}
	if chunkLen&1 == 1 && buf[8+chunkLen] != 0x00 {
		return "", nil, 0, false
	}
	return string(buf[0:4]), buf[8 : 8+chunkLen], 8 + padded, true
}

func isValidWebPAnimFramePayload(payload []byte) bool {
	if len(payload) <= 16 {
		return false
	}
	rest := payload[16:]
	sawFrameBitstream := false
	for len(rest) > 0 {
		subType, subPayload, next, ok := readRIFFChunkChecked(rest)
		if !ok {
			return false
		}
		switch subType {
		case "VP8 ":
			if !isValidVP8LossyPayload(subPayload) || sawFrameBitstream {
				return false
			}
			sawFrameBitstream = true
		case "VP8L":
			if !isValidVP8LosslessPayload(subPayload) || sawFrameBitstream {
				return false
			}
			sawFrameBitstream = true
		case "ANMF", "VP8X":
			return false
		}
		rest = rest[next:]
	}
	return sawFrameBitstream
}

func hasOnlyValidTrailingWebPChunks(rest []byte) bool {
	for len(rest) > 0 {
		subType, _, next, ok := readRIFFChunkChecked(rest)
		if !ok {
			return false
		}
		if subType == "VP8 " || subType == "VP8L" || subType == "VP8X" || subType == "ANMF" {
			return false
		}
		rest = rest[next:]
	}
	return true
}

func isCompleteValidWebP(data []byte) bool {
	total := uint64(len(data))
	if total < 20 || string(data[0:4]) != "RIFF" || string(data[8:12]) != "WEBP" {
		return false
	}
	riffSize := uint64(binary.LittleEndian.Uint32(data[4:8]))
	if riffSize < 12 || riffSize&1 != 0 || 8+riffSize != total {
		return false
	}

	chunks := data[12:total]
	firstType, firstPayload, firstNext, ok := readRIFFChunkChecked(chunks)
	if !ok {
		return false
	}
	rest := chunks[firstNext:]

	switch firstType {
	case "VP8 ":
		if !isValidVP8LossyPayload(firstPayload) {
			return false
		}
		return hasOnlyValidTrailingWebPChunks(rest)
	case "VP8L":
		if !isValidVP8LosslessPayload(firstPayload) {
			return false
		}
		return hasOnlyValidTrailingWebPChunks(rest)
	case "VP8X":
		if len(firstPayload) != 10 || len(rest) == 0 {
			return false
		}
		wMinus1 := uint32(firstPayload[4]) | uint32(firstPayload[5])<<8 | uint32(firstPayload[6])<<16
		hMinus1 := uint32(firstPayload[7]) | uint32(firstPayload[8])<<8 | uint32(firstPayload[9])<<16
		if uint64(wMinus1+1)*uint64(hMinus1+1) > (1 << 32) {
			return false
		}
		sawBitstream := false
		for len(rest) > 0 {
			subType, subPayload, next, subOK := readRIFFChunkChecked(rest)
			if !subOK {
				return false
			}
			switch subType {
			case "VP8 ":
				if !isValidVP8LossyPayload(subPayload) {
					return false
				}
				sawBitstream = true
			case "VP8L":
				if !isValidVP8LosslessPayload(subPayload) {
					return false
				}
				sawBitstream = true
			case "ANMF":
				if !isValidWebPAnimFramePayload(subPayload) {
					return false
				}
				sawBitstream = true
			case "VP8X":
				return false
			}
			rest = rest[next:]
		}
		return sawBitstream
	default:
		return false
	}
}

const (
	maxHFShardIndexBytes         = 1 << 20
	maxSafetensorsPerComponent   = 4
	maxSafetensorsInspectEntries = 16
)

func readSafetensorsQuantFromRoot(root *os.Root, rel string) (tier string, unsupported bool) {
	f, err := root.Open(filepath.FromSlash(rel))
	if err != nil {
		return "", false
	}
	defer func() { _ = f.Close() }()

	var lenBuf [8]byte
	if _, err := io.ReadFull(f, lenBuf[:]); err != nil {
		return "", false
	}
	hdrLen := binary.LittleEndian.Uint64(lenBuf[:])
	if hdrLen == 0 || hdrLen > maxSafetensorsHeaderBytes {
		return "", false
	}
	hdrBytes := make([]byte, hdrLen)
	if _, err := io.ReadFull(f, hdrBytes); err != nil {
		return "", false
	}
	var parsed struct {
		Metadata map[string]any `json:"__metadata__"`
	}
	if json.Unmarshal(hdrBytes, &parsed) != nil || parsed.Metadata == nil {
		return "", false
	}
	rawVal, hasQuant := parsed.Metadata["quantization_level"]
	if hasQuant && rawVal != nil {
		var strVal string
		switch v := rawVal.(type) {
		case string:
			strVal = strings.TrimSpace(v)
		case float64:
			strVal = strconv.FormatInt(int64(v), 10)
		default:
			strVal = strings.TrimSpace(fmt.Sprint(v))
		}
		if strVal != "" {
			return classifySafetensorsQuantLevel(strVal)
		}
	}
	// An mflux-saved checkpoint with mflux_version metadata and null/empty
	// quantization_level explicitly denotes unquantized bf16 weights.
	if rawVer, hasVer := parsed.Metadata["mflux_version"]; hasVer && rawVer != nil {
		if strings.TrimSpace(fmt.Sprint(rawVer)) != "" {
			return MFluxQuantTierBF16, false
		}
	}
	return "", false
}

func readIndexedShardsFromRoot(root *os.Root, dirRel, indexName string) ([]string, bool) {
	rel := indexName
	if dirRel != "" {
		rel = dirRel + "/" + indexName
	}
	f, err := root.Open(filepath.FromSlash(rel))
	if err != nil {
		return nil, false
	}
	raw, rerr := io.ReadAll(io.LimitReader(f, maxHFShardIndexBytes+1))
	_ = f.Close()
	if rerr != nil || len(raw) == 0 || len(raw) > maxHFShardIndexBytes {
		return nil, false
	}
	var idxDoc struct {
		WeightMap map[string]any `json:"weight_map"`
	}
	if json.Unmarshal(raw, &idxDoc) != nil || len(idxDoc.WeightMap) == 0 {
		return nil, false
	}
	shards := make([]string, 0, len(idxDoc.WeightMap))
	seen := make(map[string]struct{}, 8)
	for _, rawName := range idxDoc.WeightMap {
		name, ok := rawName.(string)
		if !ok || name == "" || strings.ContainsAny(name, "/\\\x00") || name == "." || name == ".." {
			return nil, false
		}
		if _, dup := seen[name]; dup {
			continue
		}
		seen[name] = struct{}{}
		shards = append(shards, name)
	}
	slices.Sort(shards)
	return shards, true
}

func collectSafetensorsCandidates(root *os.Root, prefix string) []string {
	seen := make(map[string]struct{}, maxSafetensorsInspectEntries)
	out := make([]string, 0, maxSafetensorsInspectEntries)
	addRel := func(rel string) bool {
		if len(out) >= maxSafetensorsInspectEntries {
			return false
		}
		clean := strings.TrimPrefix(strings.TrimSpace(rel), "./")
		if prefix != "" {
			clean = prefix + "/" + clean
		}
		if !isSafeRelModelPath(clean) {
			return false
		}
		if _, dup := seen[clean]; dup {
			return false
		}
		seen[clean] = struct{}{}
		out = append(out, clean)
		return true
	}

	scanComponent := func(sub string) {
		added := 0
		dirRel := sub
		if prefix != "" {
			if dirRel == "" {
				dirRel = prefix
			} else {
				dirRel = prefix + "/" + dirRel
			}
		}
		openTarget := "."
		if dirRel != "" {
			openTarget = filepath.FromSlash(dirRel)
		}
		d, err := root.Open(openTarget)
		if err != nil {
			return
		}
		entries, err := d.ReadDir(128)
		_ = d.Close()
		if err != nil {
			return
		}
		var indexFiles []string
		var stFiles []string
		for _, entry := range entries {
			if entry.IsDir() {
				continue
			}
			name := entry.Name()
			lower := strings.ToLower(name)
			if strings.HasSuffix(lower, ".safetensors.index.json") {
				indexFiles = append(indexFiles, name)
			} else if strings.HasSuffix(lower, ".safetensors") {
				stFiles = append(stFiles, name)
			}
		}
		slices.Sort(indexFiles)
		slices.Sort(stFiles)
		joinSub := func(name string) string {
			if sub == "" {
				return name
			}
			return sub + "/" + name
		}
		for _, idxName := range indexFiles {
			if shards, ok := readIndexedShardsFromRoot(root, dirRel, idxName); ok {
				for _, shard := range shards {
					if added >= maxSafetensorsPerComponent {
						return
					}
					if strings.HasSuffix(strings.ToLower(shard), ".safetensors") && addRel(joinSub(shard)) {
						added++
					}
				}
			}
		}
		for _, name := range stFiles {
			if added >= maxSafetensorsPerComponent {
				return
			}
			if addRel(joinSub(name)) {
				added++
			}
		}
	}

	for _, sub := range []string{"vae", "transformer", "text_encoder", ""} {
		scanComponent(sub)
	}
	return out
}

func inspectSafetensorsQuantInRoot(root *os.Root, prefix string) (tier string, unsupported bool) {
	candidates := collectSafetensorsCandidates(root, prefix)
	detected := ""
	for _, rel := range candidates {
		t, bad := readSafetensorsQuantFromRoot(root, rel)
		if bad {
			return "", true
		}
		if t == "" {
			continue
		}
		if detected != "" && detected != t {
			return "", true
		}
		detected = t
	}
	return detected, false
}
