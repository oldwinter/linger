package localmodels

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
)

const (
	ggufMagic            = "GGUF"
	ggufMaxVersion       = 3
	ggufMinVersion       = 2
	ggufMaxKVCount       = 4096
	ggufMaxKeyLen        = 512
	ggufMaxStringReadLen = 4096
	ggufMaxArrayElements = 262144
	ggufMaxScanBytes     = 16 << 20
	mlxConfigMaxBytes    = 2 << 20
	headerCacheMaxItems  = 256
)

// GGUF value type tags defined by the GGUF v2/v3 specification.
const (
	ggufTypeUint8   uint32 = 0
	ggufTypeInt8    uint32 = 1
	ggufTypeUint16  uint32 = 2
	ggufTypeInt16   uint32 = 3
	ggufTypeUint32  uint32 = 4
	ggufTypeInt32   uint32 = 5
	ggufTypeFloat32 uint32 = 6
	ggufTypeBool    uint32 = 7
	ggufTypeString  uint32 = 8
	ggufTypeArray   uint32 = 9
	ggufTypeUint64  uint32 = 10
	ggufTypeInt64   uint32 = 11
	ggufTypeFloat64 uint32 = 12
)

// ModelHeaderGeometry captures architecture and KV-cache sizing metadata
// inspected directly from a local GGUF binary header or MLX config.json.
type ModelHeaderGeometry struct {
	Format          string `json:"format"`
	Architecture    string `json:"architecture,omitempty"`
	ContextLength   uint64 `json:"context_length,omitempty"`
	BlockCount      uint64 `json:"block_count,omitempty"`
	HeadCount       uint64 `json:"head_count,omitempty"`
	HeadCountKV     uint64 `json:"head_count_kv,omitempty"`
	HeadDim         uint64 `json:"head_dim,omitempty"`
	EmbeddingLength uint64 `json:"embedding_length,omitempty"`
	ExpertCount     uint64 `json:"expert_count,omitempty"`
	ExpertUsedCount uint64 `json:"expert_used_count,omitempty"`
	QuantBits       uint64 `json:"quant_bits,omitempty"`
	QuantGroupSize  uint64 `json:"quant_group_size,omitempty"`
}

// EstimateKVCacheCapacityBytes computes the theoretical KV cache byte footprint
// for contextTokens * slots using the exact attention geometry:
// 2 (K+V) * layers * kv_heads * head_dim * context_tokens * slots * bytes_per_elem.
// Returns 0 when required geometry fields are absent.
func (g ModelHeaderGeometry) EstimateKVCacheCapacityBytes(contextTokens, slots uint64, kvQuant string) uint64 {
	if g.BlockCount == 0 || contextTokens == 0 {
		return 0
	}
	if slots == 0 {
		slots = 1
	}
	kvHeads := g.HeadCountKV
	if kvHeads == 0 {
		kvHeads = g.HeadCount
	}
	if kvHeads == 0 {
		return 0
	}
	headDim := g.HeadDim
	if headDim == 0 && g.EmbeddingLength > 0 && g.HeadCount > 0 {
		headDim = g.EmbeddingLength / g.HeadCount
	}
	if headDim == 0 {
		headDim = 128
	}
	bytesPerElem := kvElementBytes(kvQuant)
	total := 2.0 * float64(g.BlockCount) * float64(kvHeads) * float64(headDim) * float64(contextTokens) * float64(slots) * bytesPerElem
	if math.IsNaN(total) || math.IsInf(total, 0) || total <= 0 {
		return 0
	}
	if total >= float64(math.MaxUint64) {
		return math.MaxUint64
	}
	return uint64(math.Round(total))
}

func kvElementBytes(kvQuant string) float64 {
	switch strings.ToLower(strings.TrimSpace(kvQuant)) {
	case "q4_0", "q4_1", "4bit", "4":
		return 0.5625
	case "q8_0", "8bit", "8":
		return 1.0625
	default:
		return 2.0
	}
}

type headerCacheEntry struct {
	size      int64
	modNano   int64
	geometry  ModelHeaderGeometry
	available bool
}

type dirHeaderCacheEntry struct {
	modNano  int64
	resolved string
}

var (
	headerCacheMu sync.Mutex
	headerCache   = make(map[string]headerCacheEntry)
	dirPathCache  = make(map[string]dirHeaderCacheEntry)
)

// InspectModelHeader inspects a local GGUF file, MLX config.json, or model
// directory containing one of them and caches the result by path, size, and
// mtime. Unreadable or unrecognized files return (zero, false) without error.
func InspectModelHeader(path string) (ModelHeaderGeometry, bool) {
	resolved := resolveModelHeaderPath(path)
	if resolved == "" {
		return ModelHeaderGeometry{}, false
	}
	info, err := os.Stat(resolved)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 {
		return ModelHeaderGeometry{}, false
	}

	headerCacheMu.Lock()
	if cached, ok := headerCache[resolved]; ok && cached.size == info.Size() && cached.modNano == info.ModTime().UnixNano() {
		headerCacheMu.Unlock()
		return cached.geometry, cached.available
	}
	headerCacheMu.Unlock()

	var geom ModelHeaderGeometry
	var ok bool
	lower := strings.ToLower(resolved)
	switch {
	case strings.HasSuffix(lower, ".gguf"):
		geom, err = InspectGGUFHeader(resolved)
		ok = err == nil && (geom.Architecture != "" || geom.ContextLength > 0 || geom.BlockCount > 0)
	case strings.HasSuffix(lower, "config.json"):
		geom, err = InspectMLXConfig(resolved)
		ok = err == nil && (geom.Architecture != "" || geom.ContextLength > 0 || geom.BlockCount > 0)
	}

	headerCacheMu.Lock()
	if len(headerCache) >= headerCacheMaxItems {
		clear(headerCache)
	}
	headerCache[resolved] = headerCacheEntry{
		size:      info.Size(),
		modNano:   info.ModTime().UnixNano(),
		geometry:  geom,
		available: ok,
	}
	headerCacheMu.Unlock()
	return geom, ok
}

func resolveModelHeaderPath(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	info, err := os.Stat(trimmed)
	if err != nil {
		return ""
	}
	if !info.IsDir() {
		lower := strings.ToLower(trimmed)
		if strings.HasSuffix(lower, ".gguf") || strings.HasSuffix(lower, "config.json") {
			return trimmed
		}
		// Check sibling config.json for MLX weights inside a model directory.
		sibling := filepath.Join(filepath.Dir(trimmed), "config.json")
		if sInfo, sErr := os.Stat(sibling); sErr == nil && sInfo.Mode().IsRegular() {
			return sibling
		}
		return ""
	}
	cfgPath := filepath.Join(trimmed, "config.json")
	if cInfo, cErr := os.Stat(cfgPath); cErr == nil && cInfo.Mode().IsRegular() {
		return cfgPath
	}
	dirModNano := info.ModTime().UnixNano()
	headerCacheMu.Lock()
	if cached, ok := dirPathCache[trimmed]; ok && cached.modNano == dirModNano {
		headerCacheMu.Unlock()
		return cached.resolved
	}
	headerCacheMu.Unlock()

	entries, err := os.ReadDir(trimmed)
	if err != nil {
		return ""
	}
	var ggufs []string
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		lower := strings.ToLower(name)
		if strings.HasSuffix(lower, ".gguf") && !strings.Contains(lower, "mmproj") {
			ggufs = append(ggufs, filepath.Join(trimmed, name))
		}
	}
	resolved := ""
	if len(ggufs) > 0 {
		sort.Strings(ggufs)
		resolved = ggufs[0]
	}
	headerCacheMu.Lock()
	if len(dirPathCache) >= headerCacheMaxItems {
		clear(dirPathCache)
	}
	dirPathCache[trimmed] = dirHeaderCacheEntry{
		modNano:  dirModNano,
		resolved: resolved,
	}
	headerCacheMu.Unlock()
	return resolved
}

// InspectMLXConfig parses an MLX / HuggingFace config.json file (including VLM
// nested text_config blocks) into ModelHeaderGeometry.
func InspectMLXConfig(path string) (ModelHeaderGeometry, error) {
	f, err := os.Open(path)
	if err != nil {
		return ModelHeaderGeometry{}, err
	}
	defer func() { _ = f.Close() }()
	raw, err := io.ReadAll(io.LimitReader(f, mlxConfigMaxBytes+1))
	if err != nil {
		return ModelHeaderGeometry{}, err
	}
	if len(raw) > mlxConfigMaxBytes {
		return ModelHeaderGeometry{}, errors.New("mlx config.json exceeds size cap")
	}
	return ParseMLXConfigJSON(raw)
}

// ParseMLXConfigJSON decodes MLX/HF config.json bytes into ModelHeaderGeometry.
func ParseMLXConfigJSON(raw []byte) (ModelHeaderGeometry, error) {
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return ModelHeaderGeometry{}, err
	}
	geom := ModelHeaderGeometry{Format: "mlx"}
	if mt, ok := doc["model_type"].(string); ok {
		geom.Architecture = strings.TrimSpace(mt)
	}

	// Support VLM configs that nest LLM dimensions under text_config.
	sources := []map[string]any{doc}
	if textCfg, ok := doc["text_config"].(map[string]any); ok {
		sources = append([]map[string]any{textCfg}, sources...)
	}

	for _, src := range sources {
		if geom.Architecture == "" {
			if mt, ok := src["model_type"].(string); ok {
				geom.Architecture = strings.TrimSpace(mt)
			}
		}
		if geom.ContextLength == 0 {
			geom.ContextLength = firstJSONUint(src, "max_position_embeddings", "context_length", "n_positions", "seq_length")
		}
		if geom.BlockCount == 0 {
			geom.BlockCount = firstJSONUint(src, "num_hidden_layers", "n_layer", "num_layers")
		}
		if geom.HeadCount == 0 {
			geom.HeadCount = firstJSONUint(src, "num_attention_heads", "n_head")
		}
		if geom.HeadCountKV == 0 {
			geom.HeadCountKV = firstJSONUint(src, "num_key_value_heads", "num_kv_heads", "n_head_kv")
		}
		if geom.HeadDim == 0 {
			geom.HeadDim = firstJSONUint(src, "head_dim")
		}
		if geom.EmbeddingLength == 0 {
			geom.EmbeddingLength = firstJSONUint(src, "hidden_size", "n_embd")
		}
		if geom.ExpertCount == 0 {
			geom.ExpertCount = firstJSONUint(src, "num_local_experts", "num_experts", "n_routed_experts")
		}
		if geom.ExpertUsedCount == 0 {
			geom.ExpertUsedCount = firstJSONUint(src, "num_experts_per_tok", "num_selected_experts")
		}
	}

	for _, qKey := range []string{"quantization", "quantization_config"} {
		if qObj, ok := doc[qKey].(map[string]any); ok {
			if geom.QuantBits == 0 {
				geom.QuantBits = firstJSONUint(qObj, "bits")
			}
			if geom.QuantGroupSize == 0 {
				geom.QuantGroupSize = firstJSONUint(qObj, "group_size")
			}
		}
	}

	if geom.HeadCountKV == 0 && geom.HeadCount > 0 {
		geom.HeadCountKV = geom.HeadCount
	}
	return geom, nil
}

func firstJSONUint(m map[string]any, keys ...string) uint64 {
	for _, key := range keys {
		if v, ok := anyToUint64(m[key]); ok && v > 0 {
			return v
		}
	}
	return 0
}

func anyToUint64(raw any) (uint64, bool) {
	switch v := raw.(type) {
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > float64(math.MaxUint64) {
			return 0, false
		}
		return uint64(v), true
	case int:
		if v < 0 {
			return 0, false
		}
		return uint64(v), true
	case int64:
		if v < 0 {
			return 0, false
		}
		return uint64(v), true
	case uint64:
		return v, true
	default:
		return 0, false
	}
}

// InspectGGUFHeader reads only the GGUF binary metadata header from path in
// bounded O(1) memory without reading model weight tensors.
func InspectGGUFHeader(path string) (ModelHeaderGeometry, error) {
	f, err := os.Open(path)
	if err != nil {
		return ModelHeaderGeometry{}, err
	}
	defer func() { _ = f.Close() }()
	return ParseGGUFHeader(io.LimitReader(f, ggufMaxScanBytes))
}

// ParseGGUFHeader decodes GGUF v2/v3 metadata KV pairs from r into ModelHeaderGeometry.
func ParseGGUFHeader(r io.Reader) (ModelHeaderGeometry, error) {
	br := bufio.NewReaderSize(r, 16*1024)
	var magic [4]byte
	if _, err := io.ReadFull(br, magic[:]); err != nil {
		return ModelHeaderGeometry{}, err
	}
	if string(magic[:]) != ggufMagic {
		return ModelHeaderGeometry{}, errors.New("not a GGUF file")
	}
	var version uint32
	if err := binary.Read(br, binary.LittleEndian, &version); err != nil {
		return ModelHeaderGeometry{}, err
	}
	if version < ggufMinVersion || version > ggufMaxVersion {
		return ModelHeaderGeometry{}, errors.New("unsupported GGUF version")
	}
	var tensorCount, kvCount uint64
	if err := binary.Read(br, binary.LittleEndian, &tensorCount); err != nil {
		return ModelHeaderGeometry{}, err
	}
	if err := binary.Read(br, binary.LittleEndian, &kvCount); err != nil {
		return ModelHeaderGeometry{}, err
	}
	if kvCount > ggufMaxKVCount {
		kvCount = ggufMaxKVCount
	}

	geom := ModelHeaderGeometry{Format: "gguf"}
	for i := uint64(0); i < kvCount; i++ {
		key, err := readGGUFKey(br)
		if err != nil {
			// Return any fields parsed before hitting scan limit / EOF.
			if geom.Architecture != "" || geom.ContextLength > 0 || geom.BlockCount > 0 {
				break
			}
			return ModelHeaderGeometry{}, err
		}
		var valType uint32
		if err := binary.Read(br, binary.LittleEndian, &valType); err != nil {
			if geom.Architecture != "" || geom.ContextLength > 0 || geom.BlockCount > 0 {
				break
			}
			return ModelHeaderGeometry{}, err
		}

		if key == "general.architecture" && valType == ggufTypeString {
			s, err := readGGUFString(br)
			if err != nil {
				break
			}
			geom.Architecture = strings.TrimSpace(s)
			continue
		}

		field := classifyGGUFGeometryKey(key)
		if field != "" {
			if v, ok, err := readGGUFUintOrArrayAvg(br, valType); err == nil && ok {
				applyGGUFGeometryField(&geom, field, v)
				continue
			} else if err != nil {
				break
			}
			continue
		}

		if err := skipGGUFValue(br, valType); err != nil {
			break
		}
	}

	if geom.HeadCountKV == 0 && geom.HeadCount > 0 {
		geom.HeadCountKV = geom.HeadCount
	}
	return geom, nil
}

func classifyGGUFGeometryKey(key string) string {
	switch {
	case strings.HasSuffix(key, ".context_length"):
		return "context_length"
	case strings.HasSuffix(key, ".block_count"):
		return "block_count"
	case strings.HasSuffix(key, ".embedding_length"):
		return "embedding_length"
	case strings.HasSuffix(key, ".attention.head_count"):
		return "head_count"
	case strings.HasSuffix(key, ".attention.head_count_kv"):
		return "head_count_kv"
	case strings.HasSuffix(key, ".attention.key_length"):
		return "head_dim"
	case strings.HasSuffix(key, ".expert_count"):
		return "expert_count"
	case strings.HasSuffix(key, ".expert_used_count"):
		return "expert_used_count"
	default:
		return ""
	}
}

func applyGGUFGeometryField(geom *ModelHeaderGeometry, field string, value uint64) {
	if value == 0 {
		return
	}
	switch field {
	case "context_length":
		geom.ContextLength = value
	case "block_count":
		geom.BlockCount = value
	case "embedding_length":
		geom.EmbeddingLength = value
	case "head_count":
		geom.HeadCount = value
	case "head_count_kv":
		geom.HeadCountKV = value
	case "head_dim":
		geom.HeadDim = value
	case "expert_count":
		geom.ExpertCount = value
	case "expert_used_count":
		geom.ExpertUsedCount = value
	}
}

func readGGUFKey(r *bufio.Reader) (string, error) {
	var length uint64
	if err := binary.Read(r, binary.LittleEndian, &length); err != nil {
		return "", err
	}
	if length == 0 || length > ggufMaxKeyLen {
		return "", errors.New("invalid GGUF key length")
	}
	buf := make([]byte, length)
	if _, err := io.ReadFull(r, buf); err != nil {
		return "", err
	}
	return string(buf), nil
}

func readGGUFString(r *bufio.Reader) (string, error) {
	var length uint64
	if err := binary.Read(r, binary.LittleEndian, &length); err != nil {
		return "", err
	}
	if length > ggufMaxStringReadLen {
		if err := discardExact(r, length); err != nil {
			return "", err
		}
		return "", nil
	}
	buf := make([]byte, length)
	if _, err := io.ReadFull(r, buf); err != nil {
		return "", err
	}
	return string(buf), nil
}

func readGGUFScalarUint(r *bufio.Reader, valType uint32) (uint64, bool, error) {
	switch valType {
	case ggufTypeUint8:
		var v uint8
		err := binary.Read(r, binary.LittleEndian, &v)
		return uint64(v), err == nil, err
	case ggufTypeInt8:
		var v int8
		err := binary.Read(r, binary.LittleEndian, &v)
		if err != nil || v < 0 {
			return 0, false, err
		}
		return uint64(v), true, nil
	case ggufTypeUint16:
		var v uint16
		err := binary.Read(r, binary.LittleEndian, &v)
		return uint64(v), err == nil, err
	case ggufTypeInt16:
		var v int16
		err := binary.Read(r, binary.LittleEndian, &v)
		if err != nil || v < 0 {
			return 0, false, err
		}
		return uint64(v), true, nil
	case ggufTypeUint32:
		var v uint32
		err := binary.Read(r, binary.LittleEndian, &v)
		return uint64(v), err == nil, err
	case ggufTypeInt32:
		var v int32
		err := binary.Read(r, binary.LittleEndian, &v)
		if err != nil || v < 0 {
			return 0, false, err
		}
		return uint64(v), true, nil
	case ggufTypeUint64:
		var v uint64
		err := binary.Read(r, binary.LittleEndian, &v)
		return v, err == nil, err
	case ggufTypeInt64:
		var v int64
		err := binary.Read(r, binary.LittleEndian, &v)
		if err != nil || v < 0 {
			return 0, false, err
		}
		return uint64(v), true, nil
	default:
		return 0, false, skipGGUFValue(r, valType)
	}
}

func readGGUFUintOrArrayAvg(r *bufio.Reader, valType uint32) (uint64, bool, error) {
	if valType != ggufTypeArray {
		return readGGUFScalarUint(r, valType)
	}
	var elemType uint32
	if err := binary.Read(r, binary.LittleEndian, &elemType); err != nil {
		return 0, false, err
	}
	var count uint64
	if err := binary.Read(r, binary.LittleEndian, &count); err != nil {
		return 0, false, err
	}
	if count > ggufMaxArrayElements {
		return 0, false, errors.New("GGUF array exceeds element cap")
	}
	var sum, nonZero uint64
	for i := uint64(0); i < count; i++ {
		v, ok, err := readGGUFScalarUint(r, elemType)
		if err != nil {
			return 0, false, err
		}
		if ok && v > 0 {
			sum += v
			nonZero++
		}
	}
	if nonZero == 0 {
		return 0, false, nil
	}
	return uint64(math.Round(float64(sum) / float64(nonZero))), true, nil
}

func ggufScalarSize(valType uint32) (uint64, bool) {
	switch valType {
	case ggufTypeUint8, ggufTypeInt8, ggufTypeBool:
		return 1, true
	case ggufTypeUint16, ggufTypeInt16:
		return 2, true
	case ggufTypeUint32, ggufTypeInt32, ggufTypeFloat32:
		return 4, true
	case ggufTypeUint64, ggufTypeInt64, ggufTypeFloat64:
		return 8, true
	default:
		return 0, false
	}
}

func skipGGUFValue(r *bufio.Reader, valType uint32) error {
	if size, ok := ggufScalarSize(valType); ok {
		return discardExact(r, size)
	}
	switch valType {
	case ggufTypeString:
		var length uint64
		if err := binary.Read(r, binary.LittleEndian, &length); err != nil {
			return err
		}
		return discardExact(r, length)
	case ggufTypeArray:
		var elemType uint32
		if err := binary.Read(r, binary.LittleEndian, &elemType); err != nil {
			return err
		}
		var count uint64
		if err := binary.Read(r, binary.LittleEndian, &count); err != nil {
			return err
		}
		if count > ggufMaxArrayElements {
			return errors.New("GGUF array exceeds skip cap")
		}
		if elemSize, ok := ggufScalarSize(elemType); ok {
			return discardExact(r, elemSize*count)
		}
		for i := uint64(0); i < count; i++ {
			if err := skipGGUFValue(r, elemType); err != nil {
				return err
			}
		}
		return nil
	default:
		return errors.New("unknown GGUF value type")
	}
}

func discardExact(r *bufio.Reader, n uint64) error {
	for n > 0 {
		step := int(min(n, 32*1024))
		discarded, err := r.Discard(step)
		if err != nil {
			return err
		}
		n -= uint64(discarded)
	}
	return nil
}
