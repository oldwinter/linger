package worldradio

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	radiolm "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

type translateRecentRequest struct {
	SessionID      string  `json:"session_id,omitempty"`
	Seconds        float64 `json:"seconds,omitempty"`
	TargetLanguage string  `json:"target_language"`
	AudioWavBase64 string  `json:"audio_wav_base64,omitempty"`
}

type translateRecentResponse struct {
	Transcript       string  `json:"transcript"`
	DetectedLanguage string  `json:"detected_language"`
	Translation      string  `json:"translation"`
	TargetLanguage   string  `json:"target_language"`
	DurationSeconds  float64 `json:"duration_seconds"`
	ASRModel         string  `json:"asr_model"`
	LLMModel         string  `json:"llm_model"`
	ExternalBytes    int64   `json:"external_bytes"`
}

func (g *Gateway) handleTranslateRecent(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeGatewayError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Use POST for World Radio translate-recent.")
		return
	}
	rawBody, err := readBoundedBody(r.Body, maxTranslateJSONBodyBytes)
	if err != nil {
		writeGatewayError(w, http.StatusBadRequest, "INVALID_INPUT", err.Error())
		return
	}
	var req translateRecentRequest
	if err := json.Unmarshal(rawBody, &req); err != nil {
		writeGatewayError(w, http.StatusBadRequest, "INVALID_INPUT", "Invalid JSON translate-recent body.")
		return
	}
	targetLanguage := strings.TrimSpace(req.TargetLanguage)
	if targetLanguage == "" {
		writeGatewayError(w, http.StatusBadRequest, "INVALID_INPUT", "target_language is required.")
		return
	}

	wavBytes, wavB64, err := g.resolveTranslateWAV(req)
	if err != nil {
		var apiErr *gatewayAPIError
		if errors.As(err, &apiErr) {
			writeGatewayError(w, apiErr.status, apiErr.code, apiErr.message)
			return
		}
		writeGatewayError(w, http.StatusBadRequest, "INVALID_INPUT", err.Error())
		return
	}

	if g.localASR == nil {
		writeGatewayError(w, http.StatusServiceUnavailable, "LOCAL_ASR_UNAVAILABLE", "Local speech recognition is not installed or unavailable.")
		return
	}
	asrRes, err := g.localASR.Transcribe(r.Context(), ASRRequest{
		AudioWavBase64: wavB64,
		Language:       "auto",
	})
	if err != nil {
		if errors.Is(err, ErrLocalASRUnavailable) {
			writeGatewayError(w, http.StatusServiceUnavailable, "LOCAL_ASR_UNAVAILABLE", "Local speech recognition is not installed or unavailable.")
			return
		}
		writeGatewayError(w, http.StatusBadGateway, "LOCAL_ASR_FAILED", "Local speech transcription failed.")
		return
	}

	durationSeconds := parseWAVDurationSeconds(wavBytes)
	if asrRes.Duration != nil && *asrRes.Duration > 0 {
		durationSeconds = math.Round(*asrRes.Duration*100) / 100
	}

	transcript := strings.TrimSpace(asrRes.Text)
	translation := ""
	llmModel := ""
	if transcript != "" && g.localLLM != nil && g.localLLM.Available() {
		llmCtx, cancel := context.WithTimeout(r.Context(), localLLMTranslateTimeout)
		completion, llmErr := g.localLLM.Complete(llmCtx, LLMCompletionRequest{
			SystemPrompt: "You are a concise on-device translator for live radio transcripts. Translate the transcript accurately into " + targetLanguage + ". Output ONLY the translated text with no quotes or extra commentary.",
			UserPrompt:   transcript,
		})
		cancel()
		if llmErr == nil && strings.TrimSpace(completion.Content) != "" {
			translation = strings.TrimSpace(completion.Content)
			llmModel = strings.TrimSpace(completion.Model)
		}
	}

	writeGatewayJSON(w, http.StatusOK, translateRecentResponse{
		Transcript:       transcript,
		DetectedLanguage: strings.TrimSpace(asrRes.Language),
		Translation:      translation,
		TargetLanguage:   targetLanguage,
		DurationSeconds:  durationSeconds,
		ASRModel:         strings.TrimSpace(asrRes.Model),
		LLMModel:         llmModel,
		ExternalBytes:    0,
	})
}

func (g *Gateway) resolveTranslateWAV(req translateRecentRequest) ([]byte, string, error) {
	if b64 := strings.TrimSpace(req.AudioWavBase64); b64 != "" {
		if base64.StdEncoding.DecodedLen(len(b64)) > maxTranslateWAVBytes+3 {
			return nil, "", &gatewayAPIError{
				status:  http.StatusBadRequest,
				code:    "AUDIO_TOO_LARGE",
				message: "audio_wav_base64 exceeds the 2 MiB limit.",
			}
		}
		decoded, err := base64.StdEncoding.DecodeString(b64)
		if err != nil {
			return nil, "", &gatewayAPIError{
				status:  http.StatusBadRequest,
				code:    "INVALID_INPUT",
				message: "audio_wav_base64 must be valid standard base64.",
			}
		}
		if len(decoded) > maxTranslateWAVBytes {
			return nil, "", &gatewayAPIError{
				status:  http.StatusBadRequest,
				code:    "AUDIO_TOO_LARGE",
				message: "Decoded WAV audio exceeds the 2 MiB limit.",
			}
		}
		if !isRIFFWave(decoded) {
			return nil, "", &gatewayAPIError{
				status:  http.StatusBadRequest,
				code:    "INVALID_WAV",
				message: "audio_wav_base64 must contain valid RIFF/WAVE PCM audio.",
			}
		}
		return decoded, b64, nil
	}

	g.sessionMu.Lock()
	cur := g.active
	g.sessionMu.Unlock()
	if cur != nil && (req.SessionID == "" || cur.id == strings.TrimSpace(req.SessionID)) {
		snap := cur.ringBuf.Snapshot()
		if len(snap) <= maxTranslateWAVBytes && isRIFFWave(snap) {
			return snap, base64.StdEncoding.EncodeToString(snap), nil
		}
	}
	return nil, "", &gatewayAPIError{
		status:  http.StatusBadRequest,
		code:    "AUDIO_WAV_REQUIRED",
		message: "Provide 16 kHz mono WAV audio via audio_wav_base64.",
	}
}

func (g *Gateway) handleAITune(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeGatewayError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Use POST for World Radio AI tune.")
		return
	}
	rawBody, err := readBoundedBody(r.Body, maxAITuneJSONBodyBytes)
	if err != nil {
		writeGatewayError(w, http.StatusBadRequest, "INVALID_INPUT", err.Error())
		return
	}
	var req AITuneRequest
	if err := json.Unmarshal(rawBody, &req); err != nil {
		writeGatewayError(w, http.StatusBadRequest, "INVALID_INPUT", "Invalid JSON ai-tune body.")
		return
	}
	if strings.TrimSpace(req.Prompt) == "" {
		writeGatewayError(w, http.StatusBadRequest, "INVALID_INPUT", "prompt is required.")
		return
	}
	nowUTC := g.now().UTC()
	if rawISO := strings.TrimSpace(req.NowUTCISO); rawISO != "" {
		if parsed, parseErr := time.Parse(time.RFC3339Nano, rawISO); parseErr == nil {
			nowUTC = parsed.UTC()
		}
	}

	if g.localLLM != nil && g.localLLM.Available() {
		llmCtx, cancel := context.WithTimeout(r.Context(), localLLMTuneTimeout)
		llmRes, ok := tryAITuneWithLocalLLM(llmCtx, g.localLLM, req, nowUTC)
		cancel()
		if ok {
			writeGatewayJSON(w, http.StatusOK, llmRes)
			return
		}
	}

	fallback := parseAITuneDeterministic(req, nowUTC)
	writeGatewayJSON(w, http.StatusOK, fallback)
}

type ttsWhisperRequest struct {
	Text     string   `json:"text"`
	Voice    string   `json:"voice,omitempty"`
	Speed    *float64 `json:"speed,omitempty"`
	Language string   `json:"language,omitempty"`
}

type ttsWhisperResponse struct {
	AudioWavBase64  string  `json:"audio_wav_base64"`
	ContentType     string  `json:"content_type"`
	SampleRate      int     `json:"sample_rate"`
	DurationSeconds float64 `json:"duration_seconds"`
	Model           string  `json:"model"`
	Voice           string  `json:"voice"`
}

func (g *Gateway) handleTTSWhisper(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeGatewayError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Use POST for World Radio TTS whisper.")
		return
	}
	rawBody, err := readBoundedBody(r.Body, maxTTSJSONBodyBytes)
	if err != nil {
		writeGatewayError(w, http.StatusBadRequest, "INVALID_INPUT", err.Error())
		return
	}
	var req ttsWhisperRequest
	if err := json.Unmarshal(rawBody, &req); err != nil {
		writeGatewayError(w, http.StatusBadRequest, "INVALID_INPUT", "Invalid JSON tts-whisper body.")
		return
	}
	text := strings.TrimSpace(req.Text)
	if text == "" {
		writeGatewayError(w, http.StatusBadRequest, "INVALID_INPUT", "text is required.")
		return
	}
	if utf8.RuneCountInString(text) > maxTTSWhisperChars {
		writeGatewayError(w, http.StatusBadRequest, "TEXT_TOO_LONG", "text must be at most 300 characters.")
		return
	}
	voice := strings.TrimSpace(req.Voice)
	if voice != "" && !radiolm.ValidTtsVoiceID(voice) {
		writeGatewayError(w, http.StatusBadRequest, "INVALID_INPUT", "voice identifier is invalid.")
		return
	}
	if req.Speed != nil && (*req.Speed < 0.5 || *req.Speed > 2.0) {
		writeGatewayError(w, http.StatusBadRequest, "INVALID_INPUT", "speed must be between 0.5 and 2.0.")
		return
	}

	if g.localTTS == nil {
		writeGatewayError(w, http.StatusServiceUnavailable, "LOCAL_TTS_UNAVAILABLE", "Local text-to-speech is not installed or unavailable.")
		return
	}
	res, err := g.localTTS.Synthesize(r.Context(), TTSRequest{
		Text:     text,
		Voice:    voice,
		Speed:    req.Speed,
		Language: strings.TrimSpace(req.Language),
	})
	if err != nil {
		if errors.Is(err, ErrLocalTTSUnavailable) {
			writeGatewayError(w, http.StatusServiceUnavailable, "LOCAL_TTS_UNAVAILABLE", "Local text-to-speech is not installed or unavailable.")
			return
		}
		writeGatewayError(w, http.StatusBadGateway, "LOCAL_TTS_FAILED", "Local text-to-speech synthesis failed.")
		return
	}

	contentType := strings.TrimSpace(res.ContentType)
	if contentType == "" {
		contentType = "audio/wav"
	}
	writeGatewayJSON(w, http.StatusOK, ttsWhisperResponse{
		AudioWavBase64:  res.AudioWavBase64,
		ContentType:     contentType,
		SampleRate:      res.SampleRate,
		DurationSeconds: res.DurationSeconds,
		Model:           res.Model,
		Voice:           res.Voice,
	})
}

func isRIFFWave(b []byte) bool {
	return len(b) >= 44 && string(b[0:4]) == "RIFF" && string(b[8:12]) == "WAVE"
}

func parseWAVDurationSeconds(wav []byte) float64 {
	if !isRIFFWave(wav) {
		return 0
	}
	var byteRate uint32
	var dataSize uint32
	offset := 12
	for offset+8 <= len(wav) {
		chunkID := string(wav[offset : offset+4])
		chunkSize := int(binary.LittleEndian.Uint32(wav[offset+4 : offset+8]))
		chunkStart := offset + 8
		if chunkID == "fmt " && chunkStart+12 <= len(wav) {
			byteRate = binary.LittleEndian.Uint32(wav[chunkStart+8 : chunkStart+12])
		} else if chunkID == "data" {
			dataSize = uint32(chunkSize)
			if int(dataSize) > len(wav)-chunkStart {
				dataSize = uint32(len(wav) - chunkStart)
			}
			break
		}
		next := chunkStart + chunkSize
		if chunkSize%2 == 1 {
			next++
		}
		if next <= offset || next > len(wav) {
			break
		}
		offset = next
	}
	if byteRate > 0 && dataSize > 0 {
		return math.Round((float64(dataSize)/float64(byteRate))*100) / 100
	}
	if len(wav) > 44 {
		return math.Round((float64(len(wav)-44)/32000.0)*100) / 100
	}
	return 0
}
