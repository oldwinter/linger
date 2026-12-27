package lingerpack

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

func v1ContractPack() Pack {
	return Pack{
		SchemaVersion: SchemaVersionV1, PackID: "pack-test", Name: "Test",
		ExportedAt:       "2026-12-25T12:00:00Z",
		VerificationSeal: VerificationSeal{Total: 1},
		Persona:          Persona{DisplayName: "Reader", SystemPrompt: "Summarize."},
		FillInTemplates:  []FillInTemplate{{ID: "one", Title: "Ask", Body: "\u3010x\u3011"}},
		SkillRefs:        []SkillRef{{SkillSlug: "format"}},
		RulesTemplate:    &RulesTemplate{Instructions: "Summarize."},
		SampleChecks:     []SampleCheck{{Name: "first", Input: "sample", ExpectedContains: []string{}}},
	}
}

func v1ContractSchema(t *testing.T) *jsonschema.Schema {
	t.Helper()
	schema, err := jsonschema.NewCompiler().Compile(filepath.Join("..", "..", "..", "..", "contracts", "lingerpack", "v1.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	return schema
}

func TestLingerPackV1Fields(t *testing.T) {
	schema := v1ContractSchema(t)
	raw, err := json.Marshal(v1ContractPack())
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, before, after string
		valid               bool
	}{
		{"omitted hints and empty array", "", "", true},
		{"empty model hint", `"display_name"`, `"model_hint":"","display_name"`, true},
		{"root", `"name"`, `"NAME":"Test","name"`, false},
		{"seal", `"total"`, `"TOTAL":1,"total"`, false},
		{"persona", `"display_name"`, `"Model_Hint":"small","display_name"`, false},
		{"template", `"title"`, `"Icon":"doc","title"`, false},
		{"skill", `"required"`, `"Semver_Range":"1","required"`, false},
		{"rules", `"enabled"`, `"Airgap_Only":false,"enabled"`, false},
		{"sample", `"input"`, `"Forbidden_Contains":[],"input"`, false},
		{"avatar", `"display_name"`, `"avatar_key":"","display_name"`, false},
		{"semver", `"required"`, `"semver_range":"","required"`, false},
		{"digest", `"required"`, `"sha256":"","required"`, false},
		{"zero", `"enabled"`, `"debounce_sec":0,"enabled"`, false},
		{"negative zero", `"enabled"`, `"debounce_sec":-0,"enabled"`, false},
		{"zero allowed in seal", `"passed":0`, `"passed":-0`, true},
		{"minimum", `"enabled"`, `"debounce_sec":1,"enabled"`, true},
		{"maximum", `"enabled"`, `"debounce_sec":300,"enabled"`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			encoded := bytes.Replace(raw, []byte(tc.before), []byte(tc.after), 1)
			doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(encoded))
			if err != nil {
				t.Fatal(err)
			}
			if err := schema.Validate(doc); (err == nil) != tc.valid {
				t.Fatalf("schema valid = %t, want %t: %v", err == nil, tc.valid, err)
			}
			if _, err := ParseAndValidate(encoded); (err == nil) != tc.valid {
				t.Fatalf("parser valid = %t, want %t: %v", err == nil, tc.valid, err)
			}
		})
	}
	p := v1ContractPack()
	p.SampleChecks[0].ExpectedContains = nil
	if err := ValidatePack(p); !errors.Is(err, ErrInvalidPack) {
		t.Fatalf("nil expected_contains: %v", err)
	}
}

func TestLingerPackV1UTF8(t *testing.T) {
	schema := v1ContractSchema(t)
	for _, tc := range []struct {
		name  string
		limit int
		field func(*Pack) *string
	}{
		{"system_prompt", MaxSystemPromptBytes, func(p *Pack) *string { return &p.Persona.SystemPrompt }},
		{"body", MaxFillInTemplateBodyBytes, func(p *Pack) *string { return &p.FillInTemplates[0].Body }},
		{"instructions", MaxRulesInstructionsBytes, func(p *Pack) *string { return &p.RulesTemplate.Instructions }},
		{"input", MaxSampleCheckInputBytes, func(p *Pack) *string { return &p.SampleChecks[0].Input }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := v1ContractPack()
			field := tc.field(&p)
			*field += strings.Repeat("\u00e9", (tc.limit-len(*field))/2)
			*field += strings.Repeat("a", tc.limit-len(*field))
			for _, extra := range []string{"", "x"} {
				*field += extra
				raw, err := json.Marshal(p)
				if err != nil {
					t.Fatal(err)
				}
				doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
				if err != nil {
					t.Fatal(err)
				}
				// Both examples are below maxLength in code points. v1 also caps decoded bytes.
				if err := schema.Validate(doc); err != nil {
					t.Fatal(err)
				}
				if _, err := ParseAndValidate(raw); (err == nil) != (extra == "") {
					t.Fatalf("%d UTF-8 bytes: %v", len(*field), err)
				}
			}
		})
	}
}

func TestLingerPackV1SealCounts(t *testing.T) {
	for _, seal := range []VerificationSeal{{Passed: 10, Total: 10}, {Total: 0}, {Passed: 2, Total: 1}} {
		p := v1ContractPack()
		if seal.Total == 10 {
			p.SampleChecks = []SampleCheck{}
		}
		p.VerificationSeal = seal
		raw, err := json.Marshal(p)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := Inspect(raw); !errors.Is(err, ErrInvalidPack) {
			t.Errorf("seal %+v with %d samples: %v", seal, len(p.SampleChecks), err)
		}
	}
}

func TestLingerPackExportPreflight(t *testing.T) {
	p := v1ContractPack()
	req := ExportRequest{PackID: p.PackID, Name: p.Name, Persona: p.Persona}
	for i := 0; i <= MaxSampleChecks; i++ {
		req.SampleChecks = append(req.SampleChecks, SampleCheck{Name: fmt.Sprint(i), Input: "hello", ExpectedContains: []string{}})
	}
	calls := 0
	run := RehearsalRunnerFunc(func(context.Context, Persona, SampleCheck) (string, error) { calls++; return "ok", nil })
	if _, err := Export(t.Context(), req, run); !errors.Is(err, ErrInvalidPack) || calls != 0 {
		t.Errorf("too many checks: err=%v calls=%d", err, calls)
	}
	calls = 0
	req.SampleChecks = p.SampleChecks
	req.Persona.SystemPrompt = strings.Repeat("<", MaxSystemPromptBytes)
	if _, err := Export(t.Context(), req, run); !errors.Is(err, ErrPackTooLarge) || calls != 0 {
		t.Errorf("encoded size: err=%v calls=%d", err, calls)
	}
}

func TestLingerPackExportCancellation(t *testing.T) {
	p := v1ContractPack()
	req := ExportRequest{PackID: p.PackID, Name: p.Name, Persona: p.Persona, SampleChecks: p.SampleChecks}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	fail := errors.New("offline runner failed")
	run := RehearsalRunnerFunc(func(context.Context, Persona, SampleCheck) (string, error) { cancel(); return "", fail })
	if res, err := Export(ctx, req, run); !errors.Is(err, context.Canceled) || len(res.JSONBytes) != 0 {
		t.Errorf("canceled last sample returned %d bytes, %v", len(res.JSONBytes), err)
	}
	res, err := Export(t.Context(), req, RehearsalRunnerFunc(func(context.Context, Persona, SampleCheck) (string, error) {
		return "", fail
	}))
	if err != nil || len(res.CheckOutcomes) != 1 || res.CheckOutcomes[0].Reason != "rehearsal_error" {
		t.Fatalf("ordinary failure: outcomes=%+v err=%v", res.CheckOutcomes, err)
	}
}
