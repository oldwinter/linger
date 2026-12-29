package localmedia

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math"
	"mime/multipart"
	"net/http"
	"strconv"
	"strings"
	"unicode/utf8"
)

// CuratedPresets returns the built-in zero-cost Apache-2.0 local MLX image
// presets with parameter schemas for CLI `--price` inspection.
func CuratedPresets() []PresetInfo {
	commonParams := []map[string]any{
		{"name": "width", "type": "integer", "minimum": MinImageDimension, "maximum": MaxImageDimension, "multipleOf": 16, "default": 1024, "description": "Image width in pixels (256-2048, multiple of 16)."},
		{"name": "height", "type": "integer", "minimum": MinImageDimension, "maximum": MaxImageDimension, "multipleOf": 16, "default": 1024, "description": "Image height in pixels (256-2048, multiple of 16)."},
		{"name": "steps", "type": "integer", "minimum": 1, "maximum": MaxInferenceSteps, "description": "Number of denoising steps."},
		{"name": "guidance", "type": "number", "minimum": 0, "maximum": 30, "description": "Optional classifier-free guidance scale."},
		{"name": "seed", "type": "integer", "minimum": 0, "description": "Optional deterministic random seed."},
		{"name": "negative_prompt", "type": "string", "description": "Optional negative prompt text."},
	}
	return []PresetInfo{
		{
			ModelID:            PresetFlux2Klein4B,
			Name:               "FLUX.2 Klein 4B (4-bit MLX)",
			OutputType:         "image",
			License:            "Apache-2.0",
			Quantization:       "4-bit",
			EstimatedDiskBytes: 4617089843,
			EstimatedPeakBytes: (10 << 30) + (512 << 20),
			DefaultWidth:       1024,
			DefaultHeight:      1024,
			DefaultSteps:       4,
			SupportsEdit:       true,
			Default:            true,
			Description:        "Fast 4-bit MLX default for 24 GB Apple Silicon (~15-16s for 1024x1024). Supports text-to-image and instruction image editing via --file image=<path>.",
			UnitPrice:          0,
			Unit:               "image",
			Currency:           "USD",
			Parameters:         commonParams,
			Inputs: []map[string]any{
				{"name": "image", "type": "file", "required": false, "description": "Optional reference PNG, JPEG, or WebP image for instruction editing."},
			},
		},
		{
			ModelID:            PresetZImageTurbo,
			Name:               "Z-Image-Turbo (4-bit MLX)",
			OutputType:         "image",
			License:            "Apache-2.0",
			Quantization:       "4-bit",
			EstimatedDiskBytes: 5905580032,
			EstimatedPeakBytes: (5 << 30) + (512 << 20),
			DefaultWidth:       1024,
			DefaultHeight:      1024,
			DefaultSteps:       9,
			SupportsEdit:       false,
			Default:            false,
			Description:        "Low-memory 4-bit MLX preset (5.5 GiB peak, coexists with a 9B LLM on 24 GB Macs) with strong Chinese and English text rendering.",
			UnitPrice:          0,
			Unit:               "image",
			Currency:           "USD",
			Parameters:         commonParams,
		},
	}
}

// CuratedVideoPresets returns the built-in zero-cost Apache-2.0 local MLX
// short-clip video presets sized for 24 GiB Apple Silicon Macs under ExclusiveLease.
func CuratedVideoPresets() []PresetInfo {
	videoParams := []map[string]any{
		{"name": "width", "type": "integer", "minimum": MinImageDimension, "maximum": MaxVideoWidth, "multipleOf": 16, "default": 832, "description": "Video width in pixels (256-1280, multiple of 16)."},
		{"name": "height", "type": "integer", "minimum": MinImageDimension, "maximum": MaxVideoHeight, "multipleOf": 16, "default": 480, "description": "Video height in pixels (256-720, multiple of 16)."},
		{"name": "fps", "type": "integer", "minimum": MinVideoFPS, "maximum": MaxVideoFPS, "default": 16, "description": "Frames per second (8-24)."},
		{"name": "duration_seconds", "type": "integer", "minimum": MinVideoDurationSeconds, "maximum": MaxVideoDurationSeconds, "default": 3, "description": "Short clip duration in seconds (1-5s on 24 GB hosts)."},
		{"name": "steps", "type": "integer", "minimum": 1, "maximum": MaxInferenceSteps, "default": 30, "description": "Number of diffusion steps."},
		{"name": "guidance", "type": "number", "minimum": 0, "maximum": 30, "description": "Optional classifier-free guidance scale."},
		{"name": "seed", "type": "integer", "minimum": 0, "description": "Optional deterministic random seed."},
		{"name": "negative_prompt", "type": "string", "description": "Optional negative prompt text."},
	}
	return []PresetInfo{
		{
			ModelID:                PresetWan21T2V13B,
			Name:                   "Wan2.1-T2V-1.3B (MLX)",
			OutputType:             "video",
			License:                "Apache-2.0",
			Quantization:           "4-bit/8-bit staged",
			EstimatedDiskBytes:     5153960755,
			EstimatedPeakBytes:     (6 << 30) + (512 << 20),
			DefaultWidth:           832,
			DefaultHeight:          480,
			DefaultFPS:             16,
			DefaultDurationSeconds: 3,
			DefaultSteps:           30,
			SupportsEdit:           false,
			RequiresExclusiveLease: true,
			Default:                true,
			Description:            "Apache-2.0 MLX short-clip text-to-video (~6.5 GiB peak, 832x480). Runs asynchronously under ExclusiveLease (unloads active LLM, releases Metal immediately on worker exit, restores LLM via oMLX SSD KV).",
			UnitPrice:              0,
			Unit:                   "video",
			Currency:               "USD",
			Parameters:             videoParams,
		},
	}
}

func validateGenerateRequest(req GenerateImageRequest) (GenerateImageRequest, error) {
	model := strings.TrimSpace(req.Model)
	if model == "" {
		model = PresetFlux2Klein4B
	}
	var matched *PresetInfo
	for _, p := range CuratedPresets() {
		if p.ModelID == model {
			copyP := p
			matched = &copyP
			break
		}
	}
	if matched == nil {
		return GenerateImageRequest{}, fmt.Errorf("%w: unsupported local image model %q (supported: %s, %s)",
			ErrInvalidInput, model, PresetFlux2Klein4B, PresetZImageTurbo)
	}
	prompt := strings.TrimSpace(req.Prompt)
	if prompt == "" || len(prompt) > MaxPromptLength || strings.ContainsRune(prompt, '\x00') || !utf8.ValidString(prompt) {
		return GenerateImageRequest{}, fmt.Errorf("%w: prompt must be non-empty UTF-8 up to %d characters", ErrInvalidInput, MaxPromptLength)
	}
	if len(req.NegativePrompt) > MaxPromptLength || strings.ContainsRune(req.NegativePrompt, '\x00') || !utf8.ValidString(req.NegativePrompt) {
		return GenerateImageRequest{}, fmt.Errorf("%w: negative_prompt is invalid", ErrInvalidInput)
	}
	width := req.Width
	if width == 0 {
		width = matched.DefaultWidth
	}
	height := req.Height
	if height == 0 {
		height = matched.DefaultHeight
	}
	if width < MinImageDimension || width > MaxImageDimension || width%16 != 0 {
		return GenerateImageRequest{}, fmt.Errorf("%w: width must be between %d and %d and divisible by 16", ErrInvalidInput, MinImageDimension, MaxImageDimension)
	}
	if height < MinImageDimension || height > MaxImageDimension || height%16 != 0 {
		return GenerateImageRequest{}, fmt.Errorf("%w: height must be between %d and %d and divisible by 16", ErrInvalidInput, MinImageDimension, MaxImageDimension)
	}
	steps := req.Steps
	if steps == 0 {
		steps = matched.DefaultSteps
	}
	if steps < 1 || steps > MaxInferenceSteps {
		return GenerateImageRequest{}, fmt.Errorf("%w: steps must be between 1 and %d", ErrInvalidInput, MaxInferenceSteps)
	}
	if req.Guidance != nil && (math.IsNaN(*req.Guidance) || math.IsInf(*req.Guidance, 0) || *req.Guidance < 0 || *req.Guidance > 30) {
		return GenerateImageRequest{}, fmt.Errorf("%w: guidance must be between 0 and 30", ErrInvalidInput)
	}
	if req.Seed != nil && *req.Seed < 0 {
		return GenerateImageRequest{}, fmt.Errorf("%w: seed must be non-negative", ErrInvalidInput)
	}
	if len(req.ReferenceImageBytes) > 0 {
		if !matched.SupportsEdit {
			return GenerateImageRequest{}, fmt.Errorf("%w: model %q does not support reference image editing; use %s", ErrInvalidInput, matched.ModelID, PresetFlux2Klein4B)
		}
		if len(req.ReferenceImageBytes) > MaxReferenceImageBytes {
			return GenerateImageRequest{}, fmt.Errorf("%w: reference image exceeds %d byte limit", ErrInvalidInput, MaxReferenceImageBytes)
		}
		if _, ok := detectImageMimeType(req.ReferenceImageBytes); !ok {
			return GenerateImageRequest{}, fmt.Errorf("%w: reference image must be valid PNG, JPEG, or WebP bytes", ErrInvalidInput)
		}
	}
	out := req
	out.Model = matched.ModelID
	out.Prompt = prompt
	out.NegativePrompt = strings.TrimSpace(req.NegativePrompt)
	out.Width = width
	out.Height = height
	out.Steps = steps
	return out, nil
}

func buildDaemonGenerateRequest(ctx context.Context, endpoint, token string, req GenerateImageRequest) (*http.Request, error) {
	if len(req.ReferenceImageBytes) > 0 {
		var buf bytes.Buffer
		writer := multipart.NewWriter(&buf)
		fields := map[string]string{
			"model":  req.Model,
			"prompt": req.Prompt,
			"width":  strconv.Itoa(req.Width),
			"height": strconv.Itoa(req.Height),
			"steps":  strconv.Itoa(req.Steps),
		}
		if req.NegativePrompt != "" {
			fields["negative_prompt"] = req.NegativePrompt
		}
		if req.Guidance != nil {
			fields["guidance"] = strconv.FormatFloat(*req.Guidance, 'f', -1, 64)
		}
		if req.Seed != nil {
			fields["seed"] = strconv.FormatInt(*req.Seed, 10)
		}
		if req.DisallowSoftYield {
			fields["disallow_soft_yield"] = "true"
		}
		for k, v := range fields {
			if err := writer.WriteField(k, v); err != nil {
				return nil, err
			}
		}
		filename := "reference.png"
		if mimeType, ok := detectImageMimeType(req.ReferenceImageBytes); ok {
			switch mimeType {
			case "image/jpeg":
				filename = "reference.jpg"
			case "image/webp":
				filename = "reference.webp"
			}
		}
		part, err := writer.CreateFormFile("image", filename)
		if err != nil {
			return nil, err
		}
		if _, err := part.Write(req.ReferenceImageBytes); err != nil {
			return nil, err
		}
		if err := writer.Close(); err != nil {
			return nil, err
		}
		httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, &buf)
		if err != nil {
			return nil, err
		}
		httpReq.Header.Set("Authorization", "Bearer "+token)
		httpReq.Header.Set("Content-Type", writer.FormDataContentType())
		return httpReq, nil
	}

	payload := map[string]any{
		"model":  req.Model,
		"prompt": req.Prompt,
		"width":  req.Width,
		"height": req.Height,
		"steps":  req.Steps,
	}
	if req.NegativePrompt != "" {
		payload["negative_prompt"] = req.NegativePrompt
	}
	if req.Guidance != nil {
		payload["guidance"] = *req.Guidance
	}
	if req.Seed != nil {
		payload["seed"] = *req.Seed
	}
	if req.DisallowSoftYield {
		payload["disallow_soft_yield"] = true
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(encoded))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Authorization", "Bearer "+token)
	httpReq.Header.Set("Content-Type", "application/json")
	return httpReq, nil
}

var heavyVideoModelPatterns = []string{
	"14b",
	"wan2.2",
	"hunyuan",
	"skyreels",
	"mochi-1",
	"cogvideox-5b",
}

func isRejectedHeavyVideoModel(modelID string) bool {
	lower := strings.ToLower(strings.TrimSpace(modelID))
	if lower == "" {
		return false
	}
	for _, pattern := range heavyVideoModelPatterns {
		if strings.Contains(lower, pattern) {
			return true
		}
	}
	return false
}

func validateGenerateVideoRequest(req GenerateVideoRequest) (GenerateVideoRequest, error) {
	model := strings.TrimSpace(req.Model)
	if model == "" {
		model = PresetWan21T2V13B
	}
	if isRejectedHeavyVideoModel(model) {
		return GenerateVideoRequest{}, fmt.Errorf(
			"%w: %q is a 14B-class/heavy video model that triggers Metal OOM on 24 GB Macs; use %s instead",
			ErrBudgetExceeded, model, PresetWan21T2V13B,
		)
	}
	var matched *PresetInfo
	for _, p := range CuratedVideoPresets() {
		if p.ModelID == model {
			copyP := p
			matched = &copyP
			break
		}
	}
	if matched == nil {
		return GenerateVideoRequest{}, fmt.Errorf("%w: unsupported local video model %q (supported: %s)",
			ErrInvalidInput, model, PresetWan21T2V13B)
	}
	prompt := strings.TrimSpace(req.Prompt)
	if prompt == "" || len(prompt) > MaxPromptLength || strings.ContainsRune(prompt, '\x00') || !utf8.ValidString(prompt) {
		return GenerateVideoRequest{}, fmt.Errorf("%w: prompt must be non-empty UTF-8 up to %d characters", ErrInvalidInput, MaxPromptLength)
	}
	if len(req.NegativePrompt) > MaxPromptLength || strings.ContainsRune(req.NegativePrompt, '\x00') || !utf8.ValidString(req.NegativePrompt) {
		return GenerateVideoRequest{}, fmt.Errorf("%w: negative_prompt is invalid", ErrInvalidInput)
	}
	width := req.Width
	if width == 0 {
		width = matched.DefaultWidth
	}
	height := req.Height
	if height == 0 {
		height = matched.DefaultHeight
	}
	if width < MinImageDimension || width > MaxVideoWidth || width%16 != 0 {
		return GenerateVideoRequest{}, fmt.Errorf("%w: width must be between %d and %d and divisible by 16", ErrInvalidInput, MinImageDimension, MaxVideoWidth)
	}
	if height < MinImageDimension || height > MaxVideoHeight || height%16 != 0 {
		return GenerateVideoRequest{}, fmt.Errorf("%w: height must be between %d and %d and divisible by 16", ErrInvalidInput, MinImageDimension, MaxVideoHeight)
	}
	fps := req.FPS
	if fps == 0 {
		fps = matched.DefaultFPS
	}
	if fps < MinVideoFPS || fps > MaxVideoFPS {
		return GenerateVideoRequest{}, fmt.Errorf("%w: fps must be between %d and %d", ErrInvalidInput, MinVideoFPS, MaxVideoFPS)
	}
	duration := req.DurationSeconds
	if duration == 0 {
		duration = matched.DefaultDurationSeconds
	}
	if duration < MinVideoDurationSeconds || duration > MaxVideoDurationSeconds {
		return GenerateVideoRequest{}, fmt.Errorf("%w: duration_seconds must be between %d and %d on 24 GB hosts", ErrInvalidInput, MinVideoDurationSeconds, MaxVideoDurationSeconds)
	}
	maxFrames := MaxVideoDurationSeconds*MaxVideoFPS + 1
	if req.NumFrames < 0 || (req.NumFrames > 0 && (req.NumFrames < 5 || req.NumFrames > maxFrames)) {
		return GenerateVideoRequest{}, fmt.Errorf("%w: num_frames must be between 5 and %d", ErrInvalidInput, maxFrames)
	}
	steps := req.Steps
	if steps == 0 {
		steps = matched.DefaultSteps
	}
	if steps < 1 || steps > MaxInferenceSteps {
		return GenerateVideoRequest{}, fmt.Errorf("%w: steps must be between 1 and %d", ErrInvalidInput, MaxInferenceSteps)
	}
	if req.Guidance != nil && (math.IsNaN(*req.Guidance) || math.IsInf(*req.Guidance, 0) || *req.Guidance < 0 || *req.Guidance > 30) {
		return GenerateVideoRequest{}, fmt.Errorf("%w: guidance must be between 0 and 30", ErrInvalidInput)
	}
	if req.Seed != nil && *req.Seed < 0 {
		return GenerateVideoRequest{}, fmt.Errorf("%w: seed must be non-negative", ErrInvalidInput)
	}
	out := req
	out.Model = matched.ModelID
	out.Prompt = prompt
	out.NegativePrompt = strings.TrimSpace(req.NegativePrompt)
	out.Width = width
	out.Height = height
	out.FPS = fps
	out.DurationSeconds = duration
	out.Steps = steps
	return out, nil
}

func buildDaemonGenerateVideoRequest(ctx context.Context, endpoint, token string, req GenerateVideoRequest) (*http.Request, error) {
	payload := map[string]any{
		"model":            req.Model,
		"prompt":           req.Prompt,
		"width":            req.Width,
		"height":           req.Height,
		"fps":              req.FPS,
		"duration_seconds": req.DurationSeconds,
		"steps":            req.Steps,
	}
	if req.NumFrames > 0 {
		payload["num_frames"] = req.NumFrames
	}
	if req.NegativePrompt != "" {
		payload["negative_prompt"] = req.NegativePrompt
	}
	if req.Guidance != nil {
		payload["guidance"] = *req.Guidance
	}
	if req.Seed != nil {
		payload["seed"] = *req.Seed
	}
	if req.DisallowSoftYield {
		payload["disallow_soft_yield"] = true
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(encoded))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Authorization", "Bearer "+token)
	httpReq.Header.Set("Content-Type", "application/json")
	return httpReq, nil
}

func detectVideoMimeType(data []byte) (string, bool) {
	if len(data) >= 12 && string(data[4:8]) == "ftyp" {
		boxSize := binary.BigEndian.Uint32(data[0:4])
		if boxSize >= 12 && boxSize%4 == 0 && int(boxSize) <= len(data) && isAllowedMP4Brand(string(data[8:12])) {
			return "video/mp4", true
		}
	}
	if len(data) >= 4 &&
		data[0] == 0x1A && data[1] == 0x45 && data[2] == 0xDF && data[3] == 0xA3 {
		return "video/webm", true
	}
	return "", false
}

func isAllowedMP4Brand(brand string) bool {
	switch brand {
	case "isom", "iso2", "iso3", "iso4", "iso5", "iso6", "mp41", "mp42", "M4V ", "avc1", "qt  ", "MSNV", "dash", "f4v ":
		return true
	default:
		return false
	}
}

// DetectImageMimeType inspects magic bytes and returns image/png, image/jpeg,
// or image/webp when recognized.
func DetectImageMimeType(data []byte) (string, bool) {
	return detectImageMimeType(data)
}

func detectImageMimeType(data []byte) (string, bool) {
	if len(data) >= 8 &&
		data[0] == 0x89 && data[1] == 0x50 && data[2] == 0x4E && data[3] == 0x47 &&
		data[4] == 0x0D && data[5] == 0x0A && data[6] == 0x1A && data[7] == 0x0A {
		return "image/png", true
	}
	if len(data) >= 3 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF {
		return "image/jpeg", true
	}
	if len(data) >= 12 && string(data[0:4]) == "RIFF" && string(data[8:12]) == "WEBP" {
		return "image/webp", true
	}
	return "", false
}
