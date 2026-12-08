package roomdocument

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"pgregory.net/rapid"
)

func genValidSessionID(t *rapid.T, label string) string {
	first := rapid.SampledFrom([]byte("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")).Draw(t, label+"_first")
	rest := rapid.StringMatching(`[A-Za-z0-9_-]{0,20}`).Draw(t, label+"_rest")
	return string(first) + rest
}

func genInvalidUTF8OrNUL(t *rapid.T, label string) string {
	pre := rapid.StringMatching(`[a-z]{1,6}`).Draw(t, label+"_pre")
	suf := rapid.StringMatching(`[a-z]{0,6}`).Draw(t, label+"_suf")
	if rapid.Bool().Draw(t, label+"_isNul") {
		return pre + "\x00" + suf
	}
	bad := rapid.SampledFrom([]byte{0x80, 0xc0, 0xfe, 0xff}).Draw(t, label+"_bad")
	return pre + string([]byte{bad}) + suf
}

func genControlString(t *rapid.T, label string) string {
	pre := rapid.StringMatching(`[a-z]{1,6}`).Draw(t, label+"_pre")
	ctrl := rapid.SampledFrom([]rune{'\x00', '\x01', '\t', '\n', '\r', '\x1f', '\x7f', '\u0085'}).Draw(t, label+"_ctrl")
	suf := rapid.StringMatching(`[a-z]{0,6}`).Draw(t, label+"_suf")
	return pre + string(ctrl) + suf
}

// Regression commits: 2c5213235
func TestPropertyWireDocumentChangeAndErrorSanitization(t *testing.T) {
	t.Parallel()

	oversizedOps := bytes.Repeat([]byte(" "), maxSemanticOperationsBytes+1)
	longQuoted := strings.Repeat("q", maxCommentAnchorQuotedRunes+16)
	longBlockID := strings.Repeat("b", maxCommentAnchorBlockIDRunes+16)
	longContext := strings.Repeat("c", maxCommentAnchorContextRunes+16)
	validOps := []byte(`[{"kind":"set_title","title":"Valid"}]`)

	rapid.Check(t, func(t *rapid.T) {
		// 1. Exactly one change branch must be set.
		if _, err := wireDocumentChange(document.ApplyRequest{}); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("empty ApplyRequest err = %v, want ErrInvalidState", err)
		}
		if _, err := wireDocumentChange(document.ApplyRequest{
			Semantic: &document.SemanticChange{SchemaVersion: "v1", Operations: validOps},
			Restore:  &document.RestoreChange{TargetStateBytes: []byte{1}},
		}); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("dual Semantic+Restore err = %v, want ErrInvalidState", err)
		}

		// 2. Semantic operations size, schema version, title, JSON structure, and asset ID caps.
		if _, err := wireDocumentChange(document.ApplyRequest{
			Semantic: &document.SemanticChange{
				SchemaVersion: "blocknote-semantic-v1",
				Operations:    nil,
			},
		}); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("empty semantic ops err = %v, want ErrInvalidState", err)
		}
		if _, err := wireDocumentChange(document.ApplyRequest{
			Semantic: &document.SemanticChange{
				SchemaVersion: "blocknote-semantic-v1",
				Operations:    oversizedOps,
			},
		}); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("oversized semantic ops err = %v, want ErrInvalidState", err)
		}

		badSchema := rapid.OneOf(
			rapid.Just(""),
			rapid.Just("   \t"),
			rapid.Just(strings.Repeat("v", 65)),
			rapid.Custom(func(t *rapid.T) string { return genControlString(t, "schemaCtrl") }),
		).Draw(t, "badSchema")
		if _, err := wireDocumentChange(document.ApplyRequest{
			Semantic: &document.SemanticChange{
				SchemaVersion: badSchema,
				Operations:    validOps,
			},
		}); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("bad schema %q err = %v, want ErrInvalidState", badSchema, err)
		}

		badTitle := rapid.OneOf(
			rapid.Just(strings.Repeat("t", 256)),
			rapid.Custom(func(t *rapid.T) string { return genInvalidUTF8OrNUL(t, "titleBad") }),
		).Draw(t, "badTitle")
		if _, err := wireDocumentChange(document.ApplyRequest{
			Semantic: &document.SemanticChange{
				SchemaVersion: "blocknote-semantic-v1",
				CurrentTitle:  badTitle,
				Operations:    validOps,
			},
		}); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("bad CurrentTitle %q err = %v, want ErrInvalidState", badTitle, err)
		}

		// Empty ops array, > 64 ops, trailing JSON, non-array JSON, or malformed JSON must be rejected.
		over64Ops := "[" + strings.Repeat(`{"kind":"set_title","title":"A"},`, 64) + `{"kind":"set_title","title":"B"}]`
		badOpsJSON := rapid.SampledFrom([]string{
			`[]`,
			`[{"kind":"set_title","title":"A"}]{}`,
			over64Ops,
			`{"kind":"set_title","title":"A"}`,
			`not-json`,
		}).Draw(t, "badOpsJSON")
		if _, err := wireDocumentChange(document.ApplyRequest{
			Semantic: &document.SemanticChange{
				SchemaVersion: "blocknote-semantic-v1",
				Operations:    []byte(badOpsJSON),
			},
		}); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("bad semantic JSON %q err = %v, want ErrInvalidState", badOpsJSON, err)
		}

		// Valid semantic change succeeds.
		validSchema := rapid.StringMatching(`[a-z0-9._-]{1,32}`).Draw(t, "validSchema")
		validTitle := rapid.StringMatching(`[A-Za-z0-9 ]{1,40}`).Draw(t, "validTitle")
		if strings.TrimSpace(validTitle) == "" {
			validTitle = "Doc"
		}
		if _, err := wireDocumentChange(document.ApplyRequest{
			Semantic: &document.SemanticChange{
				SchemaVersion:   validSchema,
				CurrentTitle:    validTitle,
				AllowedAssetIDs: []string{},
				Operations:      validOps,
			},
		}); err != nil {
			t.Fatalf("valid semantic change failed: %v", err)
		}

		// 3. CommentAnchor rejects invalid thread IDs, blank/invalid-UTF8/NUL/over-limit fields.
		validThreadID := genValidSessionID(t, "threadID")
		fieldIdx := rapid.IntRange(0, 7).Draw(t, "badAnchorCase")
		badAnchor := &document.CommentAnchorChange{
			ThreadID:      validThreadID,
			QuotedText:    "selected phrase",
			BlockID:       "blk_1",
			ContextBefore: "before",
			ContextAfter:  "after",
		}
		switch fieldIdx {
		case 0:
			badAnchor.ThreadID = rapid.SampledFrom([]string{"", "../bad", "bad id", strings.Repeat("a", 65)}).Draw(t, "badTID")
		case 1:
			badAnchor.QuotedText = rapid.SampledFrom([]string{"", "   ", "\t\n"}).Draw(t, "blankQuote")
		case 2:
			badAnchor.QuotedText = genInvalidUTF8OrNUL(t, "qBad")
		case 3:
			badAnchor.BlockID = genInvalidUTF8OrNUL(t, "bBad")
		case 4:
			badAnchor.ContextBefore = genInvalidUTF8OrNUL(t, "cbBad")
		case 5:
			badAnchor.ContextAfter = genInvalidUTF8OrNUL(t, "caBad")
		case 6:
			badAnchor.QuotedText = longQuoted[:maxCommentAnchorQuotedRunes+rapid.IntRange(1, 16).Draw(t, "qOver")]
		case 7:
			switch rapid.IntRange(0, 2).Draw(t, "whichOver") {
			case 0:
				badAnchor.BlockID = longBlockID[:maxCommentAnchorBlockIDRunes+1]
			case 1:
				badAnchor.ContextBefore = longContext[:maxCommentAnchorContextRunes+1]
			default:
				badAnchor.ContextAfter = longContext[:maxCommentAnchorContextRunes+1]
			}
		}
		if _, err := wireDocumentChange(document.ApplyRequest{CommentAnchor: badAnchor}); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("bad CommentAnchor case %d accepted: err=%v", fieldIdx, err)
		}

		// Valid CommentAnchor succeeds.
		validAnchor := &document.CommentAnchorChange{
			ThreadID:      validThreadID,
			QuotedText:    "quote " + rapid.StringMatching(`[a-z0-9]{1,20}`).Draw(t, "qOK"),
			BlockID:       rapid.StringMatching(`[a-z0-9_-]{0,30}`).Draw(t, "bOK"),
			ContextBefore: rapid.StringMatching(`[a-z0-9 ]{0,40}`).Draw(t, "cbOK"),
			ContextAfter:  rapid.StringMatching(`[a-z0-9 ]{0,40}`).Draw(t, "caOK"),
		}
		if _, err := wireDocumentChange(document.ApplyRequest{CommentAnchor: validAnchor}); err != nil {
			t.Fatalf("valid CommentAnchor failed: %v", err)
		}

		// 4. sanitizeRuntimeMessage & decodeRuntimeError strip control runes and cap at 1024 runes.
		rawMsg := rapid.OneOf(
			rapid.StringOfN(rapid.Rune(), 0, 1300, -1),
			rapid.Custom(func(t *rapid.T) string { return genControlString(t, "rtMsgCtrl") }),
		).Draw(t, "rawMsg")
		sanitized := sanitizeRuntimeMessage(rawMsg)
		if strings.ContainsFunc(sanitized, unicode.IsControl) {
			t.Fatalf("sanitizeRuntimeMessage retained control rune: %q", sanitized)
		}
		if utf8.RuneCountInString(sanitized) > 1024 {
			t.Fatalf("sanitizeRuntimeMessage exceeded 1024 runes: %d", utf8.RuneCountInString(sanitized))
		}
		if strings.TrimSpace(sanitized) != sanitized {
			t.Fatalf("sanitizeRuntimeMessage kept outer whitespace: %q", sanitized)
		}

		wireErrBytes, err := json.Marshal(map[string]any{
			"code":      "validation_failed",
			"message":   "prefix" + rawMsg,
			"retryable": false,
		})
		if err != nil {
			t.Fatal(err)
		}
		decoded := decodeRuntimeError(&http.Response{
			StatusCode: http.StatusUnprocessableEntity,
			Body:       io.NopCloser(bytes.NewReader(wireErrBytes)),
		})
		if strings.ContainsFunc(decoded.Message, unicode.IsControl) || utf8.RuneCountInString(decoded.Message) > 1024 {
			t.Fatalf("decodeRuntimeError message unsanitized: %q", decoded.Message)
		}
	})
}

// Regression commits: 2babefed1
func TestPropertyExportAndImportValidation(t *testing.T) {
	t.Parallel()

	noCallRT, err := NewHTTPRuntime("https://runtime.example.test", "runtime-secret", &http.Client{
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			return nil, fmt.Errorf("unexpected transport call to %s", req.URL.Path)
		}),
	})
	if err != nil {
		t.Fatal(err)
	}

	rapid.Check(t, func(t *rapid.T) {
		stateBytes := rapid.SliceOfN(rapid.Byte(), 0, 64).Draw(t, "stateBytes")
		stateHash := bytesHash(stateBytes)
		format := rapid.SampledFrom([]string{"markdown", "plain_text", "html", "blocks"}).Draw(t, "format")

		// Generate sorted unique asset IDs and matching manifest.
		assetCount := rapid.IntRange(1, 5).Draw(t, "assetCount")
		assetIDs := make([]string, assetCount)
		for i := range assetCount {
			assetIDs[i] = fmt.Sprintf("asset_%02d_%s", i, rapid.StringMatching(`[a-z0-9]{4}`).Draw(t, fmt.Sprintf("aid_%d", i)))
		}
		slices.Sort(assetIDs)
		manifest := make([]document.ExportAsset, assetCount)
		for i, id := range assetIDs {
			manifest[i] = document.ExportAsset{
				ID:        id,
				Filename:  fmt.Sprintf("file_%d.png", i),
				MediaType: "image/png",
				SizeBytes: int64(rapid.IntRange(0, 10000).Draw(t, fmt.Sprintf("sz_%d", i))),
				SHA256:    stateHash,
			}
		}

		// Generate unique warnings.
		warnCount := rapid.IntRange(0, 6).Draw(t, "warnCount")
		warnings := make([]string, warnCount)
		for i := range warnCount {
			warnings[i] = fmt.Sprintf("warn_%d_%s", i, rapid.StringMatching(`[a-z]{1,8}`).Draw(t, fmt.Sprintf("w_%d", i)))
		}

		validReq := document.ExportRuntimeRequest{
			RevisionID:           genValidSessionID(t, "revID"),
			RepresentationFormat: format,
			StateBytes:           stateBytes,
			StateBytesSHA256:     stateHash,
			StateVector:          []byte{1, 2},
			FullStateFingerprint: stateHash,
			StateHashVersion:     1,
			AssetManifest:        manifest,
			CompleteAssetIDs:     assetIDs,
			CompleteThreadIDs:    []string{},
			Warnings:             warnings,
		}
		if !validExportRequest(validReq) {
			t.Fatalf("validExportRequest rejected valid request: %+v", validReq)
		}

		// 1. Duplicate warning anywhere in the slice (adjacent or non-adjacent) is ALWAYS rejected.
		dupWarn := rapid.StringMatching(`warn_[a-z]{2,8}`).Draw(t, "dupWarn")
		sepCount := rapid.IntRange(0, 4).Draw(t, "sepCount")
		dupList := make([]string, 0, sepCount+2)
		dupList = append(dupList, dupWarn)
		for i := range sepCount {
			dupList = append(dupList, fmt.Sprintf("mid_%d", i))
		}
		dupList = append(dupList, dupWarn)
		dupList = rapid.Permutation(dupList).Draw(t, "dupPerm")
		badDupReq := validReq
		badDupReq.Warnings = dupList
		if validExportRequest(badDupReq) {
			t.Fatalf("validExportRequest accepted duplicate warnings %v", dupList)
		}

		// 2. Corrupting MediaType, Filename, or SHA256 on any manifest entry must be rejected.
		corruptIdx := rapid.IntRange(0, assetCount-1).Draw(t, "corruptIdx")
		badManifest := slices.Clone(manifest)
		corruptKind := rapid.IntRange(0, 6).Draw(t, "corruptKind")
		switch corruptKind {
		case 0:
			badManifest[corruptIdx].MediaType = genControlString(t, "mtCtrl")
		case 1:
			badManifest[corruptIdx].MediaType = genInvalidUTF8OrNUL(t, "mtUtf8")
		case 2:
			badManifest[corruptIdx].MediaType = strings.Repeat("a", 256)
		case 3:
			badManifest[corruptIdx].Filename = genControlString(t, "fnCtrl")
		case 4:
			badManifest[corruptIdx].Filename = genInvalidUTF8OrNUL(t, "fnUtf8")
		case 5:
			badManifest[corruptIdx].Filename = strings.Repeat("f", 1025)
		case 6:
			badManifest[corruptIdx].SHA256 = rapid.SampledFrom([]string{"", "not-hex", strings.Repeat("A", 64), strings.Repeat("a", 63)}).Draw(t, "badSHA")
		}
		badManifestReq := validReq
		badManifestReq.AssetManifest = badManifest
		if validExportRequest(badManifestReq) {
			t.Fatalf("validExportRequest accepted corrupted manifest kind=%d: %+v", corruptKind, badManifest[corruptIdx])
		}

		// 3. Import pre-RPC validation rejects invalid source kind, blank+bytes, duplicate mappings (any order).
		badKind := rapid.StringMatching(`[a-z_]{1,12}`).Filter(func(s string) bool {
			return s != "blank" && s != "markdown" && s != "html" && s != "document_state"
		}).Draw(t, "badSourceKind")
		if _, err := noCallRT.Import(context.Background(), document.ImportRequest{
			OperationID: genValidSessionID(t, "op1"),
			SourceKind:  badKind,
		}); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("Import(bad source kind %q) err = %v, want ErrInvalidState", badKind, err)
		}

		nonEmptyBytes := rapid.SliceOfN(rapid.Byte(), 1, 32).Draw(t, "blankBytes")
		if _, err := noCallRT.Import(context.Background(), document.ImportRequest{
			OperationID: genValidSessionID(t, "op2"),
			SourceKind:  "blank",
			SourceBytes: nonEmptyBytes,
		}); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("Import(blank with %d bytes) err = %v, want ErrInvalidState", len(nonEmptyBytes), err)
		}

		dupSrc := genValidSessionID(t, "dupSrc")
		mappings := []document.DuplicateAssetMapping{
			{SourceAssetID: dupSrc, TargetAssetID: genValidSessionID(t, "tgtA")},
			{SourceAssetID: genValidSessionID(t, "midSrc"), TargetAssetID: genValidSessionID(t, "tgtMid")},
			{SourceAssetID: dupSrc, TargetAssetID: genValidSessionID(t, "tgtB")},
		}
		mappings = rapid.Permutation(mappings).Draw(t, "mapPerm")
		if _, err := noCallRT.Import(context.Background(), document.ImportRequest{
			OperationID:   genValidSessionID(t, "op3"),
			SourceKind:    "document_state",
			SourceBytes:   []byte{1},
			AssetMappings: mappings,
		}); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("Import(duplicate asset mappings) err = %v, want ErrInvalidState", err)
		}

		// 4. decodeCanonicalBase64 round-trips valid bytes and rejects CR/LF or oversized payloads.
		raw := rapid.SliceOfN(rapid.Byte(), 1, 64).Draw(t, "b64Raw")
		encoded := base64.StdEncoding.EncodeToString(raw)
		decoded, decErr := decodeCanonicalBase64(encoded, len(raw))
		if decErr != nil || !bytes.Equal(decoded, raw) {
			t.Fatalf("decodeCanonicalBase64 round-trip failed: err=%v", decErr)
		}
		if _, err := decodeCanonicalBase64(encoded, len(raw)-1); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("decodeCanonicalBase64 accepted oversized payload: err=%v", err)
		}
		splitAt := rapid.IntRange(0, len(encoded)).Draw(t, "nlPos")
		nl := rapid.SampledFrom([]string{"\n", "\r", "\r\n"}).Draw(t, "nl")
		withNL := encoded[:splitAt] + nl + encoded[splitAt:]
		if _, err := decodeCanonicalBase64(withNL, len(raw)+8); !errors.Is(err, ErrInvalidState) {
			t.Fatalf("decodeCanonicalBase64 accepted newline %q: err=%v", withNL, err)
		}
	})
}
