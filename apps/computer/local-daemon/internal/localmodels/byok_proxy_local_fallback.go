package localmodels

import (
	"context"
	"encoding/json"
	"net/netip"
	"net/url"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	maxByokLocalFallbackDescriptorBytes = 64 << 10
	maxByokLocalFallbackKeyFileBytes    = 4 << 10
)

// NewLibraryLocalFallbackResolver constructs a privacy.LocalFallbackResolver
// backed by a live localmodels Library and/or LocalModelsSnapshot reader. It
// selects an already-loaded ("hot") loopback chat model (preferring EngineOMLX),
// acquires a checked active-use lease when Library is provided so MemoryArbiter
// and unload fences remain strictly enforced, and resolves the served model ID
// and loopback bearer token without ever triggering cloud egress or cold loads.
func NewLibraryLocalFallbackResolver(
	library *Library,
	snapshotFn func() *wire.LocalModelsSnapshot,
	stateDir string,
) privacy.LocalFallbackResolver {
	return func(ctx context.Context, proto privacy.WireProtocol) (privacy.LocalFallbackTarget, bool, error) {
		if ctx != nil && ctx.Err() != nil {
			return privacy.LocalFallbackTarget{}, false, ctx.Err()
		}
		if proto != privacy.ProtocolOpenAIChat {
			return privacy.LocalFallbackTarget{}, false, nil
		}
		var snap *wire.LocalModelsSnapshot
		if snapshotFn != nil {
			snap = snapshotFn()
		} else if library != nil {
			snap = library.Snapshot()
		}
		row, baseURL, defaultServed, found := selectLoadedLoopbackChatModel(snap)
		if !found {
			return privacy.LocalFallbackTarget{}, false, nil
		}

		var release func()
		if library != nil {
			if normPi := NormalizeLocalPiModel(row.PiModel); normPi != "" {
				_, rel, ok := library.AcquireUseChecked(normPi)
				if !ok {
					return privacy.LocalFallbackTarget{}, false, nil
				}
				release = rel
			}
		}

		servedModel, apiKey := resolveByokLocalFallbackAuth(library, *row, baseURL, defaultServed, stateDir)
		return privacy.LocalFallbackTarget{
			BaseURL:   baseURL,
			ModelID:   servedModel,
			APIKey:    apiKey,
			Engine:    strings.TrimSpace(row.Engine),
			Protocols: []privacy.WireProtocol{privacy.ProtocolOpenAIChat},
			Release:   release,
		}, true, nil
	}
}

var (
	nonChatFallbackModelPattern = regexp.MustCompile(
		`(?i)(?:embed|rerank|bge-|paddleocr|pp-?ocr|got-?ocr|whisper|sensevoice|funasr|paraformer|cosyvoice|kokoro|sherpa|parakeet|chattts|melotts|transcrib|markitdown|(?:^|[^a-z0-9])(?:ocr|asr|stt|tts)(?:v?\d|[0-9._:/-]|$))`,
	)
	nonChatFallbackEnginePattern = regexp.MustCompile(
		`(?i)(?:onnx|sherpa|kokoro|sensevoice|whisper|paddleocr|mlx-audio|mlx-video)`,
	)
)

func isNonChatFallbackCapability(raw string) bool {
	c := strings.ToLower(strings.TrimSpace(raw))
	if c == "" {
		return false
	}
	switch c {
	case "embedding", "embeddings", "embed", "multimodal_embedding",
		"rerank", "reranker", "cross_encoder", "cross-encoder",
		"ocr", "document_ocr", "markitdown",
		"asr", "stt", "tts", "tts_cli",
		"speech", "speech_cli", "audio", "audio_transcription", "audio_speech", "audio_tts", "audio_stt", "audio_sts", "speech_to_speech",
		"transcribe", "transcription",
		"image", "image_generation", "video", "video_generation",
		"moderation", "classification", "classifier":
		return true
	}
	for _, token := range []string{
		"embed", "rerank", "ocr", "asr", "stt", "tts", "speech", "transcrib", "image", "video", "audio",
	} {
		if strings.Contains(c, token) {
			return true
		}
	}
	return false
}

func isEligibleLoopbackChatModel(row *wire.LocalModel) bool {
	if row == nil || row.State != "loaded" || row.Endpoint == nil {
		return false
	}
	if nonChatFallbackEnginePattern.MatchString(strings.TrimSpace(row.Engine)) ||
		nonChatFallbackEnginePattern.MatchString(strings.TrimSpace(row.EngineLabel)) {
		return false
	}
	if len(row.Capabilities) > 0 {
		hasExplicitChat := false
		for _, rawCap := range row.Capabilities {
			trimmed := strings.ToLower(strings.TrimSpace(rawCap))
			if trimmed == "" {
				continue
			}
			if isNonChatFallbackCapability(trimmed) {
				return false
			}
			if trimmed == "chat" {
				hasExplicitChat = true
			}
		}
		if !hasExplicitChat {
			return false
		}
	}
	for _, ident := range []string{row.ID, row.Name, row.DisplayName, row.PiModel} {
		if trimmed := strings.TrimSpace(ident); trimmed != "" && nonChatFallbackModelPattern.MatchString(trimmed) {
			return false
		}
	}
	return true
}

func selectLoadedLoopbackChatModel(snap *wire.LocalModelsSnapshot) (selected *wire.LocalModel, baseURL, servedModel string, ok bool) {
	if snap == nil || !snap.Available || len(snap.Models) == 0 {
		return nil, "", "", false
	}
	var fallbackRow *wire.LocalModel
	var fallbackURL, fallbackServed string
	for i := range snap.Models {
		row := &snap.Models[i]
		if !isEligibleLoopbackChatModel(row) {
			continue
		}
		rawURL := strings.TrimSpace(row.Endpoint.BaseURL)
		if !isStrictByokLoopbackEndpointURL(rawURL) {
			continue
		}
		served := servedByokFallbackModelName(row)
		if strings.EqualFold(strings.TrimSpace(row.Engine), EngineOMLX) {
			return row, rawURL, served, true
		}
		if fallbackURL == "" {
			fallbackRow = row
			fallbackURL = rawURL
			fallbackServed = served
		}
	}
	if fallbackURL != "" {
		return fallbackRow, fallbackURL, fallbackServed, true
	}
	return nil, "", "", false
}

func servedByokFallbackModelName(row *wire.LocalModel) string {
	if row == nil {
		return ""
	}
	if normalized := NormalizeLocalPiModel(row.PiModel); normalized != "" {
		if _, served, ok := strings.Cut(normalized, "/"); ok && strings.TrimSpace(served) != "" {
			return strings.TrimSpace(served)
		}
	}
	if strings.EqualFold(strings.TrimSpace(row.Engine), EngineOMLX) {
		if name := strings.TrimSpace(row.Name); name != "" {
			return name
		}
	}
	if id := strings.TrimSpace(row.ID); id != "" {
		return id
	}
	return strings.TrimSpace(row.Name)
}

func resolveByokLocalFallbackAuth(
	library *Library,
	row wire.LocalModel,
	baseURL, defaultServed, stateDir string,
) (servedModel, apiKey string) {
	servedModel = defaultServed
	if library != nil {
		if reqModel, key, found := library.lookupProbeAuth(row, baseURL); found {
			if trimmed := strings.TrimSpace(reqModel); trimmed != "" {
				servedModel = trimmed
			}
			if trimmedKey := strings.TrimSpace(key); trimmedKey != "" {
				return servedModel, trimmedKey
			}
		}
		if normPi := NormalizeLocalPiModel(row.PiModel); normPi != "" {
			if spec, found := library.PiSpecForModel(normPi); found && sameEndpointRoot(spec.BaseURL, baseURL) {
				if trimmed := strings.TrimSpace(spec.Model); trimmed != "" {
					servedModel = trimmed
				}
				if trimmedKey := strings.TrimSpace(resolveDirectPiSpecAPIKey(spec)); trimmedKey != "" {
					return servedModel, trimmedKey
				}
			}
		}
	}
	if trimmedDir := strings.TrimSpace(stateDir); trimmedDir != "" {
		descPath := filepath.Join(filepath.Clean(trimmedDir), "local-models", "omlx-runtime.json")
		if desc, ok := readByokLocalOMLXDescriptor(descPath); ok && sameEndpointRoot(desc.BaseURL, baseURL) {
			if servedModel == "" || (servedModel == strings.TrimSpace(row.ID) && desc.ChatModel != "" && strings.Contains(servedModel, "--")) {
				servedModel = desc.ChatModel
			}
			if desc.APIKey != "" {
				return servedModel, desc.APIKey
			}
		}
	}
	return servedModel, ""
}

func readByokLocalOMLXDescriptor(descPath string) (OMLXRuntimeDescriptor, bool) {
	cleaned := filepath.Clean(strings.TrimSpace(descPath))
	if cleaned == "" || !filepath.IsAbs(cleaned) || strings.ContainsAny(cleaned, "\r\n\x00") {
		return OMLXRuntimeDescriptor{}, false
	}
	raw, err := privatefs.ReadFile(cleaned, maxByokLocalFallbackDescriptorBytes)
	if err != nil || len(raw) == 0 {
		return OMLXRuntimeDescriptor{}, false
	}
	var desc OMLXRuntimeDescriptor
	if err := json.Unmarshal(raw, &desc); err != nil || desc.Version != 1 {
		return OMLXRuntimeDescriptor{}, false
	}
	desc.BaseURL = strings.TrimSpace(desc.BaseURL)
	if !isStrictByokLoopbackEndpointURL(desc.BaseURL) {
		return OMLXRuntimeDescriptor{}, false
	}
	desc.APIKey = strings.TrimSpace(desc.APIKey)
	if strings.ContainsAny(desc.APIKey, "\r\n\x00") {
		desc.APIKey = ""
	}
	if desc.APIKey == "" && strings.TrimSpace(desc.APIKeyFile) != "" {
		desc.APIKey = readByokLocalFallbackKeyFile(strings.TrimSpace(desc.APIKeyFile))
	}
	desc.ChatModel = strings.TrimSpace(desc.ChatModel)
	return desc, true
}

func readByokLocalFallbackKeyFile(filePath string) string {
	cleaned := filepath.Clean(strings.TrimSpace(filePath))
	if cleaned == "" || !filepath.IsAbs(cleaned) || strings.ContainsAny(cleaned, "\r\n\x00") {
		return ""
	}
	raw, err := privatefs.ReadFile(cleaned, maxByokLocalFallbackKeyFileBytes)
	if err != nil || len(raw) == 0 {
		return ""
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || strings.ContainsAny(trimmed, "\r\n\x00") {
		return ""
	}
	return trimmed
}

func isStrictByokLoopbackEndpointURL(rawURL string) bool {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") ||
		parsed.Host == "" || parsed.User != nil || parsed.ForceQuery || parsed.RawQuery != "" || parsed.Fragment != "" {
		return false
	}
	host := strings.TrimRight(strings.ToLower(strings.TrimSpace(parsed.Hostname())), ".")
	if host == "" || strings.Contains(host, "%") {
		return false
	}
	if host == "localhost" {
		return true
	}
	addr, parseErr := netip.ParseAddr(host)
	return parseErr == nil && addr.IsValid() && addr.Zone() == "" && addr.Unmap().IsLoopback()
}
