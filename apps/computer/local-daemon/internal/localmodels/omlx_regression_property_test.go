package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"pgregory.net/rapid"
)

func propRandCaseVariant(t *rapid.T, s, label string) string {
	var b strings.Builder
	b.Grow(len(s))
	for i := range len(s) {
		ch := s[i]
		if ch >= 'a' && ch <= 'z' && rapid.Bool().Draw(t, label+"_up_"+strconv.Itoa(i)) {
			ch -= 'a' - 'A'
		} else if ch >= 'A' && ch <= 'Z' && rapid.Bool().Draw(t, label+"_lo_"+strconv.Itoa(i)) {
			ch += 'a' - 'A'
		}
		b.WriteByte(ch)
	}
	return b.String()
}

func propRandASCIIWhitespace(t *rapid.T, label string) string {
	n := rapid.IntRange(0, 4).Draw(t, label+"_len")
	var b strings.Builder
	b.Grow(n)
	ws := []byte{' ', '\t', '\r', '\n'}
	for i := range n {
		b.WriteByte(ws[rapid.IntRange(0, len(ws)-1).Draw(t, label+"_c_"+strconv.Itoa(i))])
	}
	return b.String()
}

// Regression property test for commit 499eec1fe (bug class: omlx-24gb-context-clamp).
func TestPropertyOMLX499eec1feContextClamp24GiB(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		nativeTokens := rapid.OneOf(
			rapid.Just(uint64(0)),
			rapid.Uint64Range(1, 65536),
			rapid.Uint64Range(65537, 1<<20),
		).Draw(t, "nativeTokens")

		totalMemoryBytes := rapid.OneOf(
			rapid.Just(uint64(0)),
			rapid.Uint64Range(1, UnifiedMemory24GiBThresholdBytes),
			rapid.Uint64Range(UnifiedMemory24GiBThresholdBytes+1, uint64(256)<<30),
		).Draw(t, "totalMemoryBytes")

		modelBytes := rapid.OneOf(
			rapid.Just(uint64(0)),
			rapid.Uint64Range(1, omlx24GiBHeavyModelBytes-1),
			rapid.Uint64Range(omlx24GiBHeavyModelBytes, uint64(32)<<30),
		).Draw(t, "modelBytes")

		explicitMax := rapid.OneOf(
			rapid.Just(uint64(0)),
			rapid.Uint64Range(1, 512000),
		).Draw(t, "explicitMax")

		parameters := rapid.SampledFrom([]string{
			"", "0b", "0.5B", "1.5b", "3B", "4.0B", "4.5B", "6.9B", "7B", "8b", "9B", "14.5B", "70B", "unknown",
		}).Draw(t, "parameters")
		modelID := rapid.SampledFrom([]string{
			"mlx-community/Qwen3.5-9B-4bit",
			"mlx-community/Qwen3-4B-Instruct",
			"mlx-community/Llama-3.2-1.5B",
			"mlx-community/Gemma-7B-it",
			"mlx-community/Custom-5.5B-Model",
			"mlx-community/no-size-tag",
			"org/model-0b",
		}).Draw(t, "modelID")

		got := clampOMLXContextTokens(nativeTokens, totalMemoryBytes, modelBytes, modelID, parameters, explicitMax)
		eff := nativeTokens
		if eff == 0 {
			eff = defaultOMLXContextTokens
		}

		if got == 0 || got > eff {
			t.Fatalf("clampOMLXContextTokens=%d out of (0, %d]", got, eff)
		}

		if explicitMax > 0 {
			want := min(eff, explicitMax)
			if got != want {
				t.Fatalf("explicitMax=%d eff=%d: got %d, want %d", explicitMax, eff, got, want)
			}
			return
		}

		if totalMemoryBytes == 0 || totalMemoryBytes > UnifiedMemory24GiBThresholdBytes || eff <= omlx24GiBNativeContextClampAbove {
			if got != eff {
				t.Fatalf("unclamped case (mem=%d eff=%d): got %d, want %d", totalMemoryBytes, eff, got, eff)
			}
			return
		}

		if got > omlx24GiBSmallClampedContext {
			t.Fatalf("24GiB clamp exceeded 65536: got %d", got)
		}
		paramB := parseOMLXParameterBillions(parameters, modelID)
		switch {
		case modelBytes >= omlx24GiBHeavyModelBytes || paramB >= 7.0:
			if got != omlx24GiBHeavyClampedContext {
				t.Fatalf("heavy model (bytes=%d paramB=%v): got %d, want %d", modelBytes, paramB, got, omlx24GiBHeavyClampedContext)
			}
		case (paramB > 0 && paramB <= 4.0) || (paramB == 0 && modelBytes > 0 && modelBytes < omlx24GiBHeavyModelBytes):
			if got != omlx24GiBSmallClampedContext {
				t.Fatalf("small model (bytes=%d paramB=%v): got %d, want %d", modelBytes, paramB, got, omlx24GiBSmallClampedContext)
			}
		default:
			if got != omlx24GiBHeavyClampedContext {
				t.Fatalf("mid/unknown model (bytes=%d paramB=%v): got %d, want %d", modelBytes, paramB, got, omlx24GiBHeavyClampedContext)
			}
		}
	})
}

// Regression property test for commit 499eec1fe (bug class: omlx-model-role-classification).
func TestPropertyOMLX499eec1feModelRoleClassification(t *testing.T) {
	t.Parallel()
	allowedRoles := map[string]bool{
		"llm":        true,
		"vlm":        true,
		"embedding":  true,
		"reranker":   true,
		"decision":   true,
		"audio_tts":  true,
		"audio_stt":  true,
		"audio_sts":  true,
		"ocr":        true,
		"markitdown": true,
		"other":      true,
	}

	knownModelTypes := []string{
		"", "llm", "text", "chat", "causal_lm", "mlx-lm", "mlx_lm",
		"vlm", "vision", "multimodal", "mlx-vlm", "mlx_vlm",
		"embedding", "embeddings", "embed",
		"reranker", "rerank", "cross_encoder", "cross-encoder",
		"decision", "classifier", "router", "systemone",
		"audio_tts", "tts", "audio_stt", "stt", "asr", "whisper",
		"audio_sts", "sts", "speech_to_speech",
		"ocr", "markitdown", "document",
		"diffusion", "image_gen", "unknown_aux_v9",
	}

	rapid.Check(t, func(t *rapid.T) {
		modelType := rapid.OneOf(
			rapid.SampledFrom(knownModelTypes),
			rapid.StringOf(rapid.RuneFrom([]rune("abcdefghijklmnopqrstuvwxyz0123456789_- /"))),
		).Draw(t, "modelType")
		engineType := rapid.OneOf(
			rapid.SampledFrom(knownModelTypes),
			rapid.StringOf(rapid.RuneFrom([]rune("abcdefghijklmnopqrstuvwxyz0123456789_- /"))),
		).Draw(t, "engineType")
		modelID := rapid.OneOf(
			rapid.SampledFrom([]string{
				"org/qwen3.5-9b",
				"org/bge-embedding-v1",
				"org/text-embed-3",
				"org/embed-small",
				"org/bge-reranker-large",
				"org/markitdown-v1",
				"org/paddle-ocr",
				"org/ocr-v2",
				"org/ocr",
				"org/whisper-large-v3",
				"",
			}),
			rapid.StringOf(rapid.RuneFrom([]rune("abcdefghijklmnopqrstuvwxyz0123456789._-/:"))),
		).Draw(t, "modelID")

		role := classifyOMLXModelRole(modelType, engineType, modelID)
		if !allowedRoles[role] {
			t.Fatalf("unexpected role %q for (%q, %q, %q)", role, modelType, engineType, modelID)
		}

		// ASCII case and surrounding whitespace invariance.
		variantMT := propRandASCIIWhitespace(t, "mt_l") + propRandCaseVariant(t, modelType, "mt") + propRandASCIIWhitespace(t, "mt_r")
		variantET := propRandASCIIWhitespace(t, "et_l") + propRandCaseVariant(t, engineType, "et") + propRandASCIIWhitespace(t, "et_r")
		variantID := propRandASCIIWhitespace(t, "id_l") + propRandCaseVariant(t, modelID, "id") + propRandASCIIWhitespace(t, "id_r")
		if got := classifyOMLXModelRole(variantMT, variantET, variantID); got != role {
			t.Fatalf("case/whitespace invariance failed: base=%q variant=%q", role, got)
		}

		// Non-empty modelType strictly dominates engineType and modelID.
		if strings.TrimSpace(modelType) != "" {
			if byModelType := classifyOMLXModelRole(modelType, "llm", "org/qwen-chat"); byModelType != role {
				t.Fatalf("non-empty modelType %q did not dominate: %q vs %q", modelType, role, byModelType)
			}
		}
	})

	// Unrecognized non-empty modelType must return "other", never leaking as "llm" or "vlm".
	t.Run("UnknownModelTypeNeverLeaksAsChat", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			suffix := rapid.StringMatching(`[0-9]{1,8}`).Draw(t, "suffix")
			unknownType := "custom_aux_kind_" + suffix
			got := classifyOMLXModelRole(unknownType, "mlx-lm", "mlx-community/Qwen3.5-9B")
			if got != "other" {
				t.Fatalf("unknown non-empty modelType %q classified as %q, want other", unknownType, got)
			}
		})
	})
}

// Regression property test for commit 499eec1fe (bug class: omlx-catalog-status-decoding).
func TestPropertyOMLX499eec1feCatalogStatusDecoding(t *testing.T) {
	t.Parallel()
	t.Run("ArbitraryBytesNeverPanicAndNoEmptyID", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			raw := rapid.SliceOfN(rapid.Byte(), 0, 512).Draw(t, "raw")
			entries, _, ok := decodeOMLXModelsStatus(raw)
			if ok {
				for _, e := range entries {
					if strings.TrimSpace(e.ID) == "" {
						t.Fatalf("decodeOMLXModelsStatus emitted empty ID: %+v", e)
					}
				}
			}
			legacy, lok := decodeOMLXLegacyModelsList(raw)
			if lok {
				for _, e := range legacy {
					if strings.TrimSpace(e.ID) == "" {
						t.Fatalf("decodeOMLXLegacyModelsList emitted empty ID: %+v", e)
					}
				}
			}
		})
	})

	t.Run("FloatPtrToUint64Bounds", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			kind := rapid.IntRange(0, 6).Draw(t, "kind")
			switch kind {
			case 0:
				if got := floatPtrToUint64(nil); got != 0 {
					t.Fatalf("nil -> %d, want 0", got)
				}
			case 1:
				v := math.NaN()
				if got := floatPtrToUint64(&v); got != 0 {
					t.Fatalf("NaN -> %d, want 0", got)
				}
			case 2:
				v := math.Inf(1)
				if got := floatPtrToUint64(&v); got != 0 {
					t.Fatalf("+Inf -> %d, want 0", got)
				}
			case 3:
				v := math.Inf(-1)
				if got := floatPtrToUint64(&v); got != 0 {
					t.Fatalf("-Inf -> %d, want 0", got)
				}
			case 4:
				v := -rapid.Float64Range(0, 1e12).Draw(t, "nonpos")
				if got := floatPtrToUint64(&v); got != 0 {
					t.Fatalf("%v -> %d, want 0", v, got)
				}
			case 5:
				v := rapid.Float64Range(float64(math.MaxUint64), 1e30).Draw(t, "huge")
				if got := floatPtrToUint64(&v); got != math.MaxUint64 {
					t.Fatalf("%v -> %d, want MaxUint64", v, got)
				}
			case 6:
				v := rapid.Float64Range(1, 1e15).Draw(t, "finite")
				if got := floatPtrToUint64(&v); got != uint64(v) {
					t.Fatalf("%v -> %d, want %d", v, got, uint64(v))
				}
			}
		})
	})

	t.Run("ToCatalogEntryLoadedPrecedence", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			hasLoaded := rapid.Bool().Draw(t, "hasLoaded")
			loadedVal := rapid.Bool().Draw(t, "loadedVal")
			hasIsLoaded := rapid.Bool().Draw(t, "hasIsLoaded")
			isLoadedVal := rapid.Bool().Draw(t, "isLoadedVal")
			statusTok := rapid.SampledFrom([]string{"", "loaded", "ready", "running", "idle", "unloaded", "loading", "stopped", "unknown"}).Draw(t, "statusTok")
			stateTok := rapid.SampledFrom([]string{"", "loaded", "ready", "running", "idle", "unloaded", "loading", "stopped", "unknown"}).Draw(t, "stateTok")
			defaultLoaded := rapid.Bool().Draw(t, "defaultLoaded")

			raw := rawOMLXCatalogEntry{
				ID:     "test-model",
				Status: propRandCaseVariant(t, statusTok, "st"),
				State:  propRandCaseVariant(t, stateTok, "sa"),
			}
			if hasLoaded {
				raw.Loaded = &loadedVal
			}
			if hasIsLoaded {
				raw.IsLoaded = &isLoadedVal
			}

			got := raw.toCatalogEntry(defaultLoaded)
			effTok := strings.ToLower(strings.TrimSpace(statusTok))
			if effTok == "" {
				effTok = strings.ToLower(strings.TrimSpace(stateTok))
			}
			want := defaultLoaded
			switch {
			case hasLoaded:
				want = loadedVal
			case hasIsLoaded:
				want = isLoadedVal
			case effTok == "loaded" || effTok == "ready" || effTok == "running":
				want = true
			case effTok == "idle" || effTok == "unloaded" || effTok == "loading" || effTok == "stopped":
				want = false
			}
			if got.Loaded != want {
				t.Fatalf("loaded precedence mismatch: got %v want %v (raw=%+v default=%v)", got.Loaded, want, raw, defaultLoaded)
			}
		})
	})

	t.Run("PoolUsedBytesMaxAndEffectiveMemoryContext", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			m1 := rapid.Float64Range(-1000, 1e12).Draw(t, "model_memory_used")
			m2 := rapid.Float64Range(-1000, 1e12).Draw(t, "memory_used")
			m3 := rapid.Float64Range(-1000, 1e12).Draw(t, "used_bytes")
			m4 := rapid.Float64Range(-1000, 1e12).Draw(t, "pressure_current_bytes")
			useDataKey := rapid.Bool().Draw(t, "useDataKey")

			items := []map[string]any{
				{"id": "  "},
				{"id": "model-a", "loaded": true},
				{"name": "model-b", "is_loaded": false},
			}
			doc := map[string]any{
				"model_memory_used": m1,
				"memory_used":       m2,
				"used_bytes":        m3,
				"memory_pressure":   map[string]any{"current_bytes": m4},
			}
			if useDataKey {
				doc["data"] = items
			} else {
				doc["models"] = items
			}
			encoded, err := json.Marshal(doc)
			if err != nil {
				t.Fatalf("marshal: %v", err)
			}
			entries, poolUsed, ok := decodeOMLXModelsStatus(encoded)
			if !ok {
				t.Fatalf("expected valid status decode")
			}
			if len(entries) != 2 || entries[0].ID != "model-a" || entries[1].ID != "model-b" {
				t.Fatalf("unexpected decoded entries: %+v", entries)
			}
			var wantMax uint64
			for _, v := range []float64{m1, m2, m3, m4} {
				vCopy := v
				if u := floatPtrToUint64(&vCopy); u > wantMax {
					wantMax = u
				}
			}
			if poolUsed != wantMax {
				t.Fatalf("poolUsedBytes=%d, want %d", poolUsed, wantMax)
			}

			// Verify effectiveMemoryBytes and effectiveContextTokens precedence.
			entry := omlxCatalogEntry{
				ActualSize:            rapid.Uint64Range(0, 1000).Draw(t, "actual"),
				ResidentEstimatedSize: rapid.Uint64Range(0, 1000).Draw(t, "resEst"),
				MemoryBytes:           rapid.Uint64Range(0, 1000).Draw(t, "mem"),
				EstimatedSize:         rapid.Uint64Range(0, 1000).Draw(t, "est"),
				DiskSize:              rapid.Uint64Range(0, 1000).Draw(t, "disk"),
				ContextLength:         rapid.Uint64Range(0, 262144).Draw(t, "ctxLen"),
				MaxModelLen:           rapid.Uint64Range(0, 262144).Draw(t, "maxModelLen"),
			}
			firstPos := func(vals ...uint64) uint64 {
				for _, v := range vals {
					if v > 0 {
						return v
					}
				}
				return 0
			}
			if got := entry.effectiveMemoryBytes(true); got != firstPos(entry.ActualSize, entry.ResidentEstimatedSize, entry.MemoryBytes, entry.EstimatedSize, entry.DiskSize) {
				t.Fatalf("effectiveMemoryBytes(true)=%d mismatch for %+v", got, entry)
			}
			if got := entry.effectiveMemoryBytes(false); got != firstPos(entry.EstimatedSize, entry.ResidentEstimatedSize, entry.MemoryBytes, entry.ActualSize, entry.DiskSize) {
				t.Fatalf("effectiveMemoryBytes(false)=%d mismatch for %+v", got, entry)
			}
			wantCtx := entry.ContextLength
			if wantCtx == 0 {
				wantCtx = entry.MaxModelLen
			}
			if got := entry.effectiveContextTokens(); got != wantCtx {
				t.Fatalf("effectiveContextTokens()=%d want %d", got, wantCtx)
			}
		})
	})
}

// Regression property test for commit 499eec1fe (bug class: omlx-serve-args-and-config-validation).
func TestPropertyOMLX499eec1feServeArgsAndConfigValidation(t *testing.T) {
	t.Parallel()
	controlledLongFlags := []string{
		"--mcp-config", "--host", "--bind", "--listen", "--port",
		"--base-path", "--api-key", "--no-hf-cache", "--model-dir",
		"--memory-guard", "--memory-guard-gb", "--max-concurrent-requests",
		"--hot-cache-max-size", "--paged-ssd-cache-max-size",
	}

	t.Run("ControlledFlagsRejectedInAnyCaseOrEqualsForm", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			flag := rapid.SampledFrom(controlledLongFlags).Draw(t, "flag")
			cased := propRandCaseVariant(t, flag, "flag")
			if rapid.Bool().Draw(t, "withEquals") {
				val := rapid.StringMatching(`[A-Za-z0-9/_.:-]{0,16}`).Draw(t, "val")
				cased = cased + "=" + val
			}
			cfg := OMLXConfig{
				ExtraArgs: []string{"--verbose", "  " + cased + "  "},
			}
			if err := cfg.Validate(); err == nil {
				t.Fatalf("expected Validate error for controlled ExtraArg %q", cased)
			}
		})
	})

	t.Run("ValidConfigServeArgsExactFlagPresence", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			basePath := rapid.SampledFrom([]string{"", "   ", "/tmp/omlx//state/.", "/var/lib/omlx"}).Draw(t, "basePath")
			apiKey := rapid.SampledFrom([]string{"", "   ", "secret-token-123", "  omlx-key  "}).Draw(t, "apiKey")
			noHFCache := rapid.Bool().Draw(t, "noHFCache")
			port := rapid.IntRange(0, 65535).Draw(t, "port")
			totalMem := rapid.SampledFrom([]uint64{0, 16 << 30, 24 << 30, 36 << 30, 64 << 30}).Draw(t, "totalMem")
			safeExtra := rapid.SliceOfN(rapid.SampledFrom([]string{"", "  ", "--verbose", "--log-level=debug", "--workers=1"}), 0, 3).Draw(t, "extra")

			cfg := OMLXConfig{
				Host:             rapid.SampledFrom([]string{"", "127.0.0.1", "localhost", "::1"}).Draw(t, "host"),
				Port:             port,
				BasePath:         basePath,
				APIKey:           apiKey,
				NoHFCache:        noHFCache,
				TotalMemoryBytes: totalMem,
				ExtraArgs:        safeExtra,
			}
			if err := cfg.Validate(); err != nil {
				t.Fatalf("unexpected Validate error for valid config: %v", err)
			}
			args, err := cfg.ServeArgs()
			if err != nil {
				t.Fatalf("ServeArgs failed after Validate succeeded: %v", err)
			}

			flagVal := func(name string) (string, bool) {
				for i := 0; i < len(args); i++ {
					if args[i] == name {
						if i+1 < len(args) {
							return args[i+1], true
						}
						return "", true
					}
				}
				return "", false
			}

			gotBP, hasBP := flagVal("--base-path")
			if trimmed := strings.TrimSpace(basePath); trimmed != "" {
				if !hasBP || gotBP != filepath.Clean(trimmed) {
					t.Fatalf("expected --base-path %q, got has=%v val=%q", filepath.Clean(trimmed), hasBP, gotBP)
				}
			} else if hasBP {
				t.Fatalf("unexpected --base-path when BasePath blank: %q", gotBP)
			}

			gotKey, hasKey := flagVal("--api-key")
			if resolved := cfg.resolvedAPIKey(); resolved != "" {
				if !hasKey || gotKey != resolved {
					t.Fatalf("expected --api-key %q, got has=%v val=%q", resolved, hasKey, gotKey)
				}
			} else if hasKey {
				t.Fatalf("unexpected --api-key when empty")
			}

			hasNoHF := slices.Contains(args, "--no-hf-cache")
			if hasNoHF != noHFCache {
				t.Fatalf("--no-hf-cache presence=%v want %v", hasNoHF, noHFCache)
			}
		})
	})
}

// Regression property test for commit 3f68fbe16 (bug class: omlx-config-validation).
func TestPropertyOMLX3f68fbe16ConfigValidation(t *testing.T) {
	t.Parallel()
	shellChars := []string{"\x00", "\r", "\n", ";", "|", "&", "$", "`", "<", ">"}
	blockedLong := []string{
		"--mcp-config", "--host", "--bind", "--listen", "--port",
		"--base-path", "--api-key", "--no-hf-cache", "--model-dir",
		"--memory-guard", "--memory-guard-gb", "--max-concurrent-requests",
		"--hot-cache-max-size", "--paged-ssd-cache-max-size",
	}
	blockedShort := []string{"-H", "-p"}

	t.Run("RejectsUnsafeBinaryPath", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			kind := rapid.IntRange(0, 2).Draw(t, "kind")
			var bin string
			switch kind {
			case 0:
				bad := rapid.SampledFrom(shellChars).Draw(t, "badChar")
				prefix := rapid.StringMatching(`[a-zA-Z0-9/_.-]{1,8}`).Draw(t, "prefix")
				suffix := rapid.StringMatching(`[a-zA-Z0-9/_.-]{1,8}`).Draw(t, "suffix")
				bin = prefix + bad + suffix
			case 1:
				rest := rapid.StringMatching(`[a-zA-Z0-9_.-]{0,12}`).Draw(t, "rest")
				bin = "-" + rest
			case 2:
				prefix := rapid.StringMatching(`[a-zA-Z0-9_-]{0,6}`).Draw(t, "prefix")
				suffix := rapid.StringMatching(`[a-zA-Z0-9_-]{0,6}`).Draw(t, "suffix")
				bin = filepath.Join(prefix, "..", suffix)
				if !strings.Contains(filepath.ToSlash(bin), "..") {
					bin = "a/../b"
				}
			}
			cfg := OMLXConfig{BinaryPath: bin}
			if err := cfg.Validate(); err == nil {
				t.Fatalf("expected Validate to reject unsafe BinaryPath %q", bin)
			}
		})
	})

	t.Run("RejectsUnsafeOrBlockedExtraArgs", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			kind := rapid.IntRange(0, 2).Draw(t, "kind")
			var arg string
			switch kind {
			case 0:
				bad := rapid.SampledFrom(shellChars).Draw(t, "badChar")
				arg = "--opt" + bad + "val"
			case 1:
				flag := propRandCaseVariant(t, rapid.SampledFrom(blockedLong).Draw(t, "long"), "long")
				if rapid.Bool().Draw(t, "eq") {
					flag += "=" + rapid.StringMatching(`[a-zA-Z0-9._-]{0,8}`).Draw(t, "v")
				}
				arg = flag
			case 2:
				flag := rapid.SampledFrom(blockedShort).Draw(t, "short")
				if rapid.Bool().Draw(t, "eq") {
					flag += "=" + rapid.StringMatching(`[a-zA-Z0-9._-]{0,8}`).Draw(t, "v")
				}
				arg = flag
			}
			cfg := OMLXConfig{ExtraArgs: []string{arg}}
			if err := cfg.Validate(); err == nil {
				t.Fatalf("expected Validate to reject ExtraArg %q", arg)
			}
		})
	})
}

// Regression property test for commit 499eec1fe (bug class: omlx-unload-idempotency-and-settings-contracts).
func TestPropertyOMLX499eec1feUnloadIdempotencyAndSettingsContracts(t *testing.T) {
	t.Parallel()
	t.Run("AlreadyUnloadedBody", func(t *testing.T) {
		phrases := []string{"not loaded", "not currently loaded", "already unloaded", "no loaded model"}
		rapid.Check(t, func(t *rapid.T) {
			// Blank bytes always return false.
			ws := propRandASCIIWhitespace(t, "blank")
			if isOMLXAlreadyUnloadedBody([]byte(ws)) {
				t.Fatalf("blank body %q returned true", ws)
			}

			phrase := rapid.SampledFrom(phrases).Draw(t, "phrase")
			prefix := rapid.StringMatching(`[a-z0-9 :{}"]{0,12}`).Draw(t, "prefix")
			suffix := rapid.StringMatching(`[a-z0-9 :{}"]{0,12}`).Draw(t, "suffix")
			body := propRandASCIIWhitespace(t, "l") + prefix + propRandCaseVariant(t, phrase, "p") + suffix + propRandASCIIWhitespace(t, "r")
			if !isOMLXAlreadyUnloadedBody([]byte(body)) {
				t.Fatalf("expected true for already-unloaded body %q", body)
			}

			// Arbitrary text invariance under ASCII case and surrounding whitespace.
			arb := rapid.StringOf(rapid.RuneFrom([]rune("abcdefghijklmnopqrstuvwxyz0123456789 _-:\"{}"))).Draw(t, "arb")
			baseRes := isOMLXAlreadyUnloadedBody([]byte(arb))
			varRes := isOMLXAlreadyUnloadedBody([]byte(propRandASCIIWhitespace(t, "al") + propRandCaseVariant(t, arb, "a") + propRandASCIIWhitespace(t, "ar")))
			if baseRes != varRes {
				t.Fatalf("case/whitespace invariance broken for %q: %v vs %v", arb, baseRes, varRes)
			}
		})
	})

	t.Run("IgnorableSettingsStatus", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			code := rapid.IntRange(100, 599).Draw(t, "statusCode")
			wrapDepth := rapid.IntRange(0, 2).Draw(t, "wrapDepth")
			var err error = &omlxHTTPStatusError{op: "settings", statusCode: code}
			for range wrapDepth {
				err = fmt.Errorf("wrapped: %w", err)
			}
			want := code == http.StatusUnauthorized || code == http.StatusForbidden ||
				code == http.StatusNotFound || code == http.StatusUnprocessableEntity
			if got := isOMLXIgnorableSettingsStatus(err); got != want {
				t.Fatalf("status=%d: got %v, want %v", code, got, want)
			}
			if isOMLXIgnorableSettingsStatus(nil) || isOMLXIgnorableSettingsStatus(errors.New("other error")) {
				t.Fatalf("non-status error reported as ignorable")
			}
		})
	})

	t.Run("PinLightweightAuxAndIdleTTLContracts", func(t *testing.T) {
		var (
			reqCount atomic.Int64
			mu       sync.Mutex
			lastBody map[string]any
		)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			reqCount.Add(1)
			raw, _ := io.ReadAll(r.Body)
			var payload map[string]any
			_ = json.Unmarshal(raw, &payload)
			mu.Lock()
			lastBody = payload
			mu.Unlock()
			w.WriteHeader(http.StatusOK)
		}))
		defer srv.Close()

		backend, err := NewOMLXBackend(OMLXConfig{
			BaseURL:    srv.URL,
			APIKey:     "test-key",
			HTTPClient: srv.Client(),
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}

		rapid.Check(t, func(t *rapid.T) {
			oversized := rapid.Uint64Range(omlxMaxPinnedAuxModelBytes+1, uint64(64)<<30).Draw(t, "oversizedBytes")
			before := reqCount.Load()
			if err := backend.PinLightweightAuxiliaryModel(context.Background(), "bge-large", oversized); err != nil {
				t.Fatalf("PinLightweightAuxiliaryModel oversized failed: %v", err)
			}
			if after := reqCount.Load(); after != before {
				t.Fatalf("PinLightweightAuxiliaryModel sent %d HTTP requests for sizeBytes=%d (> 2GiB)", after-before, oversized)
			}

			ttlSecs := rapid.IntRange(-3600, 86400).Draw(t, "ttlSecs")
			ttl := time.Duration(ttlSecs)*time.Second + time.Duration(rapid.IntRange(0, 999).Draw(t, "ms"))*time.Millisecond
			if err := backend.ConfigureModelIdleTTL(context.Background(), "qwen3.5-9b", ttl); err != nil {
				t.Fatalf("ConfigureModelIdleTTL failed: %v", err)
			}
			mu.Lock()
			payload := lastBody
			mu.Unlock()
			if _, hasLegacy := payload["idle_ttl"]; hasLegacy {
				t.Fatalf("ConfigureModelIdleTTL sent forbidden legacy idle_ttl key: %+v", payload)
			}
			rawTTL, ok := payload["ttl_seconds"]
			if !ok {
				t.Fatalf("ConfigureModelIdleTTL omitted ttl_seconds: %+v", payload)
			}
			wantTTL := max(0, int(ttl.Seconds()))
			gotFloat, ok := rawTTL.(float64)
			if !ok || gotFloat != float64(wantTTL) {
				t.Fatalf("ttl_seconds=%v (type %T), want %d", rawTTL, rawTTL, wantTTL)
			}
		})
	})

	t.Run("RuntimeDescriptorSameContentEquivalence", func(t *testing.T) {
		drawDesc := func(t *rapid.T, prefix string) OMLXRuntimeDescriptor {
			return OMLXRuntimeDescriptor{
				Version:        rapid.IntRange(0, 3).Draw(t, prefix+"_v"),
				BaseURL:        rapid.StringMatching(`[a-z0-9:/.-]{0,16}`).Draw(t, prefix+"_url"),
				APIKey:         rapid.StringMatching(`[a-z0-9-]{0,12}`).Draw(t, prefix+"_key"),
				APIKeyFile:     rapid.StringMatching(`[a-z0-9/.-]{0,12}`).Draw(t, prefix+"_keyfile"),
				ChatModel:      rapid.StringMatching(`[a-z0-9._-]{0,12}`).Draw(t, prefix+"_chat"),
				EmbeddingModel: rapid.StringMatching(`[a-z0-9._-]{0,12}`).Draw(t, prefix+"_emb"),
				RerankModel:    rapid.StringMatching(`[a-z0-9._-]{0,12}`).Draw(t, prefix+"_rerank"),
				DecisionModel:  rapid.StringMatching(`[a-z0-9._-]{0,12}`).Draw(t, prefix+"_dec"),
				UpdatedAt:      rapid.StringMatching(`[0-9TZ:-]{0,20}`).Draw(t, prefix+"_upd"),
			}
		}

		rapid.Check(t, func(t *rapid.T) {
			a := drawDesc(t, "a")
			b := drawDesc(t, "b")

			// Reflexive.
			if !a.sameContent(a) {
				t.Fatalf("sameContent not reflexive for %+v", a)
			}
			// Symmetric.
			if a.sameContent(b) != b.sameContent(a) {
				t.Fatalf("sameContent not symmetric")
			}
			// Ignores UpdatedAt and transitive over UpdatedAt changes.
			a2 := a
			a2.UpdatedAt = a.UpdatedAt + "-diff"
			a3 := a2
			a3.UpdatedAt = "2026-12-07T00:00:00Z"
			if !a.sameContent(a2) || !a2.sameContent(a3) || !a.sameContent(a3) {
				t.Fatalf("sameContent did not ignore UpdatedAt or failed transitivity")
			}

			// Mutating any other field breaks equality.
			fieldIdx := rapid.IntRange(0, 7).Draw(t, "fieldIdx")
			mutated := a
			switch fieldIdx {
			case 0:
				mutated.Version++
			case 1:
				mutated.BaseURL += "x"
			case 2:
				mutated.APIKey += "x"
			case 3:
				mutated.APIKeyFile += "x"
			case 4:
				mutated.ChatModel += "x"
			case 5:
				mutated.EmbeddingModel += "x"
			case 6:
				mutated.RerankModel += "x"
			case 7:
				mutated.DecisionModel += "x"
			}
			if a.sameContent(mutated) {
				t.Fatalf("sameContent failed to detect mutation of field %d", fieldIdx)
			}
		})
	})
}

// Regression property test for commit 499eec1fe (bug class: omlx-telemetry-stats-and-activity-decoding).
func TestPropertyOMLX499eec1feTelemetryStatsAndActivityDecoding(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)

	t.Run("ArbitraryBytesNeverPanicAndFloatSanitizers", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			raw := rapid.SliceOfN(rapid.Byte(), 0, 512).Draw(t, "raw")
			if stats, err := decodeOMLXStats(raw, now); err == nil {
				if stats.CustomKernelsAvailable < 0 || stats.CustomKernelsAvailable > stats.CustomKernelsTotal {
					t.Fatalf("kernel counts out of bounds: %d/%d", stats.CustomKernelsAvailable, stats.CustomKernelsTotal)
				}
				if utf8.RuneCountInString(stats.Version) > 64 {
					t.Fatalf("version rune length > 64: %q", stats.Version)
				}
				if math.IsNaN(stats.CacheEfficiency) || math.IsInf(stats.CacheEfficiency, 0) || stats.CacheEfficiency < 0 || stats.CacheEfficiency > 1 {
					t.Fatalf("cache efficiency invalid: %v", stats.CacheEfficiency)
				}
				if math.IsNaN(stats.AvgPrefillTPS) || math.IsInf(stats.AvgPrefillTPS, 0) || stats.AvgPrefillTPS < 0 {
					t.Fatalf("avg prefill TPS invalid: %v", stats.AvgPrefillTPS)
				}
				if math.IsNaN(stats.AvgGenerationTPS) || math.IsInf(stats.AvgGenerationTPS, 0) || stats.AvgGenerationTPS < 0 {
					t.Fatalf("avg gen TPS invalid: %v", stats.AvgGenerationTPS)
				}
			}
			if act, err := decodeOMLXActivity(raw, now); err == nil {
				sum := act.WaitingRequests + act.PrefillingRequests + act.GeneratingRequests
				if act.ActiveRequests < max(sum, 0) {
					t.Fatalf("ActiveRequests=%d < sum=%d", act.ActiveRequests, sum)
				}
				if math.IsNaN(act.OldestActiveSeconds) || math.IsInf(act.OldestActiveSeconds, 0) || act.OldestActiveSeconds < 0 {
					t.Fatalf("OldestActiveSeconds invalid: %v", act.OldestActiveSeconds)
				}
				if utf8.RuneCountInString(act.MemoryPressureLevel) > 32 || act.MemoryPressureLevel != strings.ToLower(act.MemoryPressureLevel) {
					t.Fatalf("MemoryPressureLevel invalid: %q", act.MemoryPressureLevel)
				}
			}

			// Direct NaN/Inf/negative float sanitization checks.
			for _, bad := range []float64{math.NaN(), math.Inf(1), math.Inf(-1), -0.001, -1e9} {
				if got := sanitizeNonNegativeFloat(bad); got != 0 {
					t.Fatalf("sanitizeNonNegativeFloat(%v)=%v want 0", bad, got)
				}
				if got := clampUnitFloat(bad); got != 0 {
					t.Fatalf("clampUnitFloat(%v)=%v want 0", bad, got)
				}
			}
		})
	})

	t.Run("StructuredStatsKernelsVersionAndLoadedModels", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			version := rapid.StringMatching(`[A-Za-z0-9._ -]{0,100}`).Draw(t, "version")
			numKernels := rapid.IntRange(0, 8).Draw(t, "numKernels")
			kernels := make(map[string]map[string]any, numKernels)
			wantAvail := 0
			for i := range numKernels {
				avail := rapid.Bool().Draw(t, "k_avail_"+strconv.Itoa(i))
				if avail {
					wantAvail++
				}
				kernels["k"+strconv.Itoa(i)] = map[string]any{"available": avail}
			}
			loadedAsArray := rapid.Bool().Draw(t, "loadedAsArray")
			loadedCount := rapid.IntRange(0, 6).Draw(t, "loadedCount")

			doc := map[string]any{
				"version":            version,
				"cache_efficiency":   rapid.Float64Range(-10, 200).Draw(t, "cacheEff"),
				"avg_prefill_tps":    rapid.Float64Range(-50, 500).Draw(t, "prefillTPS"),
				"avg_generation_tps": rapid.Float64Range(-50, 500).Draw(t, "genTPS"),
				"custom_kernels":     kernels,
			}
			if loadedAsArray {
				arr := make([]string, loadedCount)
				for i := range loadedCount {
					arr[i] = "m-" + strconv.Itoa(i)
				}
				doc["loaded_models"] = arr
			} else {
				doc["loaded_models"] = loadedCount
			}
			encoded, err := json.Marshal(doc)
			if err != nil {
				t.Fatalf("marshal: %v", err)
			}
			snap, err := decodeOMLXStats(encoded, now)
			if err != nil {
				t.Fatalf("decodeOMLXStats: %v", err)
			}
			if snap.CustomKernelsTotal != numKernels || snap.CustomKernelsAvailable != wantAvail {
				t.Fatalf("kernels=%d/%d want %d/%d", snap.CustomKernelsAvailable, snap.CustomKernelsTotal, wantAvail, numKernels)
			}
			if snap.LoadedModelCount != loadedCount {
				t.Fatalf("LoadedModelCount=%d want %d (array=%v)", snap.LoadedModelCount, loadedCount, loadedAsArray)
			}
			if utf8.RuneCountInString(snap.Version) > 64 {
				t.Fatalf("Version not clipped to 64: %q", snap.Version)
			}
		})
	})

	t.Run("MergeStatusIntoStatsPreservesNonZeroAndCopiesPointers", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			dstNKSet := rapid.Bool().Draw(t, "dstNKSet")
			dstNKVal := rapid.Bool().Draw(t, "dstNKVal")
			srcNKSet := rapid.Bool().Draw(t, "srcNKSet")
			srcNKVal := rapid.Bool().Draw(t, "srcNKVal")
			dstANESet := rapid.Bool().Draw(t, "dstANESet")
			dstANEVal := rapid.Bool().Draw(t, "dstANEVal")
			srcANESet := rapid.Bool().Draw(t, "srcANESet")
			srcANEVal := rapid.Bool().Draw(t, "srcANEVal")

			dst := OMLXStatsSnapshot{
				Version:                rapid.SampledFrom([]string{"", "0.8.5"}).Draw(t, "dstVer"),
				LoadedModelCount:       rapid.IntRange(0, 3).Draw(t, "dstLoaded"),
				CacheEfficiency:        rapid.SampledFrom([]float64{0, 0.75}).Draw(t, "dstCache"),
				AvgPrefillTPS:          rapid.SampledFrom([]float64{0, 120.5}).Draw(t, "dstPrefill"),
				AvgGenerationTPS:       rapid.SampledFrom([]float64{0, 45.2}).Draw(t, "dstGen"),
				CustomKernelsTotal:     rapid.IntRange(0, 4).Draw(t, "dstKTot"),
				CustomKernelsAvailable: rapid.IntRange(0, 2).Draw(t, "dstKAvail"),
			}
			if dstNKSet {
				v := dstNKVal
				dst.NativeKernelActive = &v
			}
			if dstANESet {
				v := dstANEVal
				dst.ANEPrefillAvailable = &v
			}

			src := OMLXStatsSnapshot{
				Version:                rapid.SampledFrom([]string{"", "0.8.6"}).Draw(t, "srcVer"),
				LoadedModelCount:       rapid.IntRange(0, 5).Draw(t, "srcLoaded"),
				CacheEfficiency:        rapid.SampledFrom([]float64{0, 0.9}).Draw(t, "srcCache"),
				AvgPrefillTPS:          rapid.SampledFrom([]float64{0, 200.0}).Draw(t, "srcPrefill"),
				AvgGenerationTPS:       rapid.SampledFrom([]float64{0, 80.0}).Draw(t, "srcGen"),
				CustomKernelsTotal:     rapid.IntRange(0, 6).Draw(t, "srcKTot"),
				CustomKernelsAvailable: rapid.IntRange(0, 4).Draw(t, "srcKAvail"),
			}
			if srcNKSet {
				v := srcNKVal
				src.NativeKernelActive = &v
			}
			if srcANESet {
				v := srcANEVal
				src.ANEPrefillAvailable = &v
			}

			before := dst
			mergeOMLXStatusIntoStats(&dst, src)

			if before.Version != "" && dst.Version != before.Version {
				t.Fatalf("overwrote non-empty Version: %q -> %q", before.Version, dst.Version)
			}
			if before.Version == "" && src.Version != "" && dst.Version != src.Version {
				t.Fatalf("did not fill empty Version")
			}
			if before.LoadedModelCount != 0 && dst.LoadedModelCount != before.LoadedModelCount {
				t.Fatalf("overwrote non-zero LoadedModelCount")
			}
			if before.CacheEfficiency != 0 && dst.CacheEfficiency != before.CacheEfficiency {
				t.Fatalf("overwrote non-zero CacheEfficiency")
			}
			if before.AvgPrefillTPS != 0 && dst.AvgPrefillTPS != before.AvgPrefillTPS {
				t.Fatalf("overwrote non-zero AvgPrefillTPS")
			}
			if before.AvgGenerationTPS != 0 && dst.AvgGenerationTPS != before.AvgGenerationTPS {
				t.Fatalf("overwrote non-zero AvgGenerationTPS")
			}
			if before.CustomKernelsTotal != 0 && (dst.CustomKernelsTotal != before.CustomKernelsTotal || dst.CustomKernelsAvailable != before.CustomKernelsAvailable) {
				t.Fatalf("overwrote non-zero CustomKernels")
			}
			if before.NativeKernelActive != nil {
				if dst.NativeKernelActive == nil || *dst.NativeKernelActive != dstNKVal {
					t.Fatalf("overwrote non-nil NativeKernelActive")
				}
			} else if src.NativeKernelActive != nil {
				if dst.NativeKernelActive == nil || *dst.NativeKernelActive != *src.NativeKernelActive {
					t.Fatalf("did not fill nil NativeKernelActive")
				}
				if dst.NativeKernelActive == src.NativeKernelActive {
					t.Fatalf("NativeKernelActive pointer aliased src")
				}
			}
			if before.ANEPrefillAvailable != nil {
				if dst.ANEPrefillAvailable == nil || *dst.ANEPrefillAvailable != dstANEVal {
					t.Fatalf("overwrote non-nil ANEPrefillAvailable")
				}
			} else if src.ANEPrefillAvailable != nil {
				if dst.ANEPrefillAvailable == nil || *dst.ANEPrefillAvailable != *src.ANEPrefillAvailable {
					t.Fatalf("did not fill nil ANEPrefillAvailable")
				}
				if dst.ANEPrefillAvailable == src.ANEPrefillAvailable {
					t.Fatalf("ANEPrefillAvailable pointer aliased src")
				}
			}
		})
	})

	t.Run("StructuredActivityLastAgePrecedenceAndMemoryPressure", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			lastAge := rapid.Float64Range(0, 10).Draw(t, "lastAge")
			elapsed := rapid.Float64Range(50, 500).Draw(t, "elapsed")
			durationS := rapid.Float64Range(50, 500).Draw(t, "durationS")
			memUsed := rapid.Float64Range(-100, 1e10).Draw(t, "memUsed")
			pressureCur := rapid.Float64Range(1, 1e10).Draw(t, "pressureCur")
			pressureLvl := rapid.StringMatching(`[A-Za-z0-9_-]{1,50}`).Draw(t, "pressureLvl")
			nWait := rapid.IntRange(0, 3).Draw(t, "nWait")
			nPre := rapid.IntRange(0, 3).Draw(t, "nPre")
			nGen := rapid.IntRange(1, 3).Draw(t, "nGen")

			makeItems := func(n int) []map[string]any {
				items := make([]map[string]any, n)
				for i := range n {
					items[i] = map[string]any{
						"last_activity_age_seconds": lastAge,
						"elapsed_seconds":           elapsed,
						"duration_s":                durationS,
						"generated_tokens":          10,
					}
				}
				return items
			}
			doc := map[string]any{
				"active_models": map[string]any{
					"models": []map[string]any{
						{
							"id":         "qwen3.5-9b",
							"waiting":    makeItems(nWait),
							"prefilling": makeItems(nPre),
							"generating": makeItems(nGen),
						},
					},
					"model_memory_used": memUsed,
					"memory_pressure": map[string]any{
						"current_bytes":  pressureCur,
						"pressure_level": "  " + pressureLvl + "  ",
					},
				},
			}
			encoded, err := json.Marshal(doc)
			if err != nil {
				t.Fatalf("marshal: %v", err)
			}
			act, err := decodeOMLXActivity(encoded, now)
			if err != nil {
				t.Fatalf("decodeOMLXActivity: %v", err)
			}
			sum := act.WaitingRequests + act.PrefillingRequests + act.GeneratingRequests
			if act.ActiveRequests < max(sum, 0) {
				t.Fatalf("ActiveRequests=%d < sum=%d", act.ActiveRequests, sum)
			}
			// last_activity_age_seconds must take precedence over larger elapsed_seconds/duration_s.
			if math.Abs(act.OldestActiveSeconds-lastAge) > 1e-9 {
				t.Fatalf("OldestActiveSeconds=%v, want last_activity_age_seconds=%v (elapsed=%v duration_s=%v)",
					act.OldestActiveSeconds, lastAge, elapsed, durationS)
			}
			if act.ModelMemoryUsed < uint64(pressureCur) {
				t.Fatalf("ModelMemoryUsed=%d < MemoryPressure.CurrentBytes=%d", act.ModelMemoryUsed, uint64(pressureCur))
			}
			if utf8.RuneCountInString(act.MemoryPressureLevel) > 32 {
				t.Fatalf("MemoryPressureLevel not clipped to 32: %q", act.MemoryPressureLevel)
			}
			if act.MemoryPressureLevel != strings.ToLower(act.MemoryPressureLevel) {
				t.Fatalf("MemoryPressureLevel not lowercased: %q", act.MemoryPressureLevel)
			}
		})
	})
}

// Regression property test for commit 3f68fbe16 (bug class: omlx-telemetry-loopback-http-hardening).
func TestPropertyOMLX3f68fbe16TelemetryLoopbackHTTPHardening(t *testing.T) {
	t.Parallel()
	t.Run("DialDirectLoopbackRejectsNonLoopbackAndMalformed", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			timeout := time.Duration(rapid.IntRange(-5, 500).Draw(t, "timeoutMs")) * time.Millisecond
			dial := dialDirectLoopbackWithTimeout(timeout)

			badTarget := rapid.OneOf(
				rapid.SampledFrom([]string{
					"", "localhost", "127.0.0.1", "example.com:80", "169.254.169.254:80",
					"10.0.0.1:8000", "192.168.1.1:8000", "8.8.8.8:443", "[::]:8000",
					"[2606:4700::1]:443", "0.0.0.0:8000", "bad::addr:80",
				}),
				rapid.Custom(func(t *rapid.T) string {
					// Generate random non-loopback IPv4 (first octet != 127).
					a := rapid.IntRange(1, 254).Filter(func(v int) bool { return v != 127 }).Draw(t, "a")
					b := rapid.IntRange(0, 255).Draw(t, "b")
					c := rapid.IntRange(0, 255).Draw(t, "c")
					d := rapid.IntRange(0, 255).Draw(t, "d")
					port := rapid.IntRange(1, 65535).Draw(t, "port")
					return fmt.Sprintf("%d.%d.%d.%d:%d", a, b, c, d, port)
				}),
			).Draw(t, "badTarget")

			conn, err := dial(context.Background(), "tcp", badTarget)
			if err == nil {
				_ = conn.Close()
				t.Fatalf("dialDirectLoopbackWithTimeout accepted non-loopback/invalid target %q", badTarget)
			}
		})
	})

	t.Run("WrapDirectLoopbackHTTPClientHardensRedirectsAndProxy", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			timeout := time.Duration(rapid.IntRange(10, 5000).Draw(t, "timeoutMs")) * time.Millisecond
			clientKind := rapid.IntRange(0, 2).Draw(t, "clientKind")
			var base *http.Client
			var origTr *http.Transport
			switch clientKind {
			case 0:
				base = nil
			case 1:
				base = &http.Client{
					Timeout: 30 * time.Second,
					CheckRedirect: func(*http.Request, []*http.Request) error {
						return nil
					},
				}
			case 2:
				origTr = &http.Transport{
					Proxy: http.ProxyURL(&url.URL{Scheme: "http", Host: "proxy.invalid:8080"}),
				}
				base = &http.Client{
					Timeout:   30 * time.Second,
					Transport: origTr,
					CheckRedirect: func(*http.Request, []*http.Request) error {
						return nil
					},
				}
			}

			wrapped := wrapDirectLoopbackHTTPClient(base, timeout)
			if wrapped == nil {
				t.Fatalf("wrapDirectLoopbackHTTPClient returned nil")
				return
			}
			if wrapped.CheckRedirect == nil {
				t.Fatalf("CheckRedirect is nil")
				return
			}
			if err := wrapped.CheckRedirect(nil, nil); !errors.Is(err, http.ErrUseLastResponse) {
				t.Fatalf("CheckRedirect returned %v, want http.ErrUseLastResponse", err)
			}
			tr, ok := wrapped.Transport.(*http.Transport)
			if !ok || tr == nil {
				t.Fatalf("expected *http.Transport, got %T", wrapped.Transport)
				return
			}
			if tr.Proxy != nil {
				t.Fatalf("wrapped transport kept non-nil Proxy")
			}
			if tr.DialContext == nil {
				t.Fatalf("wrapped transport has nil DialContext")
			}
			if origTr != nil && origTr.Proxy == nil {
				t.Fatalf("wrapDirectLoopbackHTTPClient mutated caller transport")
			}
		})
	})
}

type propFailOnRoundTrip struct {
	called *atomic.Int64
}

func (f propFailOnRoundTrip) RoundTrip(*http.Request) (*http.Response, error) {
	f.called.Add(1)
	return nil, errors.New("unexpected network I/O")
}

// Regression property test for commit 499eec1fe (bug class: omlx-discovery-loopback-and-binary-sanitization).
func TestPropertyOMLX499eec1feDiscoveryLoopbackAndBinarySanitization(t *testing.T) {
	t.Parallel()
	t.Run("DiscoverRejectsNonLoopbackOrPortlessExplicitURLWithoutNetworkIO", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			envKey := rapid.SampledFrom([]string{OMLXBaseURLEnvKey, OMLXLegacyBaseURLEnvKey}).Draw(t, "envKey")
			badURL := rapid.SampledFrom([]string{
				"http://example.com:8000",
				"https://127.0.0.1:8000",
				"http://127.0.0.1",
				"http://localhost",
				"http://10.0.0.2:8000",
				"http://169.254.169.254:80",
				"http://user:pass@127.0.0.1:8000",
				"http://127.0.0.1:8000?foo=bar",
				"http://127.0.0.1:8000#frag",
				"http://127.0.0.1:0",
				"http://127.0.0.1:70000",
				"http://127.0.0.1:8000\\bad",
				"ftp://127.0.0.1:8000",
			}).Draw(t, "badURL")

			var calls atomic.Int64
			client := &http.Client{Transport: propFailOnRoundTrip{called: &calls}}
			_, err := DiscoverOrCreateOMLXBackend(context.Background(), OMLXDiscoveryOptions{
				Environment: map[string]string{envKey: badURL},
				HTTPClient:  client,
			})
			if err == nil {
				t.Fatalf("DiscoverOrCreateOMLXBackend accepted invalid explicit %s=%q", envKey, badURL)
			}
			if calls.Load() != 0 {
				t.Fatalf("DiscoverOrCreateOMLXBackend performed %d network calls for invalid URL %q", calls.Load(), badURL)
			}
		})
	})

	t.Run("ResolveSingleExecutableSanitization", func(t *testing.T) {
		binDir := t.TempDir()
		shellChars := []string{"\x00", "\r", "\n", ";", "|", "&", "$", "`", "<", ">"}
		rapid.Check(t, func(t *rapid.T) {
			kind := rapid.IntRange(0, 2).Draw(t, "kind")
			var cand string
			switch kind {
			case 0:
				bad := rapid.SampledFrom(shellChars).Draw(t, "badChar")
				cand = "omlx" + bad + "bin"
			case 1:
				cand = rapid.SampledFrom([]string{"../omlx", "a/../omlx", "/tmp/../bin/omlx", ".."}).Draw(t, "traversal")
			case 2:
				cand = "-" + rapid.StringMatching(`[a-zA-Z0-9_-]{0,10}`).Draw(t, "dash")
			}
			if got := resolveSingleExecutable(cand, binDir); got != "" {
				t.Fatalf("resolveSingleExecutable(%q) = %q, want empty", cand, got)
			}
		})
	})

	t.Run("ParseOMLXPositiveUint64", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			raw := rapid.OneOf(
				rapid.Just(""),
				rapid.Just("   "),
				rapid.Just("0"),
				rapid.Custom(func(t *rapid.T) string {
					return "-" + strconv.FormatUint(rapid.Uint64Range(1, 1<<30).Draw(t, "neg"), 10)
				}),
				rapid.Custom(func(t *rapid.T) string {
					return propRandASCIIWhitespace(t, "pl") + strconv.FormatUint(rapid.Uint64Range(1, math.MaxUint64).Draw(t, "pos"), 10) + propRandASCIIWhitespace(t, "pr")
				}),
				rapid.Just("18446744073709551616"), // MaxUint64 + 1 overflow
				rapid.StringOf(rapid.RuneFrom([]rune("abc0123456789+- ."))),
			).Draw(t, "raw")

			got := parseOMLXPositiveUint64(raw)
			trimmed := strings.TrimSpace(raw)
			parsed, err := strconv.ParseUint(trimmed, 10, 64)
			if err == nil && parsed > 0 {
				if got != parsed {
					t.Fatalf("parseOMLXPositiveUint64(%q)=%d want %d", raw, got, parsed)
				}
			} else if got != 0 {
				t.Fatalf("parseOMLXPositiveUint64(%q)=%d want 0", raw, got)
			}
		})
	})

	t.Run("OMLXEnvValuePrecedence", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			key := "LINGER_OMLX_TEST_KEY"
			altKey := "linger_omlx_test_key"
			exactVal := rapid.StringMatching(`[a-z0-9]{1,8}`).Draw(t, "exactVal")
			altVal := rapid.StringMatching(`[a-z0-9]{1,8}`).Draw(t, "altVal")

			envBoth := map[string]string{key: exactVal, altKey: altVal}
			if got := omlxEnvValue(envBoth, key); got != exactVal {
				t.Fatalf("exact key did not win: got %q want %q", got, exactVal)
			}
			envAlt := map[string]string{altKey: altVal, "OTHER_KEY": "ignored"}
			if got := omlxEnvValue(envAlt, key); got != altVal {
				t.Fatalf("case-insensitive fallback failed: got %q want %q", got, altVal)
			}
			if got := omlxEnvValue(map[string]string{"OTHER": "v"}, key); got != "" {
				t.Fatalf("missing key returned %q, want empty", got)
			}
		})
	})
}

// Regression property test for commit 499eec1fe (bug class: omlx-hybrid-gdn-detection-and-profile-payloads).
func TestPropertyOMLX499eec1feHybridGDNAndProfilePayloads(t *testing.T) {
	t.Parallel()
	t.Run("HybridGDNAndQwen35Detection", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			modelID := rapid.OneOf(
				rapid.SampledFrom([]string{
					"mlx-community/Qwen3.5-9B-4bit",
					"org/qwen3_5-coder",
					"org/qwen35-mini",
					"org/qwen-3.5-vl",
					"org/Qwen3.6-4B",
					"org/qwen3_6-preview",
					"org/qwen36-mini",
					"org/custom-gdn-model",
					"org/llama-3.3-8b",
					"org/gemma-3-4b",
					"",
				}),
				rapid.StringOf(rapid.RuneFrom([]rune("abcdefghijklmnopqrstuvwxyz0123456789._-/ "))),
			).Draw(t, "modelID")
			cfgType := rapid.OneOf(
				rapid.SampledFrom([]string{"", "qwen3_5", "qwen3.5", "qwen35", "llama", "qwen2"}),
				rapid.StringOf(rapid.RuneFrom([]rune("abcdefghijklmnopqrstuvwxyz0123456789._- "))),
			).Draw(t, "cfgType")

			q35 := IsQwen35Model(modelID, cfgType)
			q35Var := IsQwen35Model(
				propRandASCIIWhitespace(t, "ml")+propRandCaseVariant(t, modelID, "m")+propRandASCIIWhitespace(t, "mr"),
				propRandASCIIWhitespace(t, "cl")+propRandCaseVariant(t, cfgType, "c")+propRandASCIIWhitespace(t, "cr"),
			)
			if q35 != q35Var {
				t.Fatalf("IsQwen35Model case/whitespace mismatch for (%q, %q): %v vs %v", modelID, cfgType, q35, q35Var)
			}

			gdn := IsOMLXHybridGDNModel(modelID)
			gdnVar := IsOMLXHybridGDNModel(propRandASCIIWhitespace(t, "gl") + propRandCaseVariant(t, modelID, "g") + propRandASCIIWhitespace(t, "gr"))
			if gdn != gdnVar {
				t.Fatalf("IsOMLXHybridGDNModel case/whitespace mismatch for %q: %v vs %v", modelID, gdn, gdnVar)
			}
			if IsQwen35Model(modelID, "") && !gdn {
				t.Fatalf("IsQwen35Model(%q, \"\") is true but IsOMLXHybridGDNModel is false", modelID)
			}
		})
	})

	t.Run("FastAndThinkProfilePayloads", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			profile := OMLXFamilyProfile{
				Family:        rapid.SampledFrom([]string{"qwen", "openai", "gemma", "deepseek", "other"}).Draw(t, "family"),
				FastSampling:  OMLXSamplingDefaults{Temperature: rapid.Float64Range(0, 2).Draw(t, "fastTemp"), TopP: rapid.Float64Range(0.01, 1).Draw(t, "fastTopP")},
				ThinkSampling: OMLXSamplingDefaults{Temperature: rapid.Float64Range(0, 2).Draw(t, "thinkTemp"), TopP: rapid.Float64Range(0.01, 1).Draw(t, "thinkTopP")},
			}
			fast := OMLXFastPathProfileRequest(profile)
			think := OMLXThinkPathProfileRequest(profile)

			if strings.TrimSpace(fast.Name) == "" || strings.TrimSpace(fast.DisplayName) == "" || !fast.ExposeAsModel {
				t.Fatalf("invalid fast profile request: %+v", fast)
			}
			if strings.TrimSpace(think.Name) == "" || strings.TrimSpace(think.DisplayName) == "" || !think.ExposeAsModel {
				t.Fatalf("invalid think profile request: %+v", think)
			}
			if fast.Settings["enable_thinking"] != false {
				t.Fatalf("fast enable_thinking=%v, want false", fast.Settings["enable_thinking"])
			}
			if think.Settings["enable_thinking"] != true {
				t.Fatalf("think enable_thinking=%v, want true", think.Settings["enable_thinking"])
			}
			if fast.Settings["temperature"] != profile.FastSampling.Temperature || fast.Settings["top_p"] != profile.FastSampling.TopP {
				t.Fatalf("fast sampling mismatch: %+v vs %+v", fast.Settings, profile.FastSampling)
			}
			if think.Settings["temperature"] != profile.ThinkSampling.Temperature || think.Settings["top_p"] != profile.ThinkSampling.TopP {
				t.Fatalf("think sampling mismatch: %+v vs %+v", think.Settings, profile.ThinkSampling)
			}
		})
	})
}

// Regression property test for commit 499eec1fe (bug class: pi-direct-spec-apikey-resolution-and-redaction).
func TestPropertyPiDirectSpec499eec1feAPIKeyResolutionAndRedaction(t *testing.T) {
	t.Parallel()
	tmpDir := t.TempDir()
	rapid.Check(t, func(t *rapid.T) {
		secretToken := "omlx-secret-" + rapid.StringMatching(`[A-Za-z0-9]{12,24}`).Draw(t, "secret")
		fileToken := "file-secret-" + rapid.StringMatching(`[A-Za-z0-9]{12,24}`).Draw(t, "fileSecret")
		keyFile := filepath.Join(tmpDir, "key-"+rapid.StringMatching(`[a-z0-9]{8}`).Draw(t, "fname"))
		if err := os.WriteFile(keyFile, []byte("  "+fileToken+"\n"), 0o600); err != nil {
			t.Fatalf("write key file: %v", err)
		}

		inlineBlank := rapid.Bool().Draw(t, "inlineBlank")
		inlineKey := propRandASCIIWhitespace(t, "kl") + secretToken + propRandASCIIWhitespace(t, "kr")
		if inlineBlank {
			inlineKey = propRandASCIIWhitespace(t, "kb")
		}

		spec := DirectPiModelSpec{
			Provider:   "localmodels-lib-omlx-test",
			Model:      "qwen3.5-9b",
			PiModel:    "localmodels-lib-omlx-test/qwen3.5-9b",
			Name:       "Qwen3.5 9B",
			API:        "openai-completions",
			BaseURL:    "http://127.0.0.1:8000/v1",
			APIKeyFile: keyFile,
			APIKey:     inlineKey,
			Engine:     EngineOMLX,
		}

		encoded, err := json.Marshal(spec)
		if err != nil {
			t.Fatalf("json.Marshal(spec): %v", err)
		}
		var raw map[string]any
		if err := json.Unmarshal(encoded, &raw); err != nil {
			t.Fatalf("json.Unmarshal: %v", err)
		}
		if _, exists := raw["api_key"]; exists {
			t.Fatalf("DirectPiModelSpec serialized forbidden api_key field: %s", string(encoded))
		}
		if !inlineBlank && strings.Contains(string(encoded), secretToken) {
			t.Fatalf("DirectPiModelSpec JSON leaked inline APIKey: %s", string(encoded))
		}

		got := resolveDirectPiSpecAPIKey(spec)
		if !inlineBlank {
			if got != secretToken {
				t.Fatalf("resolveDirectPiSpecAPIKey=%q want trimmed inline %q", got, secretToken)
			}
		} else {
			if got != fileToken {
				t.Fatalf("resolveDirectPiSpecAPIKey=%q want fallback file token %q", got, fileToken)
			}
		}
	})
}

// Regression property test for commit df3ad8e63 (bug class: localmodels-omlx-unified-pool-total-bytes).
func TestPropertyConcurrencyProbeDf3ad8e63UnifiedPoolTotalBytes(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		isNilModel := rapid.Bool().Draw(t, "isNilModel")
		hostTotal := rapid.OneOf(
			rapid.Just(uint64(0)),
			rapid.Uint64Range(1, uint64(256)<<30),
		).Draw(t, "hostTotal")

		nPools := rapid.IntRange(0, 6).Draw(t, "nPools")
		pools := make([]wire.LocalModelPool, nPools)
		for i := range nPools {
			pools[i] = wire.LocalModelPool{
				ID:         rapid.SampledFrom([]string{"unified", "system", "gpu:0", "custom"}).Draw(t, "pid_"+strconv.Itoa(i)),
				Kind:       rapid.SampledFrom([]string{"unified", "system", "gpu", "cpu"}).Draw(t, "pkind_"+strconv.Itoa(i)),
				TotalBytes: rapid.OneOf(rapid.Just(uint64(0)), rapid.Uint64Range(1, uint64(128)<<30)).Draw(t, "ptot_"+strconv.Itoa(i)),
			}
		}
		snap := &wire.LocalModelsSnapshot{Pools: pools}

		if isNilModel {
			got, ok := unifiedPoolTotalBytes(snap, nil, hostTotal)
			if got != 0 || ok {
				t.Fatalf("nil model -> (%d, %v), want (0, false)", got, ok)
			}
			return
		}

		model := &wire.LocalModel{
			Pool:   rapid.SampledFrom([]string{"unified", "system", "gpu:0", "custom", ""}).Draw(t, "mPool"),
			Engine: rapid.SampledFrom([]string{EngineOMLX, EngineMLX, "llama.cpp", "polystrata", ""}).Draw(t, "mEngine"),
		}
		got, ok := unifiedPoolTotalBytes(snap, model, hostTotal)

		isOMLX := isOMLXOrMLXEngine(model.Engine)
		if model.Pool != "unified" && !isOMLX {
			if got != 0 || ok {
				t.Fatalf("non-unified non-oMLX model -> (%d, %v), want (0, false)", got, ok)
			}
			return
		}
		if hostTotal > 0 {
			if got != hostTotal || !ok {
				t.Fatalf("hostTotal=%d -> (%d, %v), want (%d, true)", hostTotal, got, ok, hostTotal)
			}
			return
		}
		if isOMLX {
			var want uint64
			wantOK := false
			for _, p := range pools {
				if (p.ID == model.Pool || p.Kind == "unified" || p.Kind == "system") && p.TotalBytes > 0 {
					want = p.TotalBytes
					wantOK = true
					break
				}
			}
			if got != want || ok != wantOK {
				t.Fatalf("oMLX hostTotal=0 -> (%d, %v), want (%d, %v) for model=%+v pools=%+v", got, ok, want, wantOK, model, pools)
			}
			return
		}
		if got != 0 || ok {
			t.Fatalf("non-oMLX unified hostTotal=0 -> (%d, %v), want (0, false)", got, ok)
		}
	})
}
