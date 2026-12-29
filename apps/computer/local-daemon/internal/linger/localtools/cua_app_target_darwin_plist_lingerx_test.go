package localtools

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"runtime"
	"strings"
	"testing"
	"time"
	"unicode/utf16"
	"unsafe"
)

func encodeBplistLenForTest(highNibble byte, count int) []byte {
	switch {
	case count < 0x0F:
		return []byte{highNibble | byte(count)}
	case count <= 0xFF:
		return []byte{highNibble | 0x0F, 0x10, byte(count)}
	case count <= 0xFFFF:
		out := []byte{highNibble | 0x0F, 0x11, 0, 0}
		binary.BigEndian.PutUint16(out[2:], uint16(count))
		return out
	default:
		out := []byte{highNibble | 0x0F, 0x12, 0, 0, 0, 0}
		binary.BigEndian.PutUint32(out[2:], uint32(count))
		return out
	}
}

func encodeBplistASCIIForTest(s string) []byte {
	hdr := encodeBplistLenForTest(0x50, len(s))
	return append(hdr, s...)
}

func encodeBplistUTF8ForTest(s string) []byte {
	hdr := encodeBplistLenForTest(0x70, len(s))
	return append(hdr, s...)
}

func encodeBplistUTF16BEUnitsForTest(units []uint16) []byte {
	hdr := encodeBplistLenForTest(0x60, len(units))
	raw := make([]byte, len(hdr)+len(units)*2)
	copy(raw, hdr)
	for i, u := range units {
		binary.BigEndian.PutUint16(raw[len(hdr)+i*2:], u)
	}
	return raw
}

func encodeBplistUTF16BEStringForTest(s string) []byte {
	return encodeBplistUTF16BEUnitsForTest(utf16.Encode([]rune(s)))
}

func encodeBplistRepeatedUTF16BEForTest(unitCount int, codeUnit uint16) []byte {
	hdr := encodeBplistLenForTest(0x60, unitCount)
	raw := make([]byte, len(hdr)+unitCount*2)
	copy(raw, hdr)
	for i := range unitCount {
		binary.BigEndian.PutUint16(raw[len(hdr)+i*2:], codeUnit)
	}
	return raw
}

// buildRawBplist00 assembles a bplist00 payload from raw object bodies and a
// root dictionary specified as (keyRef, valRef) pairs. Optional offsetOverrides
// remap specific object indices in the offset table to another object's byte
// offset (to test offset-table aliasing across distinct object refs).
func buildRawBplist00(otherObjs [][]byte, keyRefs, valRefs []int, offsetOverrides map[int]int) []byte {
	numObjects := 1 + len(otherObjs)
	objRefSize := 1
	if numObjects > 255 {
		objRefSize = 2
	}
	dictHdr := encodeBplistLenForTest(0xD0, len(keyRefs))
	dictBody := make([]byte, 0, len(dictHdr)+len(keyRefs)*2*objRefSize)
	dictBody = append(dictBody, dictHdr...)
	writeRef := func(ref int) {
		if objRefSize == 1 {
			dictBody = append(dictBody, byte(ref))
		} else {
			dictBody = binary.BigEndian.AppendUint16(dictBody, uint16(ref))
		}
	}
	for _, r := range keyRefs {
		writeRef(r)
	}
	for _, r := range valRefs {
		writeRef(r)
	}

	objs := make([][]byte, 0, numObjects)
	objs = append(objs, dictBody)
	objs = append(objs, otherObjs...)

	var buf bytes.Buffer
	buf.WriteString("bplist00")
	offsets := make([]int, len(objs))
	for i, obj := range objs {
		offsets[i] = buf.Len()
		buf.Write(obj)
	}
	for dst, src := range offsetOverrides {
		offsets[dst] = offsets[src]
	}

	offsetTableOffset := buf.Len()
	offsetIntSize := 1
	if offsetTableOffset > 255 {
		offsetIntSize = 2
	}
	if offsetTableOffset > 65535 {
		offsetIntSize = 4
	}
	for _, off := range offsets {
		switch offsetIntSize {
		case 1:
			buf.WriteByte(byte(off))
		case 2:
			var b [2]byte
			binary.BigEndian.PutUint16(b[:], uint16(off))
			buf.Write(b[:])
		case 4:
			var b [4]byte
			binary.BigEndian.PutUint32(b[:], uint32(off))
			buf.Write(b[:])
		}
	}
	var trailer [32]byte
	trailer[6] = byte(offsetIntSize)
	trailer[7] = byte(objRefSize)
	binary.BigEndian.PutUint64(trailer[8:16], uint64(len(objs)))
	binary.BigEndian.PutUint64(trailer[16:24], 0)
	binary.BigEndian.PutUint64(trailer[24:32], uint64(offsetTableOffset))
	buf.Write(trailer[:])
	return buf.Bytes()
}

func measureTotalAllocAndTime(fn func()) (allocBytes uint64, elapsed time.Duration) {
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	start := time.Now()
	fn()
	elapsed = time.Since(start)
	runtime.ReadMemStats(&after)
	if after.TotalAlloc >= before.TotalAlloc {
		allocBytes = after.TotalAlloc - before.TotalAlloc
	}
	return allocBytes, elapsed
}

func TestParseDarwinBinaryPlistAliasBombBounded(t *testing.T) {
	const (
		dictEntries  = 4096
		bombUnits    = 65536
		maxAllocByte = 2 << 20 // 2 MiB ceiling (was 5.38 GiB before fix)
		maxElapsed   = 100 * time.Millisecond
	)

	t.Run("exact_136KiB_unwanted_key_ascii_u16_alias_bomb", func(t *testing.T) {
		keyRefs := make([]int, dictEntries)
		valRefs := make([]int, dictEntries)
		for i := range dictEntries {
			keyRefs[i] = 1
			valRefs[i] = 1
		}
		payload := buildRawBplist00(
			[][]byte{encodeBplistRepeatedUTF16BEForTest(bombUnits, 0x0041)},
			keyRefs, valRefs, nil,
		)
		if len(payload) != 139322 {
			t.Fatalf("payload len = %d, want exact 139322 bytes", len(payload))
		}
		var (
			got map[string]string
			ok  bool
		)
		allocBytes, elapsed := measureTotalAllocAndTime(func() {
			got, ok = parseDarwinBinaryPlistStringMap(payload)
		})
		t.Logf("inputBytes=%d ok=%v entries=%d totalAlloc=%d ratio=%.4fx elapsed=%v",
			len(payload), ok, len(got), allocBytes, float64(allocBytes)/float64(len(payload)), elapsed)
		if !ok || len(got) != 0 {
			t.Fatalf("parseDarwinBinaryPlistStringMap() = (%+v, %v), want (empty, true)", got, ok)
		}
		if allocBytes >= maxAllocByte {
			t.Fatalf("TotalAlloc = %d bytes, want < %d bytes", allocBytes, maxAllocByte)
		}
		if elapsed >= maxElapsed {
			t.Fatalf("elapsed = %v, want < %v", elapsed, maxElapsed)
		}
	})

	t.Run("exact_136KiB_unwanted_key_3byte_u16_alias_bomb", func(t *testing.T) {
		keyRefs := make([]int, dictEntries)
		valRefs := make([]int, dictEntries)
		for i := range dictEntries {
			keyRefs[i] = 1
			valRefs[i] = 1
		}
		payload := buildRawBplist00(
			[][]byte{encodeBplistRepeatedUTF16BEForTest(bombUnits, 0x4E2D)},
			keyRefs, valRefs, nil,
		)
		if len(payload) != 139322 {
			t.Fatalf("payload len = %d, want exact 139322 bytes", len(payload))
		}
		var (
			got map[string]string
			ok  bool
		)
		allocBytes, elapsed := measureTotalAllocAndTime(func() {
			got, ok = parseDarwinBinaryPlistStringMap(payload)
		})
		t.Logf("inputBytes=%d ok=%v entries=%d totalAlloc=%d ratio=%.4fx elapsed=%v",
			len(payload), ok, len(got), allocBytes, float64(allocBytes)/float64(len(payload)), elapsed)
		if !ok || len(got) != 0 {
			t.Fatalf("parseDarwinBinaryPlistStringMap() = (%+v, %v), want (empty, true)", got, ok)
		}
		if allocBytes >= maxAllocByte {
			t.Fatalf("TotalAlloc = %d bytes, want < %d bytes", allocBytes, maxAllocByte)
		}
		if elapsed >= maxElapsed {
			t.Fatalf("elapsed = %v, want < %v", elapsed, maxElapsed)
		}
	})

	t.Run("repeated_wanted_key_oversized_u16_value_alias_bomb", func(t *testing.T) {
		keyRefs := make([]int, dictEntries)
		valRefs := make([]int, dictEntries)
		for i := range dictEntries {
			keyRefs[i] = 1
			valRefs[i] = 2
		}
		payload := buildRawBplist00(
			[][]byte{
				encodeBplistASCIIForTest("CFBundleDisplayName"),
				encodeBplistRepeatedUTF16BEForTest(bombUnits, 0x4E2D),
			},
			keyRefs, valRefs, nil,
		)
		var (
			got map[string]string
			ok  bool
		)
		allocBytes, elapsed := measureTotalAllocAndTime(func() {
			got, ok = parseDarwinBinaryPlistStringMap(payload)
		})
		t.Logf("inputBytes=%d ok=%v totalAlloc=%d ratio=%.4fx elapsed=%v",
			len(payload), ok, allocBytes, float64(allocBytes)/float64(len(payload)), elapsed)
		if ok || got != nil {
			t.Fatalf("parseDarwinBinaryPlistStringMap() = (%+v, %v), want (nil, false)", got, ok)
		}
		if allocBytes >= maxAllocByte {
			t.Fatalf("TotalAlloc = %d bytes, want < %d bytes", allocBytes, maxAllocByte)
		}
		if elapsed >= maxElapsed {
			t.Fatalf("elapsed = %v, want < %v", elapsed, maxElapsed)
		}
	})

	t.Run("repeated_wanted_key_inbounds_u16_value_memoized_once", func(t *testing.T) {
		keyRefs := make([]int, dictEntries)
		valRefs := make([]int, dictEntries)
		for i := range dictEntries {
			keyRefs[i] = 1
			valRefs[i] = 2
		}
		const unitCount = 1300
		payload := buildRawBplist00(
			[][]byte{
				encodeBplistASCIIForTest("CFBundleDisplayName"),
				encodeBplistRepeatedUTF16BEForTest(unitCount, 0x4E2D),
			},
			keyRefs, valRefs, nil,
		)
		var (
			got map[string]string
			ok  bool
		)
		allocBytes, elapsed := measureTotalAllocAndTime(func() {
			got, ok = parseDarwinBinaryPlistStringMap(payload)
		})
		t.Logf("inputBytes=%d ok=%v valLen=%d totalAlloc=%d elapsed=%v",
			len(payload), ok, len(got["CFBundleDisplayName"]), allocBytes, elapsed)
		wantVal := strings.Repeat("\u4e2d", unitCount)
		if !ok || got["CFBundleDisplayName"] != wantVal {
			t.Fatalf("unexpected result: ok=%v len=%d wantLen=%d", ok, len(got["CFBundleDisplayName"]), len(wantVal))
		}
		if allocBytes >= maxAllocByte {
			t.Fatalf("TotalAlloc = %d bytes, want < %d bytes", allocBytes, maxAllocByte)
		}
		if elapsed >= maxElapsed {
			t.Fatalf("elapsed = %v, want < %v", elapsed, maxElapsed)
		}
	})

	t.Run("distinct_valRefs_offset_table_alias_memoized_by_offset", func(t *testing.T) {
		const unitCount = 1300
		otherObjs := make([][]byte, 1+dictEntries)
		otherObjs[0] = encodeBplistASCIIForTest("CFBundleDisplayName")
		otherObjs[1] = encodeBplistRepeatedUTF16BEForTest(unitCount, 0x4E2D)
		overrides := make(map[int]int, dictEntries-1)
		keyRefs := make([]int, dictEntries)
		valRefs := make([]int, dictEntries)
		for i := range dictEntries {
			objIdx := 2 + i
			if i > 0 {
				otherObjs[objIdx-1] = []byte{0x09}
				overrides[objIdx] = 2
			}
			keyRefs[i] = 1
			valRefs[i] = objIdx
		}
		payload := buildRawBplist00(otherObjs, keyRefs, valRefs, overrides)

		var (
			got map[string]string
			ok  bool
		)
		allocBytes, elapsed := measureTotalAllocAndTime(func() {
			got, ok = parseDarwinBinaryPlistStringMap(payload)
		})
		t.Logf("inputBytes=%d ok=%v totalAlloc=%d elapsed=%v", len(payload), ok, allocBytes, elapsed)
		wantVal := strings.Repeat("\u4e2d", unitCount)
		if !ok || got["CFBundleDisplayName"] != wantVal {
			t.Fatalf("unexpected result: ok=%v len=%d", ok, len(got["CFBundleDisplayName"]))
		}
		if allocBytes >= maxAllocByte {
			t.Fatalf("TotalAlloc = %d bytes, want < %d bytes", allocBytes, maxAllocByte)
		}
		if elapsed >= maxElapsed {
			t.Fatalf("elapsed = %v, want < %v", elapsed, maxElapsed)
		}
	})

	t.Run("wanted_keys_sharing_oversized_alias_rejected", func(t *testing.T) {
		wantedKeys := []string{
			"CFBundleIdentifier",
			"CFBundleDisplayName",
			"CFBundleDisplayName-macos",
			"CFBundleName",
			"CFBundleName-macos",
			"CFBundleExecutable",
		}
		otherObjs := make([][]byte, 0, len(wantedKeys)+1)
		keyRefs := make([]int, 0, len(wantedKeys))
		valRefs := make([]int, 0, len(wantedKeys))
		for i, k := range wantedKeys {
			otherObjs = append(otherObjs, encodeBplistASCIIForTest(k))
			keyRefs = append(keyRefs, 1+i)
			valRefs = append(valRefs, 1+len(wantedKeys))
		}
		otherObjs = append(otherObjs, encodeBplistRepeatedUTF16BEForTest(bombUnits, 0x0041))
		payload := buildRawBplist00(otherObjs, keyRefs, valRefs, nil)

		var (
			got map[string]string
			ok  bool
		)
		allocBytes, elapsed := measureTotalAllocAndTime(func() {
			got, ok = parseDarwinBinaryPlistStringMap(payload)
		})
		if ok || got != nil {
			t.Fatalf("expected fail-closed on oversized wanted value alias, got (%+v, %v)", got, ok)
		}
		if allocBytes >= maxAllocByte {
			t.Fatalf("TotalAlloc = %d bytes, want < %d bytes", allocBytes, maxAllocByte)
		}
		if elapsed >= maxElapsed {
			t.Fatalf("elapsed = %v, want < %v", elapsed, maxElapsed)
		}
	})
}

func TestParseDarwinBinaryPlistDistinctObjectBudgetBombs(t *testing.T) {
	const (
		maxAllocByte = 2 << 20
		maxElapsed   = 100 * time.Millisecond
	)

	t.Run("distinct_medium_strings_exceed_cumulative_byte_budget", func(t *testing.T) {
		const count = 24
		otherObjs := make([][]byte, 0, 1+count)
		otherObjs = append(otherObjs, encodeBplistASCIIForTest("CFBundleDisplayName"))
		keyRefs := make([]int, 0, count)
		valRefs := make([]int, 0, count)
		for i := range count {
			val := fmt.Sprintf("%04d%s", i, strings.Repeat("\u4e2d", 1196))
			otherObjs = append(otherObjs, encodeBplistUTF16BEStringForTest(val))
			keyRefs = append(keyRefs, 1)
			valRefs = append(valRefs, 2+i)
		}
		payload := buildRawBplist00(otherObjs, keyRefs, valRefs, nil)

		var (
			got map[string]string
			ok  bool
		)
		allocBytes, elapsed := measureTotalAllocAndTime(func() {
			got, ok = parseDarwinBinaryPlistStringMap(payload)
		})
		if ok || got != nil {
			t.Fatalf("expected cumulative decode budget rejection, got (%+v, %v)", got, ok)
		}
		if allocBytes >= maxAllocByte {
			t.Fatalf("TotalAlloc = %d bytes, want < %d bytes", allocBytes, maxAllocByte)
		}
		if elapsed >= maxElapsed {
			t.Fatalf("elapsed = %v, want < %v", elapsed, maxElapsed)
		}
	})

	t.Run("distinct_tiny_strings_exceed_object_decode_budget", func(t *testing.T) {
		const count = maxDarwinPlistDecodedObjects + 16
		otherObjs := make([][]byte, 0, 1+count)
		otherObjs = append(otherObjs, encodeBplistASCIIForTest("CFBundleDisplayName"))
		keyRefs := make([]int, 0, count)
		valRefs := make([]int, 0, count)
		for i := range count {
			otherObjs = append(otherObjs, encodeBplistASCIIForTest(fmt.Sprintf("v%d", i)))
			keyRefs = append(keyRefs, 1)
			valRefs = append(valRefs, 2+i)
		}
		payload := buildRawBplist00(otherObjs, keyRefs, valRefs, nil)

		var (
			got map[string]string
			ok  bool
		)
		allocBytes, elapsed := measureTotalAllocAndTime(func() {
			got, ok = parseDarwinBinaryPlistStringMap(payload)
		})
		if ok || got != nil {
			t.Fatalf("expected distinct object budget rejection, got (%+v, %v)", got, ok)
		}
		if allocBytes >= maxAllocByte {
			t.Fatalf("TotalAlloc = %d bytes, want < %d bytes", allocBytes, maxAllocByte)
		}
		if elapsed >= maxElapsed {
			t.Fatalf("elapsed = %v, want < %v", elapsed, maxElapsed)
		}
	})

	t.Run("many_distinct_unwanted_keys_and_values_skipped_zero_value_decode", func(t *testing.T) {
		const unwantedCount = 512
		otherObjs := make([][]byte, 0, unwantedCount*2+2)
		keyRefs := make([]int, 0, unwantedCount+1)
		valRefs := make([]int, 0, unwantedCount+1)
		for i := range unwantedCount {
			k := fmt.Sprintf("CFBundleFakeKey%03d", i)
			otherObjs = append(otherObjs, encodeBplistUTF16BEStringForTest(k))
			keyRefs = append(keyRefs, len(otherObjs))
			otherObjs = append(otherObjs, encodeBplistRepeatedUTF16BEForTest(500, 0x4E2D))
			valRefs = append(valRefs, len(otherObjs))
		}
		otherObjs = append(otherObjs, encodeBplistASCIIForTest("CFBundleIdentifier"))
		keyRefs = append(keyRefs, len(otherObjs))
		otherObjs = append(otherObjs, encodeBplistASCIIForTest("com.example.unwanted-skip"))
		valRefs = append(valRefs, len(otherObjs))

		payload := buildRawBplist00(otherObjs, keyRefs, valRefs, nil)
		var (
			got map[string]string
			ok  bool
		)
		allocBytes, elapsed := measureTotalAllocAndTime(func() {
			got, ok = parseDarwinBinaryPlistStringMap(payload)
		})
		if !ok || got["CFBundleIdentifier"] != "com.example.unwanted-skip" || len(got) != 1 {
			t.Fatalf("unexpected parsed map: (%+v, %v)", got, ok)
		}
		if allocBytes >= maxAllocByte {
			t.Fatalf("TotalAlloc = %d bytes, want < %d bytes", allocBytes, maxAllocByte)
		}
		if elapsed >= maxElapsed {
			t.Fatalf("elapsed = %v, want < %v", elapsed, maxElapsed)
		}
	})
}

func TestParseDarwinBinaryPlistExactBudgetBoundariesAndPreDecodeCap(t *testing.T) {
	buildRepeatedDistinct := func(n, valLen int) ([]byte, string) {
		otherObjs := make([][]byte, 0, 1+n)
		otherObjs = append(otherObjs, encodeBplistASCIIForTest("CFBundleDisplayName"))
		keyRefs := make([]int, 0, n)
		valRefs := make([]int, 0, n)
		var last string
		for i := range n {
			prefix := fmt.Sprintf("%04d", i)
			last = prefix + strings.Repeat("A", valLen-len(prefix))
			otherObjs = append(otherObjs, encodeBplistASCIIForTest(last))
			keyRefs = append(keyRefs, 1)
			valRefs = append(valRefs, 2+i)
		}
		return buildRawBplist00(otherObjs, keyRefs, valRefs, nil), last
	}

	t.Run("exact_8x4096_accepted_and_last_duplicate_wins", func(t *testing.T) {
		payload, wantLast := buildRepeatedDistinct(8, maxDarwinPlistValueBytes)
		got, ok := parseDarwinBinaryPlistStringMap(payload)
		if !ok || got["CFBundleDisplayName"] != wantLast {
			t.Fatalf("8x4096 boundary failed: ok=%v len=%d", ok, len(got["CFBundleDisplayName"]))
		}
	})

	t.Run("exact_64x512_accepted_and_last_duplicate_wins", func(t *testing.T) {
		payload, wantLast := buildRepeatedDistinct(maxDarwinPlistDecodedObjects, 512)
		got, ok := parseDarwinBinaryPlistStringMap(payload)
		if !ok || got["CFBundleDisplayName"] != wantLast {
			t.Fatalf("64x512 boundary failed: ok=%v len=%d", ok, len(got["CFBundleDisplayName"]))
		}
	})

	t.Run("over_budget_by_1_byte_fails_closed_before_decoding_extra_value", func(t *testing.T) {
		// 7 * 4096 + 3996 = 32668 bytes used (100 bytes remaining).
		// 9th object is a 101-byte ASCII string (fits per-value cap, exceeds remaining by +1 byte).
		otherObjs := make([][]byte, 0, 10)
		otherObjs = append(otherObjs, encodeBplistASCIIForTest("CFBundleDisplayName"))
		keyRefs := make([]int, 0, 9)
		valRefs := make([]int, 0, 9)
		for i := range 7 {
			val := fmt.Sprintf("%04d%s", i, strings.Repeat("B", maxDarwinPlistValueBytes-4))
			otherObjs = append(otherObjs, encodeBplistASCIIForTest(val))
			keyRefs = append(keyRefs, 1)
			valRefs = append(valRefs, len(otherObjs))
		}
		otherObjs = append(otherObjs, encodeBplistASCIIForTest("0007"+strings.Repeat("C", 3996-4)))
		keyRefs = append(keyRefs, 1)
		valRefs = append(valRefs, len(otherObjs))

		// Remaining is 100 bytes; 101 bytes must fail closed.
		otherObjs = append(otherObjs, encodeBplistASCIIForTest(strings.Repeat("D", 101)))
		keyRefs = append(keyRefs, 1)
		valRefs = append(valRefs, len(otherObjs))

		payload := buildRawBplist00(otherObjs, keyRefs, valRefs, nil)
		if got, ok := parseDarwinBinaryPlistStringMap(payload); ok || got != nil {
			t.Fatalf("expected +1 byte over 32 KiB budget to fail closed, got (%+v, %v)", got, ok)
		}
	})

	t.Run("over_budget_by_1_object_fails_closed_before_decoding_65th_value", func(t *testing.T) {
		payload, _ := buildRepeatedDistinct(maxDarwinPlistDecodedObjects+1, 512)
		if got, ok := parseDarwinBinaryPlistStringMap(payload); ok || got != nil {
			t.Fatalf("expected 65th distinct object to fail closed, got (%+v, %v)", got, ok)
		}
	})

	t.Run("remaining_budget_prevents_decoding_large_utf16_trailing_value", func(t *testing.T) {
		// Fill 32,668 bytes (100 bytes remaining), then append a 1,300-unit CJK UTF-16BE value.
		// Pre-decode cap (100 B) must reject without decoding the 3,900-byte UTF-16BE string.
		otherObjs := make([][]byte, 0, 10)
		otherObjs = append(otherObjs, encodeBplistASCIIForTest("CFBundleDisplayName"))
		keyRefs := make([]int, 0, 9)
		valRefs := make([]int, 0, 9)
		for i := range 7 {
			val := fmt.Sprintf("%04d%s", i, strings.Repeat("E", maxDarwinPlistValueBytes-4))
			otherObjs = append(otherObjs, encodeBplistASCIIForTest(val))
			keyRefs = append(keyRefs, 1)
			valRefs = append(valRefs, len(otherObjs))
		}
		otherObjs = append(otherObjs, encodeBplistASCIIForTest("0007"+strings.Repeat("F", 3996-4)))
		keyRefs = append(keyRefs, 1)
		valRefs = append(valRefs, len(otherObjs))
		otherObjs = append(otherObjs, encodeBplistRepeatedUTF16BEForTest(1300, 0x4E2D))
		keyRefs = append(keyRefs, 1)
		valRefs = append(valRefs, len(otherObjs))

		payload := buildRawBplist00(otherObjs, keyRefs, valRefs, nil)
		var (
			got map[string]string
			ok  bool
		)
		allocBytes, _ := measureTotalAllocAndTime(func() {
			got, ok = parseDarwinBinaryPlistStringMap(payload)
		})
		if ok || got != nil {
			t.Fatalf("expected remaining-budget pre-decode cap rejection, got (%+v, %v)", got, ok)
		}
		// 8 decoded strings total 32,668 bytes + tiny maps; no 3,900-byte 9th decode should occur.
		if allocBytes >= 48<<10 {
			t.Fatalf("TotalAlloc = %d bytes, want < 48 KiB without over-decoding trailing value", allocBytes)
		}
	})
}

func TestParseDarwinBinaryPlistSingleOversizedAndBoundaryStrings(t *testing.T) {
	t.Run("oversized_wanted_ascii_value_rejected", func(t *testing.T) {
		payload := buildRawBplist00(
			[][]byte{
				encodeBplistASCIIForTest("CFBundleIdentifier"),
				encodeBplistASCIIForTest("com.example.app"),
				encodeBplistASCIIForTest("CFBundleDisplayName"),
				encodeBplistASCIIForTest(strings.Repeat("A", maxDarwinPlistValueBytes+1)),
			},
			[]int{1, 3}, []int{2, 4}, nil,
		)
		if got, ok := parseDarwinBinaryPlistStringMap(payload); ok || got != nil {
			t.Fatalf("expected oversized ASCII wanted value rejection, got (%+v, %v)", got, ok)
		}
	})

	t.Run("oversized_wanted_utf16_utf8_expansion_rejected", func(t *testing.T) {
		payload := buildRawBplist00(
			[][]byte{
				encodeBplistASCIIForTest("CFBundleDisplayName"),
				encodeBplistRepeatedUTF16BEForTest(1366, 0x4E2D),
			},
			[]int{1}, []int{2}, nil,
		)
		if got, ok := parseDarwinBinaryPlistStringMap(payload); ok || got != nil {
			t.Fatalf("expected oversized UTF-16BE UTF-8 expansion rejection, got (%+v, %v)", got, ok)
		}
	})

	t.Run("oversized_wanted_utf16_64k_units_rejected", func(t *testing.T) {
		payload := buildRawBplist00(
			[][]byte{
				encodeBplistASCIIForTest("CFBundleDisplayName"),
				encodeBplistRepeatedUTF16BEForTest(65536, 0x0041),
			},
			[]int{1}, []int{2}, nil,
		)
		if got, ok := parseDarwinBinaryPlistStringMap(payload); ok || got != nil {
			t.Fatalf("expected 65536-unit UTF-16BE wanted value rejection, got (%+v, %v)", got, ok)
		}
	})

	t.Run("boundary_max_valid_ascii_and_utf16_values_accepted", func(t *testing.T) {
		exactASCII := strings.Repeat("A", maxDarwinPlistValueBytes)
		exactCJK := strings.Repeat("\u4e2d", maxDarwinPlistValueBytes/3)
		payload := buildRawBplist00(
			[][]byte{
				encodeBplistASCIIForTest("CFBundleIdentifier"),
				encodeBplistASCIIForTest(exactASCII),
				encodeBplistASCIIForTest("CFBundleDisplayName"),
				encodeBplistUTF16BEStringForTest(exactCJK),
			},
			[]int{1, 3}, []int{2, 4}, nil,
		)
		got, ok := parseDarwinBinaryPlistStringMap(payload)
		if !ok || got["CFBundleIdentifier"] != exactASCII || got["CFBundleDisplayName"] != exactCJK {
			t.Fatalf("boundary valid values failed: ok=%v idLen=%d nameLen=%d",
				ok, len(got["CFBundleIdentifier"]), len(got["CFBundleDisplayName"]))
		}
	})

	t.Run("oversized_unwanted_key_and_unwanted_value_skipped_without_decoding", func(t *testing.T) {
		payload := buildRawBplist00(
			[][]byte{
				encodeBplistRepeatedUTF16BEForTest(65536, 0x4E2D),
				encodeBplistASCIIForTest(strings.Repeat("X", 65536)),
				encodeBplistASCIIForTest("NSHumanReadableCopyright"),
				encodeBplistRepeatedUTF16BEForTest(32768, 0x0042),
				encodeBplistASCIIForTest("CFBundleIdentifier"),
				encodeBplistASCIIForTest("com.example.giant-unwanted-ok"),
				encodeBplistASCIIForTest("CFBundleDisplayName"),
				encodeBplistUTF16BEStringForTest("App\u6d4f\u89c8\U0001F680"),
			},
			[]int{1, 3, 5, 7},
			[]int{2, 4, 6, 8},
			nil,
		)
		var (
			got map[string]string
			ok  bool
		)
		allocBytes, elapsed := measureTotalAllocAndTime(func() {
			got, ok = parseDarwinBinaryPlistStringMap(payload)
		})
		if !ok || got["CFBundleIdentifier"] != "com.example.giant-unwanted-ok" || got["CFBundleDisplayName"] != "App\u6d4f\u89c8\U0001F680" {
			t.Fatalf("unexpected parsed result: (%+v, %v)", got, ok)
		}
		if allocBytes >= 64<<10 {
			t.Fatalf("TotalAlloc = %d bytes, want < 64 KiB when skipping oversized unwanted entries", allocBytes)
		}
		if elapsed >= 50*time.Millisecond {
			t.Fatalf("elapsed = %v, want < 50ms", elapsed)
		}
	})
}

func TestParseDarwinBinaryPlistLegitimatePlutilAliasingAndEncodings(t *testing.T) {
	otherObjs := [][]byte{
		encodeBplistASCIIForTest("CFBundleIdentifier"),
		encodeBplistASCIIForTest("com.apple.Safari"),
		encodeBplistASCIIForTest("CFBundleDisplayName"),
		encodeBplistASCIIForTest("CFBundleName"),
		encodeBplistASCIIForTest("CFBundleExecutable"),
		encodeBplistASCIIForTest("Safari"),
		encodeBplistUTF16BEStringForTest("CFBundleDisplayName-macos"),
		encodeBplistUTF16BEStringForTest("Safari \u6d4f\u89c8\u5668 \U0001F680"),
		encodeBplistUTF8ForTest("CFBundleName-macos"),
		encodeBplistUTF8ForTest("Safari Mac \u00fc"),
		encodeBplistASCIIForTest("NSBluetoothAlwaysUsageDescription"),
		{0x09},
		{0x10, 0x2A},
		{0xA0},
		{0xD0},
	}
	keyRefs := []int{1, 3, 4, 5, 7, 9, 11, 13, 14}
	valRefs := []int{2, 6, 6, 6, 8, 10, 12, 14, 15}
	payload := buildRawBplist00(otherObjs, keyRefs, valRefs, nil)

	got, ok := parseDarwinBinaryPlistStringMap(payload)
	if !ok {
		t.Fatal("parseDarwinBinaryPlistStringMap rejected valid plutil-style aliased bplist00")
	}
	want := map[string]string{
		"CFBundleIdentifier":        "com.apple.Safari",
		"CFBundleDisplayName":       "Safari",
		"CFBundleName":              "Safari",
		"CFBundleExecutable":        "Safari",
		"CFBundleDisplayName-macos": "Safari \u6d4f\u89c8\u5668 \U0001F680",
		"CFBundleName-macos":        "Safari Mac \u00fc",
	}
	if len(got) != len(want) {
		t.Fatalf("got %d entries (%+v), want %d (%+v)", len(got), got, len(want), want)
	}
	for k, w := range want {
		if got[k] != w {
			t.Fatalf("got[%q] = %q, want %q", k, got[k], w)
		}
	}
	pDisplay := unsafe.StringData(got["CFBundleDisplayName"])
	pName := unsafe.StringData(got["CFBundleName"])
	pExec := unsafe.StringData(got["CFBundleExecutable"])
	if pDisplay != pName || pDisplay != pExec {
		t.Fatalf("expected aliased object refs to share Go string backing data: display=%p name=%p exec=%p",
			pDisplay, pName, pExec)
	}
}

func TestParseDarwinBinaryPlistMalformedLengthsAndSurrogates(t *testing.T) {
	t.Run("truncated_string_length_fails_closed", func(t *testing.T) {
		badStr := append(encodeBplistLenForTest(0x50, 500), "abc"...)
		payload := buildRawBplist00(
			[][]byte{
				encodeBplistASCIIForTest("CFBundleIdentifier"),
				badStr,
			},
			[]int{1}, []int{2}, nil,
		)
		if got, ok := parseDarwinBinaryPlistStringMap(payload); ok || got != nil {
			t.Fatalf("expected truncated value string to fail closed, got (%+v, %v)", got, ok)
		}
	})

	t.Run("overflow_8byte_length_fails_closed", func(t *testing.T) {
		overflowStr := []byte{0x5F, 0x13, 0x7F, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF}
		payload := buildRawBplist00(
			[][]byte{
				encodeBplistASCIIForTest("CFBundleIdentifier"),
				overflowStr,
			},
			[]int{1}, []int{2}, nil,
		)
		if got, ok := parseDarwinBinaryPlistStringMap(payload); ok || got != nil {
			t.Fatalf("expected MaxInt64 string length to fail closed, got (%+v, %v)", got, ok)
		}
	})

	t.Run("negative_8byte_length_fails_closed", func(t *testing.T) {
		negStr := []byte{0x5F, 0x13, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01}
		payload := buildRawBplist00(
			[][]byte{
				encodeBplistASCIIForTest("CFBundleIdentifier"),
				negStr,
			},
			[]int{1}, []int{2}, nil,
		)
		if got, ok := parseDarwinBinaryPlistStringMap(payload); ok || got != nil {
			t.Fatalf("expected negative 8-byte string length to fail closed, got (%+v, %v)", got, ok)
		}
	})

	t.Run("utf16_unpaired_and_paired_surrogates_match_stdlib", func(t *testing.T) {
		units := []uint16{
			0x0041,
			0xD83D, 0xDE80,
			0xD83D, 0x0042,
			0xDC00,
			0xD83D,
		}
		payload := buildRawBplist00(
			[][]byte{
				encodeBplistASCIIForTest("CFBundleDisplayName"),
				encodeBplistUTF16BEUnitsForTest(units),
			},
			[]int{1}, []int{2}, nil,
		)
		got, ok := parseDarwinBinaryPlistStringMap(payload)
		want := string(utf16.Decode(units))
		if !ok || got["CFBundleDisplayName"] != want {
			t.Fatalf("surrogate decode = (%q, %v), want (%q, true)", got["CFBundleDisplayName"], ok, want)
		}
	})

	t.Run("non_string_wanted_value_skipped_without_failing_bundle", func(t *testing.T) {
		payload := buildRawBplist00(
			[][]byte{
				encodeBplistASCIIForTest("CFBundleIdentifier"),
				encodeBplistASCIIForTest("com.example.ok"),
				encodeBplistASCIIForTest("CFBundleDisplayName"),
				{0x09},
			},
			[]int{1, 3}, []int{2, 4}, nil,
		)
		got, ok := parseDarwinBinaryPlistStringMap(payload)
		if !ok || got["CFBundleIdentifier"] != "com.example.ok" || got["CFBundleDisplayName"] != "" {
			t.Fatalf("unexpected result: (%+v, %v)", got, ok)
		}
	})
}

func TestWantedDarwinPlistKeyBoundsParity(t *testing.T) {
	keys := []string{
		"CFBundleIdentifier",
		"CFBundleDisplayName",
		"CFBundleDisplayName-macos",
		"CFBundleName",
		"CFBundleName-macos",
		"CFBundleExecutable",
	}
	for _, k := range keys {
		if !isWantedDarwinPlistKey(k) {
			t.Fatalf("isWantedDarwinPlistKey(%q) = false", k)
		}
		if len(k) < minWantedDarwinPlistKeyLen || len(k) > maxWantedDarwinPlistKeyLen {
			t.Fatalf("wanted key %q len=%d outside [%d,%d]", k, len(k), minWantedDarwinPlistKeyLen, maxWantedDarwinPlistKeyLen)
		}
		got, ok := wantedDarwinPlistKeyBytes([]byte(k))
		if !ok || got != k {
			t.Fatalf("wantedDarwinPlistKeyBytes(%q) = (%q, %v), want (%q, true)", k, got, ok, k)
		}
	}
}
