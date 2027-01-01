package localtools

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"strings"
	"testing"
	"time"
	"unicode/utf16"
)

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

	t.Run("xml_exact_boundaries_and_over_budget_rejected", func(t *testing.T) {
		buildXML := func(n, valLen int) ([]byte, string) {
			var buf strings.Builder
			buf.WriteString(`<plist version="1.0"><dict>`)
			var last string
			for i := range n {
				prefix := fmt.Sprintf("%04d", i)
				last = prefix + strings.Repeat("A", valLen-len(prefix))
				fmt.Fprintf(&buf, `<key>CFBundleDisplayName</key><string>%s</string>`, last)
			}
			buf.WriteString(`</dict></plist>`)
			return []byte(buf.String()), last
		}

		// 8 * 4096 = 32768 accepted (duplicate keys keep last string value).
		xml8, want8 := buildXML(8, maxDarwinPlistValueBytes)
		if got, ok := parseDarwinXMLPlistStringMap(xml8); !ok || got["CFBundleDisplayName"] != want8 {
			t.Fatalf("XML 8x4096 failed: ok=%v len=%d", ok, len(got["CFBundleDisplayName"]))
		}

		// 64 * 512 = 32768 accepted.
		xml64, want64 := buildXML(maxDarwinPlistDecodedObjects, 512)
		if got, ok := parseDarwinXMLPlistStringMap(xml64); !ok || got["CFBundleDisplayName"] != want64 {
			t.Fatalf("XML 64x512 failed: ok=%v len=%d", ok, len(got["CFBundleDisplayName"]))
		}

		// +1 object (65 * 512) rejected before decoding 65th value.
		xml65, _ := buildXML(maxDarwinPlistDecodedObjects+1, 512)
		if got, ok := parseDarwinXMLPlistStringMap(xml65); ok || got != nil {
			t.Fatalf("expected XML 65th object rejection, got (%+v, %v)", got, ok)
		}

		// +1 byte past 32 KiB (7*4096 + 3996 + 101 = 32769) rejected via pre-decode cap.
		var overBuf strings.Builder
		overBuf.WriteString(`<plist version="1.0"><dict>`)
		for i := range 7 {
			fmt.Fprintf(&overBuf, `<key>CFBundleDisplayName</key><string>%04d%s</string>`, i, strings.Repeat("B", maxDarwinPlistValueBytes-4))
		}
		fmt.Fprintf(&overBuf, `<key>CFBundleDisplayName</key><string>0007%s</string>`, strings.Repeat("C", 3996-4))
		fmt.Fprintf(&overBuf, `<key>CFBundleDisplayName</key><string>%s</string>`, strings.Repeat("D", 101))
		overBuf.WriteString(`</dict></plist>`)
		if got, ok := parseDarwinXMLPlistStringMap([]byte(overBuf.String())); ok || got != nil {
			t.Fatalf("expected XML +1 byte over budget rejection, got (%+v, %v)", got, ok)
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

	t.Run("strings_exact_boundaries_and_over_budget_rejected", func(t *testing.T) {
		oversized := fmt.Sprintf("\"CFBundleDisplayName\" = \"%s\";\n", strings.Repeat("A", maxDarwinPlistValueBytes+1))
		if got := parseDarwinStringsFile([]byte(oversized)); got != nil {
			t.Fatalf("expected oversized .strings wanted value to return nil, got %+v", got)
		}

		buildStrings := func(n, valLen int) ([]byte, string) {
			var buf strings.Builder
			var last string
			for i := range n {
				prefix := fmt.Sprintf("%04d", i)
				last = prefix + strings.Repeat("S", valLen-len(prefix))
				fmt.Fprintf(&buf, "\"CFBundleDisplayName\" = \"%s\";\n", last)
			}
			return []byte(buf.String()), last
		}

		// 8 * 4096 = 32768 accepted.
		s8, want8 := buildStrings(8, maxDarwinPlistValueBytes)
		if got := parseDarwinStringsFile(s8); got["CFBundleDisplayName"] != want8 {
			t.Fatalf(".strings 8x4096 failed: len=%d", len(got["CFBundleDisplayName"]))
		}

		// 64 * 512 = 32768 accepted.
		s64, want64 := buildStrings(maxDarwinPlistDecodedObjects, 512)
		if got := parseDarwinStringsFile(s64); got["CFBundleDisplayName"] != want64 {
			t.Fatalf(".strings 64x512 failed: len=%d", len(got["CFBundleDisplayName"]))
		}

		// +1 object (65 * 512) rejected.
		s65, _ := buildStrings(maxDarwinPlistDecodedObjects+1, 512)
		if got := parseDarwinStringsFile(s65); got != nil {
			t.Fatalf("expected .strings 65th object rejection, got %+v", got)
		}

		// +1 byte past 32 KiB rejected.
		var overBuf strings.Builder
		for i := range 7 {
			fmt.Fprintf(&overBuf, "\"CFBundleDisplayName\" = \"%04d%s\";\n", i, strings.Repeat("B", maxDarwinPlistValueBytes-4))
		}
		fmt.Fprintf(&overBuf, "\"CFBundleDisplayName\" = \"0007%s\";\n", strings.Repeat("C", 3996-4))
		fmt.Fprintf(&overBuf, "\"CFBundleDisplayName\" = \"%s\";\n", strings.Repeat("D", 101))
		if got := parseDarwinStringsFile([]byte(overBuf.String())); got != nil {
			t.Fatalf("expected .strings +1 byte over budget rejection, got %+v", got)
		}
	})

	t.Run("strings_unwanted_huge_entries_skipped_and_utf16_le_be_accurate", func(t *testing.T) {
		bigVal := strings.Repeat("Z", 64<<10)
		text := fmt.Sprintf(
			"/* comment */\n\"%s\" = \"%s\";\n\"UnwantedEsc\" = \"a\\\"b\\\\c\";\nCFBundleName = \"AppName\";\n\"CFBundleDisplayName\" = \"App\\U6d4f\\U89c8 \U0001F680\";\n",
			strings.Repeat("K", 1024), bigVal,
		)
		gotUTF8 := parseDarwinStringsFile([]byte(text))
		if gotUTF8["CFBundleName"] != "AppName" || gotUTF8["CFBundleDisplayName"] != "App\u6d4f\u89c8 \U0001F680" {
			t.Fatalf("UTF-8 .strings mismatch: %+v", gotUTF8)
		}
		gotLE := parseDarwinStringsFile(encodeUTF16WithBOMForTest(text, binary.LittleEndian))
		if gotLE["CFBundleName"] != "AppName" || gotLE["CFBundleDisplayName"] != "App\u6d4f\u89c8 \U0001F680" {
			t.Fatalf("UTF-16LE .strings mismatch: %+v", gotLE)
		}
		gotBE := parseDarwinStringsFile(encodeUTF16WithBOMForTest(text, binary.BigEndian))
		if gotBE["CFBundleName"] != "AppName" || gotBE["CFBundleDisplayName"] != "App\u6d4f\u89c8 \U0001F680" {
			t.Fatalf("UTF-16BE .strings mismatch: %+v", gotBE)
		}
	})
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

	t.Run("utf16_xml_plist_in_strings_file_and_fail_closed_cases", func(t *testing.T) {
		validXML := `  <?xml version="1.0" encoding="UTF-16"?>` +
			`<plist version="1.0"><dict>` +
			`<key>CFBundleDisplayName</key><string>Localized ` + "\u6d4f\u89c8\u5668" + `</string>` +
			`</dict></plist>`
		got := parseDarwinStringsFile(encodeUTF16WithBOMForTest(validXML, binary.LittleEndian))
		if got["CFBundleDisplayName"] != "Localized \u6d4f\u89c8\u5668" {
			t.Fatalf("parseDarwinStringsFile(UTF-16LE XML) = %+v", got)
		}

		pureASCIIXML := []byte(`<?xml version="1.0" encoding="US-ASCII"?><plist version="1.0"><dict><key>CFBundleDisplayName</key><string>Caf&#xE9;</string></dict></plist>`)
		if gotASCII := parseDarwinStringsFile(pureASCIIXML); gotASCII["CFBundleDisplayName"] != "Caf\u00e9" {
			t.Fatalf("parseDarwinStringsFile(US-ASCII XML) = %+v", gotASCII)
		}

		oversizedXML := fmt.Sprintf(
			`<?xml version="1.0" encoding="UTF-16"?><plist version="1.0"><dict><key>CFBundleDisplayName</key><string>%s</string></dict></plist>`,
			strings.Repeat("A", maxDarwinPlistValueBytes+1),
		)
		kvText := `"CFBundleDisplayName" = "Localized App";` + "\n"
		utf8DeclaredXML := `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleDisplayName</key><string>Mismatch</string></dict></plist>`
		nonASCIIWithASCIIEncoding := []byte("<?xml version=\"1.0\" encoding=\"US-ASCII\"?><plist version=\"1.0\"><dict><key>CFBundleDisplayName</key><string>Caf\xc3\xa9</string></dict></plist>")

		failClosedCases := []struct {
			name string
			data []byte
		}{
			{
				name: "oversized_utf16be_xml_strings",
				data: encodeUTF16WithBOMForTest(oversizedXML, binary.BigEndian),
			},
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
			{
				name: "utf16le_bom_with_utf8_encoding_xml_strings",
				data: encodeUTF16WithBOMForTest(utf8DeclaredXML, binary.LittleEndian),
			},
			{
				name: "utf16be_bom_with_utf8_encoding_xml_strings",
				data: encodeUTF16WithBOMForTest(utf8DeclaredXML, binary.BigEndian),
			},
			{
				name: "utf8_raw_non_ascii_with_us_ascii_encoding_xml_strings",
				data: nonASCIIWithASCIIEncoding,
			},
		}
		for _, tc := range failClosedCases {
			t.Run(tc.name, func(t *testing.T) {
				if bad := parseDarwinStringsFile(tc.data); bad != nil {
					t.Fatalf("parseDarwinStringsFile(%s) = %+v, want nil", tc.name, bad)
				}
			})
		}
	})

	t.Run("charset_consistency_and_strict_us_ascii_validation", func(t *testing.T) {
		asciiXML := []byte(`<?xml version="1.0" encoding="US-ASCII"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.ascii</string><key>CFBundleDisplayName</key><string>Caf&#xE9;</string></dict></plist>`)
		got, ok := parseDarwinXMLPlistStringMap(asciiXML)
		if !ok || got["CFBundleIdentifier"] != "com.example.ascii" || got["CFBundleDisplayName"] != "Caf\u00e9" {
			t.Fatalf("pure US-ASCII XML plist failed: (%+v, %v)", got, ok)
		}

		validLE := encodeUTF16WithBOMForTest(`<?xml version="1.0" encoding="UTF-16"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.x</string></dict></plist>`, binary.LittleEndian)
		validBE := encodeUTF16WithBOMForTest(`<?xml version="1.0" encoding="UTF-16"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.x</string></dict></plist>`, binary.BigEndian)
		utf8DeclaredXML := `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.x</string></dict></plist>`
		asciiDeclaredXML := `<?xml version="1.0" encoding="US-ASCII"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.x</string></dict></plist>`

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
				name: "utf16le_bom_with_utf8_encoding",
				data: encodeUTF16WithBOMForTest(utf8DeclaredXML, binary.LittleEndian),
			},
			{
				name: "utf16be_bom_with_utf8_encoding",
				data: encodeUTF16WithBOMForTest(utf8DeclaredXML, binary.BigEndian),
			},
			{
				name: "utf16le_bom_with_us_ascii_encoding",
				data: encodeUTF16WithBOMForTest(asciiDeclaredXML, binary.LittleEndian),
			},
			{
				name: "utf16be_bom_with_us_ascii_encoding",
				data: encodeUTF16WithBOMForTest(asciiDeclaredXML, binary.BigEndian),
			},
			{
				name: "utf8_raw_non_ascii_with_us_ascii_encoding",
				data: []byte("<?xml version=\"1.0\" encoding=\"US-ASCII\"?><plist version=\"1.0\"><dict><key>CFBundleIdentifier</key><string>com.example.x</string><key>CFBundleDisplayName</key><string>Caf\xc3\xa9</string></dict></plist>"),
			},
			{
				name: "utf8_bom_with_us_ascii_encoding",
				data: append([]byte{0xEF, 0xBB, 0xBF}, []byte(asciiDeclaredXML)...),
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
				name: "duplicate_encoding_attribute_in_xml_decl",
				data: encodeUTF16WithBOMForTest(`<?xml version="1.0" encoding="UTF-16" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.x</string></dict></plist>`, binary.LittleEndian),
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
			0x0041,
			0x00F6,
			0x4E2D,
			0xD83D, 0xDE80,
			0xD83D, 0x0042,
			0xDC00,
			0xD83D,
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

func TestParseDarwinXMLPlistDeclStrictGrammar(t *testing.T) {
	const body = `<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.decl</string><key>CFBundleDisplayName</key><string>DeclApp</string></dict></plist>`

	validCases := []struct {
		name string
		decl string
	}{
		{name: "version_only", decl: `<?xml version="1.0"?>`},
		{name: "version_trailing_space", decl: `<?xml version="1.0" ?>`},
		{name: "tab_after_xml", decl: "<?xml\tversion=\"1.0\"?>"},
		{name: "version_encoding_standalone_yes", decl: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`},
		{name: "single_quotes_and_eq_spaces_standalone_no", decl: `<?xml version = '1.0' standalone = 'no' ?>`},
		{name: "version_1_0_single_quoted_utf8", decl: `<?xml version="1.0" encoding='utf-8' standalone="yes"?>`},
	}
	for _, tc := range validCases {
		t.Run("valid/"+tc.name, func(t *testing.T) {
			data := []byte(tc.decl + body)
			gotXML, ok := parseDarwinXMLPlistStringMap(data)
			if !ok || gotXML["CFBundleIdentifier"] != "com.example.decl" || gotXML["CFBundleDisplayName"] != "DeclApp" {
				t.Fatalf("parseDarwinXMLPlistStringMap(%s) = (%+v, %v), want valid", tc.name, gotXML, ok)
			}
			gotPlist, ok := parseDarwinPlistStringMap(data)
			if !ok || gotPlist["CFBundleIdentifier"] != "com.example.decl" {
				t.Fatalf("parseDarwinPlistStringMap(%s) = (%+v, %v), want valid", tc.name, gotPlist, ok)
			}
			gotStrings := parseDarwinStringsFile(data)
			if gotStrings["CFBundleDisplayName"] != "DeclApp" {
				t.Fatalf("parseDarwinStringsFile(%s) = %+v, want DeclApp", tc.name, gotStrings)
			}
		})
	}

	malformedCases := []struct {
		name string
		raw  string
	}{
		{name: "empty_decl", raw: `<?xml?>` + body},
		{name: "whitespace_only_decl", raw: `<?xml   ?>` + body},
		{name: "missing_version", raw: `<?xml encoding="UTF-8"?>` + body},
		{name: "duplicate_version", raw: `<?xml version="1.0" version="1.0"?>` + body},
		{name: "duplicate_encoding", raw: `<?xml version="1.0" encoding="UTF-8" encoding="UTF-8"?>` + body},
		{name: "duplicate_standalone", raw: `<?xml version="1.0" standalone="yes" standalone="no"?>` + body},
		{name: "missing_sep_before_encoding", raw: `<?xml version="1.0"encoding="UTF-8"?>` + body},
		{name: "missing_sep_before_standalone", raw: `<?xml version="1.0"standalone="yes"?>` + body},
		{name: "missing_sep_between_encoding_and_standalone", raw: `<?xml version="1.0" encoding="UTF-8"standalone="yes"?>` + body},
		{name: "wrong_case_encoding_attr", raw: `<?xml version="1.0" Encoding="UTF-8"?>` + body},
		{name: "wrong_case_version_attr", raw: `<?xml Version="1.0"?>` + body},
		{name: "wrong_case_xml_target", raw: `<?XML version="1.0"?>` + body},
		{name: "wrong_order_encoding_before_version", raw: `<?xml encoding="UTF-8" version="1.0"?>` + body},
		{name: "wrong_order_standalone_before_encoding", raw: `<?xml version="1.0" standalone="yes" encoding="UTF-8"?>` + body},
		{name: "invalid_version_2_0", raw: `<?xml version="2.0"?>` + body},
		{name: "invalid_version_empty", raw: `<?xml version=""?>` + body},
		{name: "invalid_version_trailing_dot", raw: `<?xml version="1."?>` + body},
		{name: "invalid_version_non_digit", raw: `<?xml version="1.a"?>` + body},
		{name: "invalid_standalone_uppercase", raw: `<?xml version="1.0" standalone="YES"?>` + body},
		{name: "invalid_standalone_true", raw: `<?xml version="1.0" standalone="true"?>` + body},
		{name: "invalid_standalone_empty", raw: `<?xml version="1.0" standalone=""?>` + body},
		{name: "unknown_trailing_attr", raw: `<?xml version="1.0" foo="bar"?>` + body},
		{name: "trailing_garbage", raw: `<?xml version="1.0" junk?>` + body},
		{name: "second_xml_decl", raw: `<?xml version="1.0"?><?xml version="1.0"?>` + body},
		{name: "xml_decl_after_comment", raw: `<!-- leading --><?xml version="1.0"?>` + body},
		{name: "xml_decl_inside_skipped_element", raw: `<?xml version="1.0"?><plist version="1.0"><dict><key>U</key><array><?xml version="1.0"?></array><key>CFBundleIdentifier</key><string>com.example.x</string></dict></plist>`},
	}
	for _, tc := range malformedCases {
		t.Run("malformed/"+tc.name, func(t *testing.T) {
			data := []byte(tc.raw)
			if m, ok := parseDarwinXMLPlistStringMap(data); ok || m != nil {
				t.Fatalf("parseDarwinXMLPlistStringMap(%s) = (%+v, %v), want (nil, false)", tc.name, m, ok)
			}
			if m, ok := parseDarwinPlistStringMap(data); ok || m != nil {
				t.Fatalf("parseDarwinPlistStringMap(%s) = (%+v, %v), want (nil, false)", tc.name, m, ok)
			}
			if m := parseDarwinStringsFile(data); m != nil {
				t.Fatalf("parseDarwinStringsFile(%s) = %+v, want nil", tc.name, m)
			}
		})
	}

	wireEncodings := []struct {
		name   string
		encode func(string) []byte
	}{
		{name: "utf8", encode: func(s string) []byte { return []byte(s) }},
		{name: "utf8_bom", encode: func(s string) []byte { return append([]byte{0xEF, 0xBB, 0xBF}, s...) }},
		{name: "utf16le_bom", encode: func(s string) []byte { return encodeUTF16WithBOMForTest(s, binary.LittleEndian) }},
		{name: "utf16be_bom", encode: func(s string) []byte { return encodeUTF16WithBOMForTest(s, binary.BigEndian) }},
	}
	for _, enc := range wireEncodings {
		t.Run("leading_pi_before_xml_decl_rejected/"+enc.name, func(t *testing.T) {
			data := enc.encode(`<?pi foo?><?xml version="1.0"?>` + body)
			if m, ok := parseDarwinXMLPlistStringMap(data); ok || m != nil {
				t.Fatalf("parseDarwinXMLPlistStringMap(%s) = (%+v, %v), want (nil, false)", enc.name, m, ok)
			}
			if m, ok := parseDarwinPlistStringMap(data); ok || m != nil {
				t.Fatalf("parseDarwinPlistStringMap(%s) = (%+v, %v), want (nil, false)", enc.name, m, ok)
			}
			if m := parseDarwinStringsFile(data); m != nil {
				t.Fatalf("parseDarwinStringsFile(%s) = %+v, want nil", enc.name, m)
			}
		})
		t.Run("leading_pi_without_xml_decl_accepted/"+enc.name, func(t *testing.T) {
			data := enc.encode(`<?pi foo?>` + body)
			if m, ok := parseDarwinXMLPlistStringMap(data); !ok || m["CFBundleIdentifier"] != "com.example.decl" || m["CFBundleDisplayName"] != "DeclApp" {
				t.Fatalf("parseDarwinXMLPlistStringMap(%s) = (%+v, %v), want valid", enc.name, m, ok)
			}
			if m, ok := parseDarwinPlistStringMap(data); !ok || m["CFBundleIdentifier"] != "com.example.decl" || m["CFBundleDisplayName"] != "DeclApp" {
				t.Fatalf("parseDarwinPlistStringMap(%s) = (%+v, %v), want valid", enc.name, m, ok)
			}
			if m := parseDarwinStringsFile(data); m["CFBundleIdentifier"] != "com.example.decl" || m["CFBundleDisplayName"] != "DeclApp" {
				t.Fatalf("parseDarwinStringsFile(%s) = %+v, want valid", enc.name, m)
			}
		})
	}
}
