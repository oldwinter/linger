package localtools

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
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
		// 1,300 3-byte CJK runes = 3,900 UTF-8 bytes (under 4 KiB ceiling).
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
		// 4,096 distinct object refs (2..4097) whose offset-table entries all
		// alias object 2's byte offset. Caching by byte offset must decode once.
		const unitCount = 1300
		otherObjs := make([][]byte, 1+dictEntries)
		otherObjs[0] = encodeBplistASCIIForTest("CFBundleDisplayName") // obj 1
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
		// 24 distinct 1,200-unit CJK strings (3,600 UTF-8 bytes each = 86.4 KiB > 32 KiB budget).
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
		const count = maxDarwinBplistDecodedObjects + 16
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
			// 18-char UTF-16BE unwanted keys (within wanted key length range) + 500-unit values.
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
		// 1,366 CJK code units -> 4,098 UTF-8 bytes (> 4,096 ceiling), even though unit count <= 4,096.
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
		exactCJK := strings.Repeat("\u4e2d", maxDarwinPlistValueBytes/3) // 1365 * 3 = 4095 bytes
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
				encodeBplistRepeatedUTF16BEForTest(65536, 0x4E2D),             // obj 1: giant UTF-16BE unwanted key
				encodeBplistASCIIForTest(strings.Repeat("X", 65536)),          // obj 2: giant ASCII unwanted value
				encodeBplistASCIIForTest("NSHumanReadableCopyright"),          // obj 3: normal unwanted key
				encodeBplistRepeatedUTF16BEForTest(32768, 0x0042),             // obj 4: giant UTF-16BE unwanted value
				encodeBplistASCIIForTest("CFBundleIdentifier"),                // obj 5
				encodeBplistASCIIForTest("com.example.giant-unwanted-ok"),     // obj 6
				encodeBplistASCIIForTest("CFBundleDisplayName"),               // obj 7
				encodeBplistUTF16BEStringForTest("App\u6d4f\u89c8\U0001F680"), // obj 8: CJK + emoji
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
	// Simulates Apple plutil -convert binary1 output:
	// - "Safari" shared via object aliasing across CFBundleDisplayName, CFBundleName, CFBundleExecutable
	// - UTF-16BE encoded wanted key ("CFBundleDisplayName-macos")
	// - UTF-8 (0x70) encoded wanted key & value ("CFBundleName-macos")
	// - UTF-16BE CJK + emoji surrogate pair + unpaired surrogate handling
	// - Non-string keys/values (bool, int, array, dict) skipped cleanly
	otherObjs := [][]byte{
		encodeBplistASCIIForTest("CFBundleIdentifier"),                           // 1
		encodeBplistASCIIForTest("com.apple.Safari"),                             // 2
		encodeBplistASCIIForTest("CFBundleDisplayName"),                          // 3
		encodeBplistASCIIForTest("CFBundleName"),                                 // 4
		encodeBplistASCIIForTest("CFBundleExecutable"),                           // 5
		encodeBplistASCIIForTest("Safari"),                                       // 6 (shared alias!)
		encodeBplistUTF16BEStringForTest("CFBundleDisplayName-macos"),            // 7 (UTF-16BE wanted key)
		encodeBplistUTF16BEStringForTest("Safari \u6d4f\u89c8\u5668 \U0001F680"), // 8 (CJK + emoji)
		encodeBplistUTF8ForTest("CFBundleName-macos"),                            // 9 (0x70 UTF-8 key)
		encodeBplistUTF8ForTest("Safari Mac \u00fc"),                             // 10 (0x70 UTF-8 val)
		encodeBplistASCIIForTest("NSBluetoothAlwaysUsageDescription"),            // 11 (unwanted >25B key)
		{0x09},       // 12 (boolean true)
		{0x10, 0x2A}, // 13 (int 42 as non-string key)
		{0xA0},       // 14 (empty array)
		{0xD0},       // 15 (empty dict)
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
	// Verify object deduplication reuses the exact same Go string backing data.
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
		// String claims 500 ASCII bytes, but payload only has 3 bytes before offset table.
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
		// 0x5F 0x13 0x7F 0xFF ... (MaxInt64 length) must not overflow pos+count.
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
			0x0041,         // 'A'
			0xD83D, 0xDE80, // valid surrogate pair U+1F680
			0xD83D, 0x0042, // lone high surrogate followed by 'B'
			0xDC00, // lone low surrogate
			0xD83D, // trailing lone high surrogate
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
				{0x09}, // boolean
			},
			[]int{1, 3}, []int{2, 4}, nil,
		)
		got, ok := parseDarwinBinaryPlistStringMap(payload)
		if !ok || got["CFBundleIdentifier"] != "com.example.ok" || got["CFBundleDisplayName"] != "" {
			t.Fatalf("unexpected result: (%+v, %v)", got, ok)
		}
	})
}

func TestParseDarwinXMLPlistAndStringsBounded(t *testing.T) {
	t.Run("xml_unwanted_huge_key_and_value_skipped", func(t *testing.T) {
		bigKey := strings.Repeat("K", 128<<10)
		bigVal := strings.Repeat("V", 128<<10)
		xmlData := []byte(fmt.Sprintf(
			`<?xml version="1.0" encoding="UTF-8"?>`+
				`<plist version="1.0"><dict>`+
				`<key>%s</key><string>%s</string>`+
				`<key>NSHumanReadableCopyright</key><string>%s</string>`+
				`<key>CFBundleIdentifier</key><string>com.example.xml</string>`+
				`<key>CFBundleDisplayName</key><string>XML App</string>`+
				`</dict></plist>`,
			bigKey, bigVal, bigVal,
		))
		got, ok := parseDarwinXMLPlistStringMap(xmlData)
		if !ok || got["CFBundleIdentifier"] != "com.example.xml" || got["CFBundleDisplayName"] != "XML App" {
			t.Fatalf("unexpected XML parse result: (%+v, %v)", got, ok)
		}
	})

	t.Run("xml_oversized_wanted_value_rejected", func(t *testing.T) {
		xmlData := []byte(fmt.Sprintf(
			`<plist version="1.0"><dict><key>CFBundleDisplayName</key><string>%s</string></dict></plist>`,
			strings.Repeat("A", maxDarwinPlistValueBytes+1),
		))
		if got, ok := parseDarwinXMLPlistStringMap(xmlData); ok || got != nil {
			t.Fatalf("expected oversized XML wanted value rejection, got (%+v, %v)", got, ok)
		}
	})

	t.Run("xml_repeated_wanted_keys_exceed_cumulative_budget", func(t *testing.T) {
		var buf strings.Builder
		buf.WriteString(`<plist version="1.0"><dict>`)
		val := strings.Repeat("A", 2048)
		for range 24 {
			fmt.Fprintf(&buf, `<key>CFBundleDisplayName</key><string>%s</string>`, val)
		}
		buf.WriteString(`</dict></plist>`)
		if got, ok := parseDarwinXMLPlistStringMap([]byte(buf.String())); ok || got != nil {
			t.Fatalf("expected XML cumulative budget rejection, got (%+v, %v)", got, ok)
		}
	})

	t.Run("xml_dtd_entity_bomb_does_not_expand", func(t *testing.T) {
		xmlBomb := []byte(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist [
  <!ENTITY a "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA">
  <!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">
]>
<plist version="1.0"><dict><key>CFBundleDisplayName</key><string>&b;</string></dict></plist>`)
		if got, ok := parseDarwinXMLPlistStringMap(xmlBomb); ok || got != nil {
			t.Fatalf("expected XML custom entity reference rejection, got (%+v, %v)", got, ok)
		}
	})

	t.Run("xml_nested_element_in_unwanted_string_rejected", func(t *testing.T) {
		badXML := []byte(`<plist version="1.0"><dict><key>Unwanted</key><string><dict/></string></dict></plist>`)
		if got, ok := parseDarwinXMLPlistStringMap(badXML); ok || got != nil {
			t.Fatalf("expected nested element inside unwanted <string> rejection, got (%+v, %v)", got, ok)
		}
	})

	t.Run("strings_bplist_bomb_does_not_fall_through_to_text", func(t *testing.T) {
		payload := buildRawBplist00(
			[][]byte{
				encodeBplistASCIIForTest("CFBundleDisplayName"),
				encodeBplistRepeatedUTF16BEForTest(65536, 0x4E2D),
			},
			[]int{1}, []int{2}, nil,
		)
		if got := parseDarwinStringsFile(payload); got != nil {
			t.Fatalf("expected rejected bplist00 in .strings to return nil, got %+v", got)
		}
	})

	t.Run("strings_oversized_wanted_value_and_budget_rejected", func(t *testing.T) {
		oversized := fmt.Sprintf("\"CFBundleDisplayName\" = \"%s\";\n", strings.Repeat("A", maxDarwinPlistValueBytes+1))
		if got := parseDarwinStringsFile([]byte(oversized)); got != nil {
			t.Fatalf("expected oversized .strings wanted value to return nil, got %+v", got)
		}

		var repeated strings.Builder
		chunk := strings.Repeat("B", 2048)
		for range 24 {
			fmt.Fprintf(&repeated, "\"CFBundleDisplayName\" = \"%s\";\n", chunk)
		}
		if got := parseDarwinStringsFile([]byte(repeated.String())); got != nil {
			t.Fatalf("expected repeated .strings budget overflow to return nil, got %+v", got)
		}
	})

	t.Run("strings_unwanted_huge_entries_skipped_and_utf16_le_be_accurate", func(t *testing.T) {
		bigVal := strings.Repeat("Z", 64<<10)
		text := fmt.Sprintf(
			"/* comment */\n\"%s\" = \"%s\";\n\"UnwantedEsc\" = \"a\\\"b\\\\c\";\nCFBundleName = \"AppName\";\n\"CFBundleDisplayName\" = \"App\\U6d4f\\U89c8 \U0001F680\";\n",
			strings.Repeat("K", 1024), bigVal,
		)
		// UTF-8
		gotUTF8 := parseDarwinStringsFile([]byte(text))
		if gotUTF8["CFBundleName"] != "AppName" || gotUTF8["CFBundleDisplayName"] != "App\u6d4f\u89c8 \U0001F680" {
			t.Fatalf("UTF-8 .strings mismatch: %+v", gotUTF8)
		}
		// UTF-16LE with BOM
		units := utf16.Encode([]rune(text))
		le := make([]byte, 2+len(units)*2)
		le[0], le[1] = 0xFF, 0xFE
		for i, u := range units {
			binary.LittleEndian.PutUint16(le[2+i*2:], u)
		}
		gotLE := parseDarwinStringsFile(le)
		if gotLE["CFBundleName"] != "AppName" || gotLE["CFBundleDisplayName"] != "App\u6d4f\u89c8 \U0001F680" {
			t.Fatalf("UTF-16LE .strings mismatch: %+v", gotLE)
		}
		// UTF-16BE with BOM
		be := make([]byte, 2+len(units)*2)
		be[0], be[1] = 0xFE, 0xFF
		for i, u := range units {
			binary.BigEndian.PutUint16(be[2+i*2:], u)
		}
		gotBE := parseDarwinStringsFile(be)
		if gotBE["CFBundleName"] != "AppName" || gotBE["CFBundleDisplayName"] != "App\u6d4f\u89c8 \U0001F680" {
			t.Fatalf("UTF-16BE .strings mismatch: %+v", gotBE)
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

func encodeUTF16WithBOMForTest(s string, order binary.ByteOrder) []byte {
	units := utf16.Encode([]rune(s))
	out := make([]byte, 2+len(units)*2)
	if order == binary.BigEndian {
		out[0], out[1] = 0xFE, 0xFF
	} else {
		out[0], out[1] = 0xFF, 0xFE
	}
	for i, u := range units {
		order.PutUint16(out[2+i*2:], u)
	}
	return out
}

func TestParseDarwinXMLPlistUTF16BOMAndCharset(t *testing.T) {
	t.Run("utf16le_bom_with_utf16_encoding_cjk_emoji_and_large_unwanted", func(t *testing.T) {
		xmlText := fmt.Sprintf(
			`<?xml version="1.0" encoding="UTF-16"?>`+"\n"+
				`<plist version="1.0"><dict>`+
				`<key>%s</key><string>%s</string>`+
				`<key>NSHumanReadableCopyright</key><string>%s</string>`+
				`<key>CFBundleIdentifier</key><string>com.apple.Safari</string>`+
				`<key>CFBundleDisplayName</key><string>Safari %s %s</string>`+
				`<key>CFBundleExecutable</key><string>Safari</string>`+
				`</dict></plist>`,
			strings.Repeat("K", 8192),
			strings.Repeat("V", 32768),
			strings.Repeat("C", 16384),
			"\u6d4f\u89c8\u5668",
			"\U0001F680",
		)
		payload := encodeUTF16WithBOMForTest(xmlText, binary.LittleEndian)
		got, ok := parseDarwinPlistStringMap(payload)
		if !ok {
			t.Fatal("parseDarwinPlistStringMap rejected valid UTF-16LE BOM XML plist")
		}
		if got["CFBundleIdentifier"] != "com.apple.Safari" ||
			got["CFBundleDisplayName"] != "Safari \u6d4f\u89c8\u5668 \U0001F680" ||
			got["CFBundleExecutable"] != "Safari" ||
			len(got) != 3 {
			t.Fatalf("unexpected UTF-16LE XML plist values: %+v", got)
		}
	})

	t.Run("utf16be_bom_with_utf16be_encoding_and_without_encoding_attr", func(t *testing.T) {
		cases := []struct {
			name   string
			prolog string
		}{
			{name: "encoding_utf16be", prolog: `<?xml version="1.0" encoding="UTF-16BE"?>`},
			{name: "encoding_utf16_lowercase", prolog: `<?xml version="1.0" encoding="utf-16"?>`},
			{name: "prolog_without_encoding", prolog: `<?xml version="1.0"?>`},
			{name: "no_prolog", prolog: ``},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				xmlText := tc.prolog +
					`<plist version="1.0"><dict>` +
					`<key>CFBundleIdentifier</key><string>com.example.utf16be</string>` +
					`<key>CFBundleDisplayName</key><string>App ` + "\u30d6\u30e9\u30a6\u30b6 \U0001F680" + `</string>` +
					`</dict></plist>`
				payload := encodeUTF16WithBOMForTest(xmlText, binary.BigEndian)
				got, ok := parseDarwinXMLPlistStringMap(payload)
				if !ok {
					t.Fatalf("parseDarwinXMLPlistStringMap(%s) rejected valid UTF-16BE XML plist", tc.name)
				}
				if got["CFBundleIdentifier"] != "com.example.utf16be" ||
					got["CFBundleDisplayName"] != "App \u30d6\u30e9\u30a6\u30b6 \U0001F680" {
					t.Fatalf("parseDarwinXMLPlistStringMap(%s) = %+v", tc.name, got)
				}
			})
		}
	})

	t.Run("utf16_xml_plist_in_strings_file_and_fail_closed_when_oversized", func(t *testing.T) {
		validXML := `  <?xml version="1.0" encoding="UTF-16"?>` +
			`<plist version="1.0"><dict>` +
			`<key>CFBundleDisplayName</key><string>Localized ` + "\u6d4f\u89c8\u5668" + `</string>` +
			`</dict></plist>`
		got := parseDarwinStringsFile(encodeUTF16WithBOMForTest(validXML, binary.LittleEndian))
		if got["CFBundleDisplayName"] != "Localized \u6d4f\u89c8\u5668" {
			t.Fatalf("parseDarwinStringsFile(UTF-16LE XML) = %+v", got)
		}

		oversizedXML := fmt.Sprintf(
			`<?xml version="1.0" encoding="UTF-16"?><plist version="1.0"><dict><key>CFBundleDisplayName</key><string>%s</string></dict></plist>`,
			strings.Repeat("A", maxDarwinPlistValueBytes+1),
		)
		if bad := parseDarwinStringsFile(encodeUTF16WithBOMForTest(oversizedXML, binary.BigEndian)); bad != nil {
			t.Fatalf("expected oversized UTF-16BE XML in .strings to return nil, got %+v", bad)
		}

		kvText := `"CFBundleDisplayName" = "Localized App";` + "\n"
		oddCases := []struct {
			name string
			data []byte
		}{
			{
				name: "odd_length_utf16le_xml_strings",
				data: append(encodeUTF16WithBOMForTest(validXML, binary.LittleEndian), 0x00),
			},
			{
				name: "odd_length_utf16be_xml_strings",
				data: append(encodeUTF16WithBOMForTest(validXML, binary.BigEndian), 0x00),
			},
			{
				name: "odd_length_utf16le_kv_strings",
				data: append(encodeUTF16WithBOMForTest(kvText, binary.LittleEndian), 0x00),
			},
			{
				name: "odd_length_utf16be_kv_strings",
				data: append(encodeUTF16WithBOMForTest(kvText, binary.BigEndian), 0x00),
			},
		}
		for _, tc := range oddCases {
			t.Run(tc.name, func(t *testing.T) {
				if bad := parseDarwinStringsFile(tc.data); bad != nil {
					t.Fatalf("parseDarwinStringsFile(%s) = %+v, want nil", tc.name, bad)
				}
			})
		}
	})

	t.Run("utf8_us_ascii_accepted_and_invalid_utf16_or_mismatched_charset_rejected", func(t *testing.T) {
		asciiXML := []byte(`<?xml version="1.0" encoding="US-ASCII"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.ascii</string></dict></plist>`)
		got, ok := parseDarwinXMLPlistStringMap(asciiXML)
		if !ok || got["CFBundleIdentifier"] != "com.example.ascii" {
			t.Fatalf("US-ASCII XML plist failed: (%+v, %v)", got, ok)
		}

		validLE := encodeUTF16WithBOMForTest(`<?xml version="1.0" encoding="UTF-16"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.x</string></dict></plist>`, binary.LittleEndian)
		validBE := encodeUTF16WithBOMForTest(`<?xml version="1.0" encoding="UTF-16"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.x</string></dict></plist>`, binary.BigEndian)

		badCases := []struct {
			name string
			data []byte
		}{
			{
				name: "odd_length_utf16le",
				data: append(append([]byte(nil), validLE...), 0x00),
			},
			{
				name: "odd_length_utf16be",
				data: append(append([]byte(nil), validBE...), 0x00),
			},
			{
				name: "bom_only_utf16le",
				data: []byte{0xFF, 0xFE},
			},
			{
				name: "bom_only_utf16be",
				data: []byte{0xFE, 0xFF},
			},
			{
				name: "utf16_declared_on_utf8_input",
				data: []byte(`<?xml version="1.0" encoding="UTF-16"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.x</string></dict></plist>`),
			},
			{
				name: "utf16le_declared_on_utf8_input",
				data: []byte(`<?xml version="1.0" encoding="UTF-16LE"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.x</string></dict></plist>`),
			},
			{
				name: "utf16be_declared_on_utf16le_bom",
				data: encodeUTF16WithBOMForTest(`<?xml version="1.0" encoding="UTF-16BE"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.x</string></dict></plist>`, binary.LittleEndian),
			},
			{
				name: "utf16le_declared_on_utf16be_bom",
				data: encodeUTF16WithBOMForTest(`<?xml version="1.0" encoding="UTF-16LE"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.x</string></dict></plist>`, binary.BigEndian),
			},
			{
				name: "unsupported_iso8859_charset",
				data: []byte(`<?xml version="1.0" encoding="ISO-8859-1"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.x</string></dict></plist>`),
			},
			{
				name: "utf16le_oversized_wanted_value",
				data: encodeUTF16WithBOMForTest(
					fmt.Sprintf(`<?xml version="1.0" encoding="UTF-16"?><plist version="1.0"><dict><key>CFBundleDisplayName</key><string>%s</string></dict></plist>`, strings.Repeat("A", maxDarwinPlistValueBytes+1)),
					binary.LittleEndian,
				),
			},
		}
		for _, tc := range badCases {
			t.Run(tc.name, func(t *testing.T) {
				if m, parsed := parseDarwinXMLPlistStringMap(tc.data); parsed || m != nil {
					t.Fatalf("parseDarwinXMLPlistStringMap(%s) = (%+v, %v), want (nil, false)", tc.name, m, parsed)
				}
			})
		}
	})

	t.Run("large_utf16le_xml_plist_unwanted_entries_linear_alloc_bound", func(t *testing.T) {
		var xmlBuf strings.Builder
		xmlBuf.WriteString(`<?xml version="1.0" encoding="UTF-16"?><plist version="1.0"><dict>`)
		unwantedKey := strings.Repeat("U", 1024)
		unwantedVal := strings.Repeat("\u4e2d", 4096)
		for range 40 {
			fmt.Fprintf(&xmlBuf, `<key>%s</key><string>%s</string>`, unwantedKey, unwantedVal)
		}
		xmlBuf.WriteString(`<key>CFBundleIdentifier</key><string>com.example.large-utf16</string>`)
		xmlBuf.WriteString(`<key>CFBundleDisplayName</key><string>Large UTF16 ` + "\u6d4f\u89c8\u5668" + `</string>`)
		xmlBuf.WriteString(`</dict></plist>`)

		payload := encodeUTF16WithBOMForTest(xmlBuf.String(), binary.LittleEndian)
		if int64(len(payload)) > maxDarwinInfoPlistBytes {
			t.Fatalf("test fixture exceeds maxDarwinInfoPlistBytes: %d", len(payload))
		}

		var (
			got map[string]string
			ok  bool
		)
		allocBytes, elapsed := measureTotalAllocAndTime(func() {
			got, ok = parseDarwinXMLPlistStringMap(payload)
		})
		ratio := float64(allocBytes) / float64(len(payload))
		t.Logf("inputBytes=%d ok=%v totalAlloc=%d ratio=%.2fx elapsed=%v", len(payload), ok, allocBytes, ratio, elapsed)
		if !ok || got["CFBundleIdentifier"] != "com.example.large-utf16" || got["CFBundleDisplayName"] != "Large UTF16 \u6d4f\u89c8\u5668" {
			t.Fatalf("unexpected large UTF-16LE XML parse result: (%+v, %v)", got, ok)
		}
		// Streaming UTF-16 decoding avoids full-document pre-allocation and stays
		// strictly below 0.5x input bytes (catching any regression back to
		// full-buffer decode).
		maxAllowedAlloc := uint64(len(payload)) / 2
		if allocBytes >= maxAllowedAlloc {
			t.Fatalf("TotalAlloc = %d bytes (%.2fx input), want < %d bytes (0.5x input)", allocBytes, ratio, maxAllowedAlloc)
		}
		if elapsed >= 2*time.Second {
			t.Fatalf("elapsed = %v, want < 2s", elapsed)
		}
	})

	t.Run("utf16_streaming_reader_one_byte_chunks_and_surrogates", func(t *testing.T) {
		units := []uint16{
			0x0041,         // 'A' (1-byte UTF-8)
			0x00F6,         // U+00F6 (2-byte UTF-8)
			0x4E2D,         // U+4E2D (3-byte UTF-8)
			0xD83D, 0xDE80, // U+1F680 (4-byte UTF-8 surrogate pair)
			0xD83D, 0x0042, // lone high surrogate followed by 'B'
			0xDC00, // lone low surrogate
			0xD83D, // trailing lone high surrogate
		}
		for _, order := range []binary.ByteOrder{binary.BigEndian, binary.LittleEndian} {
			raw := make([]byte, len(units)*2)
			for i, u := range units {
				order.PutUint16(raw[i*2:], u)
			}
			r := &utf16ToUTF8Reader{src: raw, order: order}
			var out []byte
			var one [1]byte
			for {
				n, err := r.Read(one[:])
				if n > 0 {
					out = append(out, one[:n]...)
				}
				if errors.Is(err, io.EOF) {
					break
				}
				if err != nil {
					t.Fatalf("unexpected read err: %v", err)
				}
			}
			want := string(utf16.Decode(units))
			if string(out) != want {
				t.Fatalf("1-byte streaming decode = %q, want %q", string(out), want)
			}
		}
	})
}
