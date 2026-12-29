package native

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestPiOMLXPerRequestLoRAValidationAndPassthrough(t *testing.T) {
	if (PiRequestOptions{}).NeedsExtension() {
		t.Fatal("empty PiRequestOptions must not need extension")
	}
	if !(PiRequestOptions{LoRAAdapter: "coding-v1"}).NeedsExtension() {
		t.Fatal("PiRequestOptions with LoRAAdapter must require extension")
	}

	// Valid adapter kept for local oMLX model, stripped for cloud/BYOK/gateway.
	omlxOpts := ApplyLocalOMLXRequestOptions(PiRequestOptions{LoRAAdapter: "team/coding-v1"}, "localmodels-lib-omlx-qwen3-8b", "omlx", "medium")
	if omlxOpts.LoRAAdapter != "team/coding-v1" {
		t.Fatalf("local oMLX LoRAAdapter=%q, want team/coding-v1", omlxOpts.LoRAAdapter)
	}
	for _, nonOMLX := range []struct {
		model  string
		engine string
	}{
		{"claude-sonnet-4-5", ""},
		{"extgw-magpie/qwen3-8b", "omlx"},
		{"byok-openai/gpt-4o", ""},
		{"localmodels-lib-llama-qwen3-8b", "llama.cpp"},
	} {
		stripped := ApplyLocalOMLXRequestOptions(PiRequestOptions{LoRAAdapter: "team/coding-v1"}, nonOMLX.model, nonOMLX.engine, "medium")
		if stripped.LoRAAdapter != "" {
			t.Fatalf("non-oMLX (%s/%s) leaked LoRAAdapter=%q", nonOMLX.model, nonOMLX.engine, stripped.LoRAAdapter)
		}
	}

	// Invalid adapters rejected fail-closed by WritePiRequestOptionsExtension.
	for _, bad := range []string{"../escape", "/abs/path", "C:\\win\\lora", "-flag", "bad//slash", "bad?q=1", "bad\x00null", " spaced "} {
		if _, err := ValidatePiOMLXLoRAAdapter(bad); !errors.Is(err, ErrPiInvalidOMLXLoRAAdapter) {
			t.Fatalf("ValidatePiOMLXLoRAAdapter(%q) err=%v, want ErrPiInvalidOMLXLoRAAdapter", bad, err)
		}
		dir := t.TempDir()
		if _, err := WritePiRequestOptionsExtension(dir, PiRequestOptions{LoRAAdapter: bad}); !errors.Is(err, ErrPiInvalidOMLXLoRAAdapter) {
			t.Fatalf("WritePiRequestOptionsExtension(%q) err=%v, want ErrPiInvalidOMLXLoRAAdapter", bad, err)
		}
		if _, statErr := os.Stat(filepath.Join(dir, "structured.json")); !os.IsNotExist(statErr) {
			t.Fatalf("invalid LoRA %q wrote structured.json", bad)
		}
	}

	// End-to-end verification of pi_structured_output.mjs injecting lora_adapter
	// ONLY on local loopback targets and NEVER on non-loopback cloud targets.
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not installed")
	}
	scratch := t.TempDir()
	extPath, err := WritePiRequestOptionsExtension(scratch, PiRequestOptions{
		LoRAAdapter: "coding-v1",
		LocalModel:  true,
	})
	if err != nil {
		t.Fatalf("WritePiRequestOptionsExtension: %v", err)
	}
	harness := `
import register from ` + mustJSON(t, extPath) + `;
const handlers = new Map();
register({ on(ev, fn) { handlers.set(ev, fn); } });
const hook = handlers.get("before_provider_request");
const localOut = hook(
  { payload: { model: "qwen3-8b:4bit", messages: [] } },
  { model: { id: "qwen3-8b:4bit", baseUrl: "http://127.0.0.1:8000/v1" } }
);
const cloudOut = hook(
  { payload: { model: "gpt-4o", messages: [] } },
  { model: { id: "gpt-4o", baseUrl: "https://api.openai.com/v1" } }
);
console.log(JSON.stringify({ localLora: localOut?.lora_adapter ?? null, cloudLora: cloudOut?.lora_adapter ?? null }));
`
	cmd := exec.Command(nodeBin, "--input-type=module", "-e", harness)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("node harness failed: %v\n%s", err, out)
	}
	var parsed struct {
		LocalLora *string `json:"localLora"`
		CloudLora *string `json:"cloudLora"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(string(out))), &parsed); err != nil {
		t.Fatalf("parse node output %q: %v", out, err)
	}
	if parsed.LocalLora == nil || *parsed.LocalLora != "coding-v1" {
		t.Fatalf("expected local loopback lora_adapter=coding-v1, got %v", parsed.LocalLora)
	}
	if parsed.CloudLora != nil {
		t.Fatalf("cloud target must NOT receive lora_adapter, got %q", *parsed.CloudLora)
	}
}
