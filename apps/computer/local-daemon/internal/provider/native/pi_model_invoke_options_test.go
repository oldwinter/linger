package native

import (
	"encoding/json"
	"errors"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestPiRequestOptionsNeedsExtensionAndSerialization(t *testing.T) {
	t.Parallel()

	if (PiRequestOptions{}).NeedsExtension() {
		t.Fatal("empty PiRequestOptions must not require extension")
	}

	topP := 0.8
	topK := 20
	minP := 0.0
	presencePenalty := 0.5
	repetitionPenalty := 1.0
	temp := 0.7

	for _, tc := range []struct {
		name string
		opts PiRequestOptions
	}{
		{name: "top_p", opts: PiRequestOptions{TopP: &topP}},
		{name: "top_k", opts: PiRequestOptions{TopK: &topK}},
		{name: "min_p", opts: PiRequestOptions{MinP: &minP}},
		{name: "presence_penalty", opts: PiRequestOptions{PresencePenalty: &presencePenalty}},
		{name: "repetition_penalty", opts: PiRequestOptions{RepetitionPenalty: &repetitionPenalty}},
		{name: "reasoning_budget", opts: PiRequestOptions{ReasoningBudgetTokens: 96, ReasoningBudgetField: "reasoning_budget"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if !tc.opts.NeedsExtension() {
				t.Fatalf("NeedsExtension() = false for %s", tc.name)
			}
		})
	}

	scratchDir := t.TempDir()
	extPath, err := WritePiRequestOptionsExtension(scratchDir, PiRequestOptions{
		ReasoningBudgetTokens: 256,
		ReasoningBudgetField:  "reasoning_budget",
		Temperature:           &temp,
		TopP:                  &topP,
		TopK:                  &topK,
		MinP:                  &minP,
		PresencePenalty:       &presencePenalty,
		RepetitionPenalty:     &repetitionPenalty,
		MaxTokens:             1024,
	})
	if err != nil {
		t.Fatalf("WritePiRequestOptionsExtension: %v", err)
	}
	if _, err := os.Stat(extPath); err != nil {
		t.Fatalf("extension missing at %s: %v", extPath, err)
	}
	raw, err := os.ReadFile(filepath.Join(scratchDir, "structured.json"))
	if err != nil {
		t.Fatalf("read structured.json: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal structured.json: %v", err)
	}
	if decoded["reasoning_budget_tokens"] != float64(256) ||
		decoded["reasoning_budget_field"] != "reasoning_budget" ||
		decoded["temperature"] != 0.7 ||
		decoded["top_p"] != 0.8 ||
		decoded["top_k"] != float64(20) ||
		decoded["min_p"] != 0.0 ||
		decoded["presence_penalty"] != 0.5 ||
		decoded["repetition_penalty"] != 1.0 ||
		decoded["max_tokens"] != float64(1024) {
		t.Fatalf("unexpected structured.json payload: %+v", decoded)
	}
}

func TestApplyLocalOMLXRequestOptionsWiringAndCloudGuard(t *testing.T) {
	t.Parallel()

	// 1. Local oMLX Qwen3.6 fast path (effort=none or DisableThinking=true)
	// populates SamplingDefaults without turning defaults into explicit overrides
	// so saved Pi samplingParams / samplingParamsByThinkingLevel survive.
	fast := ApplyLocalOMLXRequestOptions(
		PiRequestOptions{},
		"localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
		"omlx",
		"none",
	)
	if !fast.LocalModel ||
		!fast.NeedsExtension() ||
		fast.Temperature != nil ||
		fast.TopP != nil ||
		fast.TopK != nil ||
		fast.MinP != nil ||
		fast.PresencePenalty != nil ||
		fast.RepetitionPenalty != nil ||
		fast.SamplingDefaults == nil ||
		fast.SamplingDefaults.Temperature == nil || *fast.SamplingDefaults.Temperature != 0.7 ||
		fast.SamplingDefaults.TopP == nil || *fast.SamplingDefaults.TopP != 0.8 ||
		fast.SamplingDefaults.TopK == nil || *fast.SamplingDefaults.TopK != 20 ||
		fast.SamplingDefaults.MinP == nil || *fast.SamplingDefaults.MinP != 0.0 ||
		fast.SamplingDefaults.PresencePenalty == nil || *fast.SamplingDefaults.PresencePenalty != 0.5 ||
		fast.SamplingDefaults.RepetitionPenalty == nil || *fast.SamplingDefaults.RepetitionPenalty != 1.0 {
		t.Fatalf("unexpected Qwen3.6 fast oMLX options: %+v (defaults=%+v)", fast, fast.SamplingDefaults)
	}

	// 2. Local oMLX Qwen3.6 think path (effort=medium) preserves explicit caller
	// overrides in top-level fields and leaves unset fields in SamplingDefaults.
	callerTemp := 0.25
	callerTopK := 12
	think := ApplyLocalOMLXRequestOptions(
		PiRequestOptions{
			Temperature:           &callerTemp,
			TopK:                  &callerTopK,
			ReasoningBudgetTokens: 256,
			ReasoningBudgetField:  "reasoning_budget",
		},
		"localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
		"omlx",
		"medium",
	)
	if !think.LocalModel ||
		think.Temperature == nil || *think.Temperature != 0.25 ||
		think.TopK == nil || *think.TopK != 12 ||
		think.TopP != nil ||
		think.MinP != nil ||
		think.PresencePenalty != nil ||
		think.RepetitionPenalty != nil ||
		think.SamplingDefaults == nil ||
		think.SamplingDefaults.Temperature != nil ||
		think.SamplingDefaults.TopK != nil ||
		think.SamplingDefaults.TopP == nil || *think.SamplingDefaults.TopP != 0.95 ||
		think.SamplingDefaults.MinP == nil || *think.SamplingDefaults.MinP != 0.0 ||
		think.SamplingDefaults.PresencePenalty == nil || *think.SamplingDefaults.PresencePenalty != 0.0 ||
		think.SamplingDefaults.RepetitionPenalty == nil || *think.SamplingDefaults.RepetitionPenalty != 1.0 ||
		think.ReasoningBudgetField != "reasoning_budget" {
		t.Fatalf("unexpected Qwen3.6 think oMLX options: %+v (defaults=%+v)", think, think.SamplingDefaults)
	}

	// 3. Invalid non-finite / out-of-range caller overrides are stripped so
	// fallback SamplingDefaults apply without clobbering saved Pi settings.
	badTemp := math.NaN()
	badTopP := 3.1
	badTopK := -1
	sanitized := ApplyLocalOMLXRequestOptions(
		PiRequestOptions{Temperature: &badTemp, TopP: &badTopP, TopK: &badTopK},
		"localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
		"omlx",
		"none",
	)
	if sanitized.Temperature != nil ||
		sanitized.TopP != nil ||
		sanitized.TopK != nil ||
		sanitized.SamplingDefaults == nil ||
		sanitized.SamplingDefaults.Temperature == nil || *sanitized.SamplingDefaults.Temperature != 0.7 ||
		sanitized.SamplingDefaults.TopP == nil || *sanitized.SamplingDefaults.TopP != 0.8 ||
		sanitized.SamplingDefaults.TopK == nil || *sanitized.SamplingDefaults.TopK != 20 {
		t.Fatalf("invalid overrides were not sanitized cleanly to SamplingDefaults: %+v (defaults=%+v)", sanitized, sanitized.SamplingDefaults)
	}

	// 3b. Local models whose model-ID starts with "localmodels-byok-" (including
	// nested slash namespaces) stay local.
	for _, localSelector := range []string{
		"localmodels-lib-omlx-qwen36/localmodels-byok-Qwen3.6",
		"localmodels-lib-omlx-qwen36/localmodels-byok-lab/Qwen3.6-35B-A3B",
	} {
		localByokPrefix := ApplyLocalOMLXRequestOptions(
			PiRequestOptions{},
			localSelector,
			"omlx",
			"none",
		)
		if !IsLocalOMLXModel(localSelector, "omlx") ||
			!localByokPrefix.LocalModel ||
			localByokPrefix.SamplingDefaults == nil ||
			localByokPrefix.SamplingDefaults.TopK == nil || *localByokPrefix.SamplingDefaults.TopK != 20 {
			t.Fatalf("local model %q was misclassified: %+v", localSelector, localByokPrefix)
		}
	}

	// 4. Empty/default, cloud, BYOK, and external gateway models NEVER receive
	// local oMLX samplers or generic family SamplingDefaults even when an oMLX
	// engine hint is supplied.
	explicitTopK := 20
	explicitMinP := 0.05
	explicitPresence := 0.5
	explicitRep := 1.05
	defaultTemp := 0.7
	defaultTopP := 0.9
	for _, cloudModel := range []string{
		"",
		"default",
		"pi-default",
		"localmodels-byok/gpt-4o",
		"localmodels-byok/claude-3-5-sonnet-20241022",
		"localmodels-library/localmodels-byok",
		"localmodels-library/localmodels-byok-lab/Qwen3.6-35B-A3B",
		"localmodels/localmodels-byok",
		"openai/gpt-4o",
		"anthropic/claude-sonnet-4-6",
		"extgw-magpie/omlx/qwen3.6-35b",
	} {
		if IsLocalOMLXModel(cloudModel, "omlx") {
			t.Fatalf("IsLocalOMLXModel(%q, omlx) = true, want false", cloudModel)
		}
		got := ApplyLocalOMLXRequestOptions(
			PiRequestOptions{
				TopK:              &explicitTopK,
				MinP:              &explicitMinP,
				PresencePenalty:   &explicitPresence,
				RepetitionPenalty: &explicitRep,
				SamplingDefaults: &PiSamplingDefaults{
					Temperature: &defaultTemp,
					TopP:        &defaultTopP,
					TopK:        &explicitTopK,
				},
			},
			cloudModel,
			"omlx",
			"none",
		)
		if got.LocalModel || got.Temperature != nil || got.TopP != nil ||
			got.TopK != nil || got.MinP != nil ||
			got.PresencePenalty != nil || got.RepetitionPenalty != nil ||
			got.SamplingDefaults != nil {
			t.Fatalf("non-local or empty model %q leaked local samplers: %+v", cloudModel, got)
		}
	}
}

func TestPiModelSessionSignatureRoundTripPrecisionAndSanitization(t *testing.T) {
	t.Parallel()

	rt := PiModelRuntime{
		Executable:  "/bin/pi",
		Version:     "1.5.2",
		Model:       "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
		LocalEngine: "omlx",
	}
	base := PiModelCall{
		Session:      "s",
		Instructions: "Rules.",
		Effort:       "none",
	}

	// 5th-decimal float differences must invalidate resident session reuse.
	p1, p2 := 0.81231, 0.81232
	c1, c2 := base, base
	c1.TopP, c2.TopP = &p1, &p2
	if piModelSessionSignature(rt, c1) == piModelSessionSignature(rt, c2) {
		t.Fatal("piModelSessionSignature collapsed top_p 0.81231 and 0.81232")
	}

	// Invalid out-of-range value (sanitized to default 0.8) must NOT collide with
	// a valid value (0.99999) that rounds to the same 4-decimal string.
	badP, validP := 1.00001, 0.99999
	cBad, cValid := base, base
	cBad.TopP, cValid.TopP = &badP, &validP
	if piModelSessionSignature(rt, cBad) == piModelSessionSignature(rt, cValid) {
		t.Fatal("piModelSessionSignature collapsed invalid top_p 1.00001 and valid 0.99999")
	}
	// Invalid top_p sanitizes to the same effective options as omitted top_p.
	if piModelSessionSignature(rt, cBad) != piModelSessionSignature(rt, base) {
		t.Fatal("sanitized invalid top_p should match omitted top_p effective signature")
	}

	// Signed zero (-0.0 vs +0.0) canonicalizes cleanly.
	negZero, posZero := math.Copysign(0, -1), 0.0
	cNeg, cPos := base, base
	cNeg.Temperature, cPos.Temperature = &negZero, &posZero
	if piModelSessionSignature(rt, cNeg) != piModelSessionSignature(rt, cPos) {
		t.Fatal("piModelSessionSignature diverged on -0.0 vs +0.0")
	}

	// Warmup flag remains excluded from the signature so Turn 1 reuses warm sessions.
	cWarm := c1
	cWarm.Warmup = true
	if piModelSessionSignature(rt, cWarm) != piModelSessionSignature(rt, c1) {
		t.Fatal("Warmup must not change piModelSessionSignature")
	}
}

func TestPiNativeSchemaValidationRejectsMalformedSchemasBeforeMarshal(t *testing.T) {
	t.Parallel()

	rt := PiModelRuntime{
		Root:        t.TempDir(),
		Dir:         t.TempDir(),
		Executable:  "/nonexistent/pi",
		Version:     "1.5.2",
		Model:       "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
		LocalEngine: "omlx",
	}

	for _, raw := range []string{
		"",
		" \t\r\n ",
		`{"type":`,
		"\f{}",
		"{}\v",
		"\u00a0{}",
		"\f",
		"\v",
		"\u00a0",
		"\ufeff{}",
		`{}{}`,
		`{} 1`,
		`not-json`,
		`[]`,
		`"object"`,
		`null`,
		`true`,
		"{\"type\":\"object\",\"title\":\"\xff\"}",
		"{\"type\":\"object\",\"title\":\"\xed\xa0\x80\"}",
	} {
		schema := json.RawMessage(raw)
		writerDir := t.TempDir()
		if _, err := WritePiRequestOptionsExtension(writerDir, PiRequestOptions{Schema: schema, MaxTokens: 256}); !errors.Is(err, ErrPiInvalidOutputSchema) || strings.Contains(err.Error(), "MarshalJSON") {
			t.Fatalf("WritePiRequestOptionsExtension(%q) err = %v, want ErrPiInvalidOutputSchema without MarshalJSON", raw, err)
		}
		if _, err := os.Stat(filepath.Join(writerDir, "structured.json")); !os.IsNotExist(err) {
			t.Fatalf("WritePiRequestOptionsExtension(%q) wrote structured.json on error: %v", raw, err)
		}
		if _, err := WritePiStructuredOutputExtension(t.TempDir(), schema, 0); !errors.Is(err, ErrPiInvalidOutputSchema) || strings.Contains(err.Error(), "MarshalJSON") {
			t.Fatalf("WritePiStructuredOutputExtension(%q) err = %v, want ErrPiInvalidOutputSchema without MarshalJSON", raw, err)
		}

		q := PiModelCall{
			Session:            "malformed-schema",
			Effort:             "none",
			PiNativeJSONSchema: true,
			OutputSchema:       schema,
		}
		sigFor := func(p, temp float64) string {
			c := q
			c.TopP = &p
			c.Temperature = &temp
			return piModelSessionSignature(rt, c)
		}
		if sigFor(0.81231, 0) == sigFor(0.81232, 0) ||
			sigFor(1.00001, 0) == sigFor(0.99999, 0) ||
			sigFor(0.81231, math.Copysign(0, -1)) != sigFor(0.81231, 0) {
			t.Fatalf("signature precision failed for malformed schema %q", raw)
		}

		var sessions PiModelSessions
		defer sessions.Close()
		_, err := sessions.Run(t.Context(), rt, q)
		if !errors.Is(err, ErrPiInvalidOutputSchema) || strings.Contains(err.Error(), "MarshalJSON") {
			t.Fatalf("PiModelSessions.Run(%q) err = %v, want ErrPiInvalidOutputSchema without MarshalJSON", raw, err)
		}
	}

	// Nil schema also fails explicitly required native schema entrypoints.
	if _, err := WritePiStructuredOutputExtension(t.TempDir(), nil, 0); !errors.Is(err, ErrPiInvalidOutputSchema) {
		t.Fatalf("WritePiStructuredOutputExtension(nil) err = %v, want ErrPiInvalidOutputSchema", err)
	}
	{
		var nilSessions PiModelSessions
		defer nilSessions.Close()
		if _, err := nilSessions.Run(t.Context(), rt, PiModelCall{
			Session:            "nil-native-schema",
			Effort:             "none",
			PiNativeJSONSchema: true,
			OutputSchema:       nil,
		}); !errors.Is(err, ErrPiInvalidOutputSchema) {
			t.Fatalf("PiModelSessions.Run(nil native schema) err = %v, want ErrPiInvalidOutputSchema", err)
		}
	}

	// Valid RFC 8259 JSON whitespace and valid multi-byte UTF-8 JSON objects
	// succeed and marshal cleanly as valid UTF-8.
	for _, validRaw := range []string{
		" \t\r\n{\"type\":\"object\"}\r\n ",
		"{\"type\":\"object\",\"title\":\"caf\xc3\xa9\"}",
	} {
		validScratch := t.TempDir()
		if _, err := WritePiRequestOptionsExtension(validScratch, PiRequestOptions{
			Schema: json.RawMessage(validRaw),
		}); err != nil {
			t.Fatalf("WritePiRequestOptionsExtension(%q) = %v", validRaw, err)
		}
		rawValid, err := os.ReadFile(filepath.Join(validScratch, "structured.json"))
		if err != nil {
			t.Fatalf("read valid structured.json: %v", err)
		}
		if !utf8.Valid(rawValid) {
			t.Fatalf("structured.json for %q is not valid UTF-8", validRaw)
		}
		var decodedValid map[string]any
		if err := json.Unmarshal(rawValid, &decodedValid); err != nil {
			t.Fatalf("unmarshal valid structured.json: %v", err)
		}
		schemaObj, ok := decodedValid["schema"].(map[string]any)
		if !ok || schemaObj["type"] != "object" {
			t.Fatalf("unexpected decoded valid schema: %+v", decodedValid)
		}
	}

	// Absent optional schema (nil) remains omitted for plain-text calls carrying
	// other request options such as max_tokens.
	absentScratch := t.TempDir()
	if _, err := WritePiRequestOptionsExtension(absentScratch, PiRequestOptions{
		MaxTokens: 256,
	}); err != nil {
		t.Fatalf("WritePiRequestOptionsExtension absent schema = %v", err)
	}
	rawAbsent, err := os.ReadFile(filepath.Join(absentScratch, "structured.json"))
	if err != nil {
		t.Fatalf("read absent-schema structured.json: %v", err)
	}
	var decodedAbsent map[string]any
	if err := json.Unmarshal(rawAbsent, &decodedAbsent); err != nil {
		t.Fatalf("unmarshal absent-schema structured.json: %v", err)
	}
	if _, hasSchema := decodedAbsent["schema"]; hasSchema || decodedAbsent["max_tokens"] != float64(256) {
		t.Fatalf("unexpected absent-schema structured.json: %+v", decodedAbsent)
	}
}
