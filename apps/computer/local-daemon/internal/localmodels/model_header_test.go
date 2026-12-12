package localmodels

import (
	"bytes"
	"encoding/binary"
	"os"
	"path/filepath"
	"testing"
)

func writeGGUFString(buf *bytes.Buffer, s string) {
	_ = binary.Write(buf, binary.LittleEndian, uint64(len(s)))
	buf.WriteString(s)
}

func writeGGUFKVUint32(buf *bytes.Buffer, key string, val uint32) {
	writeGGUFString(buf, key)
	_ = binary.Write(buf, binary.LittleEndian, ggufTypeUint32)
	_ = binary.Write(buf, binary.LittleEndian, val)
}

func writeGGUFKVString(buf *bytes.Buffer, key, val string) {
	writeGGUFString(buf, key)
	_ = binary.Write(buf, binary.LittleEndian, ggufTypeString)
	writeGGUFString(buf, val)
}

func writeGGUFKVUint32Array(buf *bytes.Buffer, key string, vals []uint32) {
	writeGGUFString(buf, key)
	_ = binary.Write(buf, binary.LittleEndian, ggufTypeArray)
	_ = binary.Write(buf, binary.LittleEndian, ggufTypeUint32)
	_ = binary.Write(buf, binary.LittleEndian, uint64(len(vals)))
	for _, v := range vals {
		_ = binary.Write(buf, binary.LittleEndian, v)
	}
}

func buildTestGGUFBytes(t *testing.T, writeKVs func(buf *bytes.Buffer) uint64) []byte {
	t.Helper()
	var kvBuf bytes.Buffer
	kvCount := writeKVs(&kvBuf)
	var out bytes.Buffer
	out.WriteString("GGUF")
	_ = binary.Write(&out, binary.LittleEndian, uint32(3))
	_ = binary.Write(&out, binary.LittleEndian, uint64(0)) // tensor count
	_ = binary.Write(&out, binary.LittleEndian, kvCount)
	out.Write(kvBuf.Bytes())
	return out.Bytes()
}

func TestInspectGGUFHeaderDenseAndMoE(t *testing.T) {
	dir := t.TempDir()
	ggufPath := filepath.Join(dir, "qwen3-moe.gguf")
	data := buildTestGGUFBytes(t, func(buf *bytes.Buffer) uint64 {
		writeGGUFKVString(buf, "general.architecture", "qwen3moe")
		writeGGUFKVUint32(buf, "qwen3moe.context_length", 131072)
		writeGGUFKVUint32(buf, "qwen3moe.block_count", 48)
		writeGGUFKVUint32(buf, "qwen3moe.embedding_length", 4096)
		writeGGUFKVUint32(buf, "qwen3moe.attention.head_count", 32)
		// Array form of head_count_kv used by hybrid/GQA architectures.
		writeGGUFKVUint32Array(buf, "qwen3moe.attention.head_count_kv", []uint32{4, 4, 8, 4})
		writeGGUFKVUint32(buf, "qwen3moe.expert_count", 128)
		writeGGUFKVUint32(buf, "qwen3moe.expert_used_count", 8)
		return 8
	})
	if err := os.WriteFile(ggufPath, data, 0o600); err != nil {
		t.Fatalf("write gguf fixture: %v", err)
	}

	geom, ok := InspectModelHeader(ggufPath)
	if !ok {
		t.Fatal("expected InspectModelHeader to succeed on GGUF v3 fixture")
	}
	if geom.Format != "gguf" || geom.Architecture != "qwen3moe" {
		t.Fatalf("unexpected format/arch: %+v", geom)
	}
	if geom.ContextLength != 131072 || geom.BlockCount != 48 || geom.HeadCount != 32 || geom.HeadCountKV != 5 {
		t.Fatalf("unexpected attention geometry: %+v", geom)
	}
	if geom.ExpertCount != 128 || geom.ExpertUsedCount != 8 {
		t.Fatalf("unexpected MoE geometry: %+v", geom)
	}

	// Verify exact KV math: 2 * 48 * 5 * 128 * 32768 * 1 * 2 bytes (f16).
	kvF16 := geom.EstimateKVCacheCapacityBytes(32768, 1, "f16")
	wantF16 := uint64(2 * 48 * 5 * 128 * 32768 * 2)
	if kvF16 != wantF16 {
		t.Fatalf("EstimateKVCacheCapacityBytes(f16)=%d, want %d", kvF16, wantF16)
	}
	kvQ8 := geom.EstimateKVCacheCapacityBytes(32768, 1, "q8_0")
	if kvQ8 == 0 || kvQ8 >= kvF16 {
		t.Fatalf("expected q8_0 KV capacity (%d) < f16 (%d)", kvQ8, kvF16)
	}

	// Second call hits cache and returns identical result.
	cached, ok := InspectModelHeader(ggufPath)
	if !ok || cached != geom {
		t.Fatalf("expected cached geometry %+v, got %+v (ok=%v)", geom, cached, ok)
	}
}

func TestInspectMLXConfigFlatAndVLMTextConfig(t *testing.T) {
	dir := t.TempDir()
	vlmDir := filepath.Join(dir, "qwen3-vl-mlx")
	if err := os.MkdirAll(vlmDir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	cfgJSON := `{
		"model_type": "qwen3_vl",
		"text_config": {
			"model_type": "qwen3_moe",
			"max_position_embeddings": 262144,
			"num_hidden_layers": 36,
			"num_attention_heads": 32,
			"num_key_value_heads": 4,
			"head_dim": 128,
			"num_local_experts": 64,
			"num_experts_per_tok": 8
		},
		"quantization": {
			"bits": 4,
			"group_size": 64
		}
	}`
	if err := os.WriteFile(filepath.Join(vlmDir, "config.json"), []byte(cfgJSON), 0o600); err != nil {
		t.Fatalf("write config.json: %v", err)
	}

	// Passing the directory resolves config.json automatically.
	geom, ok := InspectModelHeader(vlmDir)
	if !ok {
		t.Fatal("expected InspectModelHeader to resolve directory config.json")
	}
	if geom.Format != "mlx" || geom.Architecture != "qwen3_vl" {
		t.Fatalf("unexpected MLX config format/arch: %+v", geom)
	}
	if geom.ContextLength != 262144 || geom.BlockCount != 36 || geom.HeadCountKV != 4 || geom.HeadDim != 128 {
		t.Fatalf("unexpected MLX config geometry: %+v", geom)
	}
	if geom.ExpertCount != 64 || geom.ExpertUsedCount != 8 || geom.QuantBits != 4 || geom.QuantGroupSize != 64 {
		t.Fatalf("unexpected MLX MoE/quant geometry: %+v", geom)
	}
}

func TestInspectModelHeaderHandlesInvalidAndMissingGracefully(t *testing.T) {
	dir := t.TempDir()
	badGGUF := filepath.Join(dir, "corrupt.gguf")
	if err := os.WriteFile(badGGUF, []byte("NOTG\x00\x00\x00\x00"), 0o600); err != nil {
		t.Fatalf("write corrupt gguf: %v", err)
	}
	if _, ok := InspectModelHeader(badGGUF); ok {
		t.Fatal("expected corrupt GGUF to return ok=false")
	}
	if _, ok := InspectModelHeader(filepath.Join(dir, "missing.gguf")); ok {
		t.Fatal("expected missing path to return ok=false")
	}
}
