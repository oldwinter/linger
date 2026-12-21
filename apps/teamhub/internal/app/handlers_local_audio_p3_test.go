package app

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voice"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestLocalAudioPhase3ModelsPassTeamHubValidatorsAndViewsWithoutTouchingRetiredList(t *testing.T) {
	now := time.Now().UTC()
	funasrID := "lx-funasr-nano-int8"
	qwenAsrID := "lx-qwen3-asr-1.7b-8bit"
	kokoroID := "lx-kokoro-v1.1-multi"
	qwenTtsID := "lx-qwen3-tts-0.6b-customvoice"

	// 1. None of the Phase 3 lx-* model IDs or curated voices are treated as retired.
	for _, id := range []string{funasrID, qwenAsrID, kokoroID, qwenTtsID} {
		if voice.RetiredLocalModel(id) {
			t.Fatalf("Phase 3 model %q must not be considered retired", id)
		}
	}
	for _, v := range []string{"lx_kokoro_zf_001", "lx_kokoro_af_maple", "lx_kokoro_zm_009", "vivian", "serena", "ryan"} {
		if voice.RetiredLocalVoice("", v) {
			t.Fatalf("Phase 3 voice %q must not match retired voice filters when modelID is empty", v)
		}
		if voice.RetiredLocalVoice(kokoroID, v) || voice.RetiredLocalVoice(qwenTtsID, v) {
			t.Fatalf("Phase 3 voice %q must not match retired voice filters", v)
		}
	}

	// 2. Local speech snapshot containing Sherpa-ONNX FunASR Nano + MLX Audio Qwen3-ASR 1.7B validates and projects cleanly.
	speechSnap := teamhubinternal.LocalSpeechSnapshot{
		Available:  true,
		ObservedAt: now,
		Models: []teamhubinternal.LocalSpeechModel{
			{
				Id:                funasrID,
				Name:              "FunASR Nano",
				Engine:            "sherpa-onnx",
				Languages:         []string{"zh", "en"},
				LanguageCount:     2,
				QualityRating:     teamhubinternal.LocalSpeechQualityFastCjk,
				License:           "Apache-2.0",
				LicenseUrl:        "https://huggingface.co/csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30",
				DiskSizeBytes:     1009700000,
				RamEstimateBytes:  1288490188,
				VramEstimateBytes: 0,
				GpuSupported:      true,
				State:             teamhubinternal.LocalSpeechModelStateLoaded,
				Active:            true,
			},
			{
				Id:                qwenAsrID,
				Name:              "Qwen3-ASR 1.7B (8-bit)",
				Engine:            "mlx-audio",
				Languages:         []string{"zh", "en", "ja", "ko"},
				LanguageCount:     30,
				QualityRating:     teamhubinternal.LocalSpeechQualityHighMultilingual,
				License:           "Apache-2.0",
				LicenseUrl:        "https://huggingface.co/Qwen/Qwen3-ASR-1.7B-hf",
				DiskSizeBytes:     2467900000,
				RamEstimateBytes:  3400000000,
				VramEstimateBytes: 3400000000,
				GpuSupported:      true,
				State:             teamhubinternal.LocalSpeechModelStateIdle,
				Active:            false,
			},
		},
	}
	sanitizeLocalSpeechSnapshot(&speechSnap)
	if !validLocalSpeechSnapshot(speechSnap) {
		t.Fatalf("expected validLocalSpeechSnapshot=true for Phase 3 ASR models")
	}
	rawSpeech, err := json.Marshal(speechSnap)
	if err != nil {
		t.Fatal(err)
	}
	speechView, err := localSpeechView(agentruntimestate.LocalSpeechRecord{
		ComputerID: "comp_1",
		Status:     "online",
		LastSeenAt: &now,
		Snapshot:   rawSpeech,
	}, "act_1", now)
	if err != nil {
		t.Fatalf("localSpeechView: %v", err)
	}
	if len(speechView.Models) != 2 {
		t.Fatalf("expected 2 projected Phase 3 ASR models, got %d", len(speechView.Models))
	}

	// 3. Local TTS snapshot containing Kokoro v1.1 + Qwen3-TTS CustomVoice validates, projects, and resolves via SynthesisModel.
	kokoroVoice := "lx_kokoro_zf_001"
	qwenVoice := "vivian"
	kokoroVoices := []teamhubinternal.LocalTtsVoice{
		{Id: kokoroVoice, Name: "Xiaomei (ZH/EN Female)"},
		{Id: "lx_kokoro_af_maple", Name: "Maple (US Female)"},
	}
	qwenVoices := []teamhubinternal.LocalTtsVoice{
		{Id: qwenVoice, Name: "Vivian (ZH Bright Female)"},
		{Id: "ryan", Name: "Ryan (EN Dynamic Male)"},
	}
	ttsSnap := teamhubinternal.LocalTtsSnapshot{
		Available:  true,
		ObservedAt: now,
		Config: &teamhubinternal.LocalTtsConfig{
			ModelId:           &kokoroID,
			Voice:             &kokoroVoice,
			Speed:             1.0,
			ResponseFormat:    teamhubinternal.LocalTtsResponseFormatWav,
			UseGpu:            true,
			KeepLoadedSeconds: 600,
			Language:          "auto",
		},
		Models: []teamhubinternal.LocalTtsModel{
			{
				Id:               kokoroID,
				Name:             "Kokoro v1.1 (ZH/EN)",
				Engine:           "sherpa-onnx",
				Languages:        []string{"zh", "en"},
				LanguageCount:    2,
				License:          "Apache-2.0",
				LicenseUrl:       "https://huggingface.co/csukuangfj/kokoro-multi-lang-v1_1",
				DiskSizeBytes:    426600000,
				RamEstimateBytes: 805306368,
				GpuSupported:     true,
				DefaultVoice:     &kokoroVoice,
				Voices:           &kokoroVoices,
				State:            teamhubinternal.LocalSpeechModelStateLoaded,
				Active:           true,
			},
			{
				Id:               qwenTtsID,
				Name:             "Qwen3-TTS CustomVoice (8-bit)",
				Engine:           "mlx-audio",
				Languages:        []string{"zh", "en", "ja", "ko"},
				LanguageCount:    10,
				License:          "Apache-2.0",
				LicenseUrl:       "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice",
				DiskSizeBytes:    1973600000,
				RamEstimateBytes: 2800000000,
				GpuSupported:     true,
				DefaultVoice:     &qwenVoice,
				Voices:           &qwenVoices,
				State:            teamhubinternal.LocalSpeechModelStateIdle,
				Active:           false,
			},
		},
	}
	sanitizeLocalTtsSnapshot(&ttsSnap)
	if !validLocalTtsSnapshot(ttsSnap) {
		t.Fatalf("expected validLocalTtsSnapshot=true for Phase 3 TTS models")
	}
	rawTts, err := json.Marshal(ttsSnap)
	if err != nil {
		t.Fatal(err)
	}
	ttsView, err := localTtsView(agentruntimestate.LocalTtsRecord{
		ComputerID: "comp_1",
		Status:     "online",
		LastSeenAt: &now,
		Snapshot:   rawTts,
	}, "act_1", now)
	if err != nil {
		t.Fatalf("localTtsView: %v", err)
	}
	if len(ttsView.Models) != 2 {
		t.Fatalf("expected 2 projected Phase 3 TTS models, got %d", len(ttsView.Models))
	}
	pickedModel, keepVoice, known := voice.SynthesisModel(rawTts, kokoroVoice)
	if !known || pickedModel != kokoroID || !keepVoice {
		t.Fatalf("SynthesisModel = (%q, keep=%v, known=%v), want (%q, true, true)", pickedModel, keepVoice, known, kokoroID)
	}

	// 4. Action and synthesize request validators accept lx-* model IDs and voices.
	if !validLocalSpeechAction(httpapi.LocalSpeechActionRequest{Action: httpapi.LocalSpeechActionRequestDownload, ModelId: &funasrID}) {
		t.Fatal("expected FunASR Nano download action valid")
	}
	if !validLocalTtsAction(httpapi.LocalTtsActionRequest{Action: httpapi.LocalTtsActionRequestConfigure, ModelId: &kokoroID, Voice: &kokoroVoice}) {
		t.Fatal("expected Kokoro v1.1 configure action valid")
	}
	if !validLocalTtsSynthesize(httpapi.LocalTtsSynthesizeRequest{Input: "Hello LingerX", ModelId: &qwenTtsID, Voice: &qwenVoice}) {
		t.Fatal("expected Qwen3-TTS synthesize request valid")
	}
}
