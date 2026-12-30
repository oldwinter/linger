package multimodal

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

const minCustomPeakOverheadBytes = 256 << 20

var allowedManagerHFHosts = map[string]struct{}{
	"huggingface.co":     {},
	"www.huggingface.co": {},
	"hf-mirror.com":      {},
	"www.hf-mirror.com":  {},
	"modelscope.cn":      {},
	"www.modelscope.cn":  {},
}

type rawCustomProbePayload struct {
	RepoID             string          `json:"repo_id"`
	Source             string          `json:"source"`
	SourceHost         string          `json:"source_host,omitempty"`
	SuggestedID        string          `json:"suggested_id"`
	SuggestedName      string          `json:"suggested_name"`
	DetectedFormat     string          `json:"detected_format"`
	SuggestedCategory  string          `json:"suggested_category"`
	SuggestedEngine    string          `json:"suggested_engine"`
	EstimatedDiskBytes json.RawMessage `json:"estimated_disk_bytes"`
	EstimatedPeakBytes json.RawMessage `json:"estimated_peak_bytes"`
	FileCount          json.RawMessage `json:"file_count"`
	WeightFileCount    json.RawMessage `json:"weight_file_count"`
	HasWeights         bool            `json:"has_weights"`
	SampleFiles        []string        `json:"sample_files,omitempty"`
}

func decodeCustomProbePayload(raw rawCustomProbePayload) (CustomModelProbeResult, error) {
	estDisk, err := parseNonNegativeSaturatingInt64(raw.EstimatedDiskBytes)
	if err != nil {
		return CustomModelProbeResult{}, err
	}
	estPeak, err := parseNonNegativeSaturatingInt64(raw.EstimatedPeakBytes)
	if err != nil {
		return CustomModelProbeResult{}, err
	}
	fileCount64, err := parseNonNegativeSaturatingInt64(raw.FileCount)
	if err != nil {
		return CustomModelProbeResult{}, err
	}
	weightCount64, err := parseNonNegativeSaturatingInt64(raw.WeightFileCount)
	if err != nil {
		return CustomModelProbeResult{}, err
	}
	if estDisk > 0 && estPeak < estDisk {
		estPeak = deriveSafePeakBytesFromDisk(estDisk)
	}
	maxInt := int64(math.MaxInt)
	return CustomModelProbeResult{
		RepoID:             raw.RepoID,
		Source:             raw.Source,
		SourceHost:         raw.SourceHost,
		SuggestedID:        raw.SuggestedID,
		SuggestedName:      raw.SuggestedName,
		DetectedFormat:     raw.DetectedFormat,
		SuggestedCategory:  raw.SuggestedCategory,
		SuggestedEngine:    raw.SuggestedEngine,
		EstimatedDiskBytes: estDisk,
		EstimatedPeakBytes: estPeak,
		FileCount:          int(min(fileCount64, maxInt)),
		WeightFileCount:    int(min(weightCount64, maxInt)),
		HasWeights:         raw.HasWeights,
		SampleFiles:        raw.SampleFiles,
	}, nil
}

func validateManagerHFEndpoint(raw string) (cleaned string, host string, err error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", "", nil
	}
	if strings.HasPrefix(trimmed, "-") {
		return "", "", &ManagerActionError{
			Code:    "INVALID_ENDPOINT",
			Message: "Download endpoint URL is malformed.",
		}
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] <= 0x20 || trimmed[i] == 0x7f {
			return "", "", &ManagerActionError{
				Code:    "INVALID_ENDPOINT",
				Message: "Download endpoint URL contains invalid control characters.",
			}
		}
	}
	parsed, parseErr := url.Parse(trimmed)
	if parseErr != nil || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", "", &ManagerActionError{
			Code:    "INVALID_ENDPOINT",
			Message: "Download endpoint URL must be a clean origin without credentials, query, or fragment.",
		}
	}
	scheme := strings.ToLower(parsed.Scheme)
	host = strings.ToLower(strings.Trim(parsed.Hostname(), "[]"))
	if host == "" {
		return "", "", &ManagerActionError{
			Code:    "INVALID_ENDPOINT",
			Message: "Download endpoint URL has an empty host.",
		}
	}
	if portStr := parsed.Port(); portStr != "" {
		port, pErr := strconv.Atoi(portStr)
		if pErr != nil || port < 1 || port > 65535 {
			return "", "", &ManagerActionError{
				Code:    "INVALID_ENDPOINT",
				Message: "Download endpoint URL has an invalid port.",
			}
		}
	}
	isLoopback := host == "127.0.0.1" || host == "localhost" || host == "::1"
	if isLoopback {
		if scheme != "http" && scheme != "https" {
			return "", "", &ManagerActionError{
				Code:    "INVALID_ENDPOINT",
				Message: fmt.Sprintf("Loopback download endpoint must use http or https (got %q).", scheme),
			}
		}
		return strings.TrimRight(trimmed, "/"), host, nil
	}
	if scheme != "https" {
		return "", "", &ManagerActionError{
			Code:    "INVALID_ENDPOINT",
			Message: "Non-loopback download endpoint must use HTTPS.",
		}
	}
	if _, ok := allowedManagerHFHosts[host]; !ok {
		return "", "", &ManagerActionError{
			Code:    "INVALID_ENDPOINT",
			Message: fmt.Sprintf("Disallowed download endpoint host: %q.", host),
		}
	}
	return strings.TrimRight(trimmed, "/"), host, nil
}

func validateCustomDisplayName(raw string) (string, error) {
	if !utf8.ValidString(raw) {
		return "", &ManagerActionError{
			Code:    "INVALID_REQUEST",
			Message: "Custom model name must be valid UTF-8.",
		}
	}
	for _, r := range raw {
		if r < 0x20 || r == 0x7f {
			return "", &ManagerActionError{
				Code:    "INVALID_REQUEST",
				Message: "Custom model name must not contain control characters.",
			}
		}
	}
	cleaned := strings.TrimSpace(raw)
	if len(cleaned) > 128 {
		return "", &ManagerActionError{
			Code:    "INVALID_REQUEST",
			Message: "Custom model name must be at most 128 characters.",
		}
	}
	return cleaned, nil
}

func validateCustomLocalImportPath(raw string) (string, error) {
	if !utf8.ValidString(raw) {
		return "", &ManagerActionError{
			Code:    "INVALID_LOCAL_PATH",
			Message: "Local directory path must be valid UTF-8.",
		}
	}
	for _, r := range raw {
		if r == 0 || r == '\r' || r == '\n' {
			return "", &ManagerActionError{
				Code:    "INVALID_LOCAL_PATH",
				Message: "Local directory path contains invalid control characters.",
			}
		}
	}
	cleaned := strings.TrimSpace(raw)
	if cleaned == "" || strings.HasPrefix(cleaned, "-") {
		return "", &ManagerActionError{
			Code:    "INVALID_LOCAL_PATH",
			Message: "Local import path must be a valid directory path.",
		}
	}
	return cleaned, nil
}

func deriveCustomModelID(seed string) string {
	trimmedSeed := strings.TrimSpace(seed)
	lower := strings.ToLower(trimmedSeed)
	var b strings.Builder
	b.Grow(len(lower))
	lastDash := false
	lastDot := false
	for i := 0; i < len(lower); i++ {
		ch := lower[i]
		isAllowed := (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '.' || ch == '_' || ch == '-'
		if !isAllowed {
			if !lastDash {
				b.WriteByte('-')
				lastDash = true
				lastDot = false
			}
			continue
		}
		if ch == '.' {
			if lastDot {
				continue
			}
			lastDot = true
			lastDash = false
			b.WriteByte('.')
			continue
		}
		if ch == '-' {
			if lastDash {
				continue
			}
			lastDash = true
			lastDot = false
			b.WriteByte('-')
			continue
		}
		lastDash = false
		lastDot = false
		b.WriteByte(ch)
	}
	slug := strings.Trim(b.String(), ".-_")
	if slug == "" || !((slug[0] >= 'a' && slug[0] <= 'z') || (slug[0] >= '0' && slug[0] <= '9')) {
		slug = "model"
	}
	sum := sha256.Sum256([]byte(trimmedSeed))
	suffix := hex.EncodeToString(sum[:])[:6]
	maxSlugLen := 62 - len(suffix) - 1
	if len(slug) > maxSlugLen {
		slug = slug[:maxSlugLen]
	}
	trimmedSlug := strings.TrimRight(slug, ".-_")
	if trimmedSlug == "" {
		trimmedSlug = "model"
	}
	candidate := "custom-" + trimmedSlug + "-" + suffix
	if !customModelIDPattern.MatchString(candidate) {
		return "custom-model-" + suffix
	}
	return candidate
}

func parseNonNegativeSaturatingInt64(raw json.RawMessage) (int64, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return 0, nil
	}
	if trimmed[0] == '-' {
		return 0, errors.New("negative byte count")
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] < '0' || trimmed[i] > '9' {
			return 0, errors.New("non-integer byte count")
		}
	}
	v, err := strconv.ParseUint(string(trimmed), 10, 64)
	if err != nil {
		if errors.Is(err, strconv.ErrRange) {
			return math.MaxInt64, nil
		}
		return 0, err
	}
	if v > math.MaxInt64 {
		return math.MaxInt64, nil
	}
	return int64(v), nil
}

func deriveSafePeakBytesFromDisk(diskBytes int64) int64 {
	if diskBytes <= 0 {
		return 0
	}
	overhead := max(int64(minCustomPeakOverheadBytes), diskBytes/5)
	if diskBytes > math.MaxInt64-overhead {
		return math.MaxInt64
	}
	return diskBytes + overhead
}

func defaultCustomProbeSafeMemoryBudget() uint64 {
	totalBytes, metalBytes := localmodels.DetectHostUnifiedMemory()
	if totalBytes == 0 {
		return 0
	}
	return ComputeSafeMultimodalBudget(totalBytes, metalBytes)
}

func (m *Manager) customProbeSafeMemoryBudget() uint64 {
	if m != nil {
		m.mu.Lock()
		fn := m.safeMemoryBudgetFn
		m.mu.Unlock()
		if fn != nil {
			return fn()
		}
	}
	return defaultCustomProbeSafeMemoryBudget()
}

func (m *Manager) gradeCustomProbeMemoryFit(estimatedPeakBytes, estimatedDiskBytes int64) string {
	return gradeCustomProbeMemoryFitForBudget(
		estimatedPeakBytes,
		estimatedDiskBytes,
		m.customProbeSafeMemoryBudget(),
	)
}

func gradeCustomProbeMemoryFitForBudget(estimatedPeakBytes, estimatedDiskBytes int64, safeBudget uint64) string {
	if safeBudget == 0 {
		return localmodels.HubFitUnknown
	}
	effective := estimatedPeakBytes
	if estimatedDiskBytes > 0 && effective < estimatedDiskBytes {
		effective = deriveSafePeakBytesFromDisk(estimatedDiskBytes)
	}
	if effective <= 0 {
		return localmodels.HubFitUnknown
	}
	peak := uint64(effective)
	comfortable := mulPercentFloor(safeBudget, 80)
	if peak <= comfortable {
		return localmodels.HubFitFitsComfortably
	}
	if peak <= safeBudget {
		return localmodels.HubFitTightFit
	}
	return localmodels.HubFitExceedsBudget
}

func readBoundedJSONLLine(r *bufio.Reader, maxLineBytes int) ([]byte, bool, error) {
	if maxLineBytes <= 0 {
		maxLineBytes = 1 << 20
	}
	var buf bytes.Buffer
	oversized := false
	for {
		chunk, err := r.ReadSlice('\n')
		if errors.Is(err, bufio.ErrBufferFull) {
			if !oversized {
				if buf.Len()+len(chunk) > maxLineBytes {
					oversized = true
					buf.Reset()
				} else {
					buf.Write(chunk)
				}
			}
			continue
		}
		if len(chunk) > 0 && !oversized {
			if buf.Len()+len(chunk) > maxLineBytes {
				oversized = true
				buf.Reset()
			} else {
				buf.Write(chunk)
			}
		}
		if oversized {
			return nil, true, err
		}
		return bytes.TrimSpace(buf.Bytes()), false, err
	}
}

func (m *Manager) cleanupStagingForCustomJob(modelID, jobID string) {
	if m == nil || !isSafeMultimodalJobID(jobID) {
		return
	}
	parentDir := filepath.Join(m.baseDir, "multimodal", "custom")
	if ensureNoSymlinkPath(m.baseDir, parentDir) != nil {
		return
	}
	if customModelIDPattern.MatchString(modelID) {
		candidate := filepath.Join(parentDir, "."+modelID+".tmp-"+jobID)
		if ensureNoSymlinkPath(m.baseDir, candidate) == nil {
			_ = os.RemoveAll(candidate)
		}
	}
	suffix := ".tmp-" + jobID
	entries, err := os.ReadDir(parentDir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		entryName := entry.Name()
		if !strings.HasPrefix(entryName, ".custom-") || !strings.HasSuffix(entryName, suffix) {
			continue
		}
		candidateID := strings.TrimSuffix(strings.TrimPrefix(entryName, "."), suffix)
		if !customModelIDPattern.MatchString(candidateID) {
			continue
		}
		candidate := filepath.Join(parentDir, entryName)
		if ensureNoSymlinkPath(m.baseDir, candidate) == nil {
			_ = os.RemoveAll(candidate)
		}
	}
}
