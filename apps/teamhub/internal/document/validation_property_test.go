package document

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"golang.org/x/text/unicode/norm"
	"pgregory.net/rapid"
)

// Regression commits: c8e24d1a9
func TestPropertyArtifactPathCanonicalValidation(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		// 1. Arbitrary strings: verify EVERY rejection condition and clean round-trip on acceptance.
		raw := rapid.OneOf(
			rapid.StringOfN(rapid.Rune(), 0, 128, -1),
			rapid.Custom(func(t *rapid.T) string {
				return string(rapid.SliceOfN(rapid.Byte(), 0, 64).Draw(t, "rawBytes"))
			}),
			rapid.SampledFrom([]string{
				"", "/", "/abs/path", "a//b", "a/./b", "a/../b", "../escape", ".", "..",
				"a\\b", "a\x00b", "a\x01b", "a\nb", "a\rb", "a\tb", "a\x7fb",
				"cafe\u0301/file.txt", // NFD (non-NFC)
				".agents/skill.md", ".AGENTS/skill.md", ".teamhub/meta.json",
				" leadingspace/file.txt", "trailingspace /file.txt",
				strings.Repeat("a", 1025),
				"dir/" + strings.Repeat("b", 256),
			}),
			rapid.Custom(func(t *rapid.T) string {
				// Valid NFC multi-segment path.
				segCount := rapid.IntRange(1, 5).Draw(t, "segCount")
				segs := make([]string, segCount)
				for i := range segCount {
					segs[i] = rapid.StringMatching(`[a-zA-Z0-9][a-zA-Z0-9._-]{0,16}`).Draw(t, fmt.Sprintf("seg_%d", i))
				}
				return strings.Join(segs, "/")
			}),
		).Draw(t, "pathCandidate")

		segs, err := Parse(raw)
		if err == nil {
			if raw == "" || len(raw) > 1024 || !utf8.ValidString(raw) || !norm.NFC.IsNormalString(raw) ||
				path.IsAbs(raw) || path.Clean(raw) != raw || strings.ContainsAny(raw, "\\\x00") ||
				containsASCIIControl(raw) {
				t.Fatalf("Parse accepted invalid path %q", raw)
			}
			if strings.Join(segs, "/") != raw {
				t.Fatalf("Parse(%q) segments %v do not round-trip", raw, segs)
			}
			for i, s := range segs {
				if s == "" || len(s) > 255 || strings.TrimSpace(s) != s || s == "." || s == ".." {
					t.Fatalf("Parse(%q) produced bad segment[%d]=%q", raw, i, s)
				}
				if i == 0 && (strings.EqualFold(s, ".agents") || strings.EqualFold(s, ".teamhub")) {
					t.Fatalf("Parse(%q) allowed reserved root segment %q", raw, s)
				}
			}
		} else if !errors.Is(err, ErrInvalidArtifactPath) {
			t.Fatalf("Parse(%q) err = %v, want ErrInvalidArtifactPath", raw, err)
		}

		// Explicit ASCII control byte injection (0x00..0x1f and 0x7f) must ALWAYS fail.
		ctrl := byte(rapid.OneOf(rapid.IntRange(0, 0x1f), rapid.Just(0x7f)).Draw(t, "ctrlByte"))
		if _, err := Parse("ok" + string([]byte{ctrl}) + "file.txt"); !errors.Is(err, ErrInvalidArtifactPath) {
			t.Fatalf("Parse accepted ASCII control byte %#x: err=%v", ctrl, err)
		}
	})
}

// Regression commits: c8e24d1a9
func TestPropertyPreviewCanonicalRequestPathSafety(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		// 1. Valid multi-segment paths (with optional single leading "/") round-trip cleanly.
		segCount := rapid.IntRange(1, 5).Draw(t, "segCount")
		segs := make([]string, segCount)
		for i := range segCount {
			segs[i] = rapid.StringMatching(`[a-zA-Z0-9][a-zA-Z0-9._-]{0,16}`).Draw(t, fmt.Sprintf("pseg_%d", i))
		}
		cleanRel := strings.Join(segs, "/")
		leadSlash := rapid.SampledFrom([]string{"", "/"}).Draw(t, "leadSlash")
		got, err := canonicalRequestPath(leadSlash + cleanRel)
		if err != nil || got != cleanRel {
			t.Fatalf("canonicalRequestPath(%q) = (%q, %v), want (%q, nil)", leadSlash+cleanRel, got, err, cleanRel)
		}

		// Literal "%" not followed by two ASCII hex digits is allowed (e.g. "100%-report.html").
		if gotPct, pctErr := canonicalRequestPath("/Q3-100%-report.html"); pctErr != nil || gotPct != "Q3-100%-report.html" {
			t.Fatalf("literal percent rejected: (%q, %v)", gotPct, pctErr)
		}

		// 2. Adversarial paths must ALWAYS be rejected with ErrInvalidPath.
		badCase := rapid.IntRange(0, 6).Draw(t, "badCase")
		var badPath string
		switch badCase {
		case 0:
			badPath = rapid.SampledFrom([]string{"", "/", "//", "/a//b", "a/"}).Draw(t, "emptyOrSlash")
		case 1:
			// Invalid UTF-8.
			b := rapid.SampledFrom([]byte{0x80, 0xc0, 0xfe, 0xff}).Draw(t, "pBadUTF8")
			badPath = "dir/f" + string([]byte{b}) + ".html"
		case 2:
			// ASCII control byte (0x00..0x1f or 0x7f).
			ctrl := byte(rapid.OneOf(rapid.IntRange(0, 0x1f), rapid.Just(0x7f)).Draw(t, "pCtrl"))
			badPath = "dir/f" + string([]byte{ctrl}) + ".html"
		case 3:
			// Backslash.
			badPath = "dir\\sub/index.html"
		case 4:
			// Traversal segments "." or "..".
			trav := rapid.SampledFrom([]string{".", "..", "a/./b", "a/../b", "../secret", "/../secret"}).Draw(t, "trav")
			badPath = trav
		case 5:
			// Percent-encoded sequence %XX with arbitrary hex digits.
			hexChars := "0123456789abcdefABCDEF"
			h1 := hexChars[rapid.IntRange(0, len(hexChars)-1).Draw(t, "h1")]
			h2 := hexChars[rapid.IntRange(0, len(hexChars)-1).Draw(t, "h2")]
			badPath = fmt.Sprintf("dir/a%%%c%cb.html", h1, h2)
		case 6:
			// Arbitrary byte string checked against invariant.
			rawBytes := string(rapid.SliceOfN(rapid.Byte(), 0, 64).Draw(t, "randPath"))
			if out, rErr := canonicalRequestPath(rawBytes); rErr == nil {
				if out == "" || !utf8.ValidString(out) || containsASCIIControl(out) ||
					strings.ContainsAny(out, "\\\x00") || hasPercentEncodedSequence(out) {
					t.Fatalf("canonicalRequestPath(%q) returned unsafe %q", rawBytes, out)
				}
			}
			return
		}
		if out, err := canonicalRequestPath(badPath); !errors.Is(err, ErrInvalidPath) {
			t.Fatalf("canonicalRequestPath(%q) = (%q, %v), want ErrInvalidPath", badPath, out, err)
		}
	})
}

// Regression commits: c8e24d1a9
func TestPropertySearchTextValidUTF8AndNulFree(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		rawBytes := rapid.OneOf(
			rapid.SliceOfN(rapid.Byte(), 0, 256),
			rapid.Custom(func(t *rapid.T) []byte {
				// Mix valid markdown tokens, backslash escapes, code blocks, NULs, and invalid UTF-8 bytes.
				parts := []string{
					"# Heading",
					"**bold**",
					"[link](https://example.com)",
					"![alt text](img.png)",
					"`code_span`",
					"\\*escaped\\*",
					"word\x00split",
					string([]byte{0xff, 0xfe, 0x80}),
					"room_id_123",
					"\u4e2d\u6587",
				}
				n := rapid.IntRange(1, 8).Draw(t, "partN")
				var b strings.Builder
				for i := range n {
					b.WriteString(rapid.SampledFrom(parts).Draw(t, fmt.Sprintf("p_%d", i)))
					b.WriteString(rapid.SampledFrom([]string{" ", "\n", "\x00", ""}).Draw(t, fmt.Sprintf("sep_%d", i)))
				}
				return []byte(b.String())
			}),
		).Draw(t, "rawMarkdown")

		out := MarkdownToSearchText(string(rawBytes))
		if !utf8.ValidString(out) {
			t.Fatalf("MarkdownToSearchText produced invalid UTF-8: %x", []byte(out))
		}
		if strings.IndexByte(out, 0) >= 0 {
			t.Fatalf("MarkdownToSearchText retained NUL byte: %q", out)
		}
		if strings.TrimSpace(out) != out {
			t.Fatalf("MarkdownToSearchText retained surrounding whitespace: %q", out)
		}
	})
}

// Regression commits: c8e24d1a9
func TestPropertySemanticOperationBoundsAndValidation(t *testing.T) {
	t.Parallel()

	// Pre-allocate oversized HTML buffer once outside rapid loop.
	oversizedHTML := strings.Repeat("a", (1<<20)+1)
	maxHTML := oversizedHTML[:1<<20]

	buildDepthChain := func(depth int) []map[string]any {
		node := map[string]any{"id": fmt.Sprintf("n_%d", depth)}
		for level := depth - 1; level >= 1; level-- {
			node = map[string]any{
				"id":       fmt.Sprintf("n_%d", level),
				"children": []any{node},
			}
		}
		return []map[string]any{node}
	}

	rapid.Check(t, func(t *rapid.T) {
		// 1. replace_body_html: empty, > 1 MiB, or containing NUL rejected; valid <= 1 MiB accepted.
		if err := validateSemanticOperation(json.RawMessage(`{"kind":"replace_body_html","html":""}`)); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("empty replace_body_html err = %v, want ErrInvalidInput", err)
		}
		nulPre := rapid.StringMatching(`[a-z]{0,8}`).Draw(t, "nulPre")
		nulSuf := rapid.StringMatching(`[a-z]{0,8}`).Draw(t, "nulSuf")
		nulOp, err := json.Marshal(map[string]any{"kind": "replace_body_html", "html": "<p>" + nulPre + "\x00" + nulSuf + "</p>"})
		if err != nil {
			t.Fatal(err)
		}
		if err := validateSemanticOperation(nulOp); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("NUL replace_body_html err = %v, want ErrInvalidInput", err)
		}

		// 2. Depth bound on nested semantic blocks: <= maxSemanticBlockDepth (64) accepted, > 64 rejected.
		depth := rapid.IntRange(1, maxSemanticBlockDepth+12).Draw(t, "depth")
		chain := buildDepthChain(depth)
		opJSON, err := json.Marshal(map[string]any{"kind": "append_blocks", "blocks": chain})
		if err != nil {
			t.Fatal(err)
		}
		opErr := validateSemanticOperation(opJSON)
		if depth <= maxSemanticBlockDepth && opErr != nil {
			t.Fatalf("append_blocks depth=%d rejected: %v", depth, opErr)
		}
		if depth > maxSemanticBlockDepth && !errors.Is(opErr, ErrInvalidInput) {
			t.Fatalf("append_blocks depth=%d err=%v, want ErrInvalidInput", depth, opErr)
		}

		// 3. Duplicate block IDs anywhere in tree must be rejected.
		dupID := rapid.StringMatching(`blk_[a-z0-9]{2,8}`).Draw(t, "dupID")
		dupBlocks := []map[string]any{
			{
				"id": dupID,
				"children": []any{
					map[string]any{"id": dupID},
				},
			},
		}
		if validSemanticBlocks(dupBlocks, true) {
			t.Fatalf("validSemanticBlocks accepted duplicate ID %q", dupID)
		}

		// 4. Unknown operation kinds or trailing JSON must be rejected.
		badKind := rapid.StringMatching(`[a-z_]{1,16}`).Filter(func(s string) bool {
			switch s {
			case "edit_document", "replace_body_blocks", "replace_body_html", "set_title",
				"append_blocks", "insert_blocks", "replace_blocks", "update_block",
				"delete_blocks", "replace_comment_text":
				return false
			}
			return true
		}).Draw(t, "badKind")
		if err := validateSemanticOperation(json.RawMessage(fmt.Sprintf(`{"kind":%q}`, badKind))); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("unknown kind %q err = %v, want ErrInvalidInput", badKind, err)
		}
	})

	// Boundary checks for 1 MiB HTML and 2048/2049 total nested blocks (done once outside rapid loop for speed).
	okMaxHTML, err := json.Marshal(map[string]any{"kind": "replace_body_html", "html": maxHTML})
	if err != nil {
		t.Fatal(err)
	}
	if err := validateSemanticOperation(okMaxHTML); err != nil {
		t.Fatalf("exact 1 MiB replace_body_html rejected: %v", err)
	}
	overHTMLOp, err := json.Marshal(map[string]any{"kind": "replace_body_html", "html": oversizedHTML})
	if err != nil {
		t.Fatal(err)
	}
	if err := validateSemanticOperation(overHTMLOp); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("> 1 MiB replace_body_html err = %v, want ErrInvalidInput", err)
	}

	atCapChildren := make([]any, maxSemanticBlocks-1)
	for i := range atCapChildren {
		atCapChildren[i] = map[string]any{"id": fmt.Sprintf("c_%d", i)}
	}
	if !validSemanticBlocks([]map[string]any{{"id": "root", "children": atCapChildren}}, true) {
		t.Fatalf("validSemanticBlocks rejected exact cap %d total blocks", maxSemanticBlocks)
	}
	overCapChildren := append(atCapChildren, map[string]any{"id": "overflow"})
	if validSemanticBlocks([]map[string]any{{"id": "root", "children": overCapChildren}}, true) {
		t.Fatalf("validSemanticBlocks accepted %d total blocks (> %d)", maxSemanticBlocks+1, maxSemanticBlocks)
	}

	t.Run("raw_invalid_utf8_in_json_raw_message", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			badByte := rapid.SampledFrom([]byte{0x80, 0xc0, 0xfe, 0xff}).Draw(t, "badByte")
			rawHTML := append([]byte(`{"kind":"replace_body_html","html":"<p>a`), badByte)
			rawHTML = append(rawHTML, []byte(`b</p>"}`)...)
			if err := validateSemanticOperation(rawHTML); !errors.Is(err, ErrInvalidInput) {
				t.Fatalf("validateSemanticOperation(raw invalid UTF-8) = %v, want ErrInvalidInput", err)
			}
			wrapped := append([]byte("["), rawHTML...)
			wrapped = append(wrapped, ']')
			canonical, _, err := validateSemanticMutationInput(ApplySemanticMutationInput{
				Principal:          &agentcredential.Principal{AgentActorID: "actor_1"},
				DocumentID:         "doc_1",
				SourceInvocationID: "inv_1",
				SchemaVersion:      "blocknote-semantic-v1",
				ExpectedRevisionID: "rev_1",
				SemanticChange:     wrapped,
			})
			if !errors.Is(err, ErrInvalidInput) {
				t.Fatalf("validateSemanticMutationInput(raw invalid UTF-8) = (validUTF8=%v, err=%v), want ErrInvalidInput",
					utf8.Valid(canonical), err)
			}
		})
	})
}

// Regression commits: c8e24d1a9
func TestPropertyCursorDecodeLengthCapAndKindFields(t *testing.T) {
	t.Parallel()

	oversizedCursor := strings.Repeat("A", 4097)
	timeKinds := []string{"library", "room", "wiki", "search", "history"}

	rapid.Check(t, func(t *rapid.T) {
		accountID := rapid.StringMatching(`acc_[a-z0-9]{2,12}`).Draw(t, "acc")
		filter := rapid.StringMatching(`[a-z0-9:_-]{0,20}`).Draw(t, "filter")

		// 1. Empty cursor returns (nil, nil).
		if got, err := decodeCursor("", "library", accountID, filter); err != nil || got != nil {
			t.Fatalf("decodeCursor(empty) = (%+v, %v), want (nil, nil)", got, err)
		}

		// 2. Oversized cursors (> 4096 bytes) are always rejected.
		if _, err := decodeCursor(oversizedCursor, "library", accountID, filter); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("decodeCursor(len=4097) err = %v, want ErrInvalidInput", err)
		}

		// 3. Time-based pagination kinds require non-empty ID and non-zero Updated.
		kind := rapid.SampledFrom(timeKinds).Draw(t, "timeKind")
		validTime := time.Unix(rapid.Int64Range(1, 2000000000).Draw(t, "ts"), 0).UTC()
		docID := rapid.StringMatching(`doc_[a-z0-9]{2,12}`).Draw(t, "docID")

		validCursor := cursorState{
			Kind:          kind,
			PrincipalHash: principalHash(accountID),
			Filter:        filter,
			ID:            docID,
			Updated:       validTime,
		}
		encoded, err := encodeCursor(validCursor)
		if err != nil {
			t.Fatal(err)
		}
		decoded, err := decodeCursor(encoded, kind, accountID, filter)
		if err != nil || decoded == nil || decoded.ID != docID || !decoded.Updated.Equal(validTime) {
			t.Fatalf("valid %s cursor round-trip failed: got=%+v err=%v", kind, decoded, err)
		}

		// Missing ID or zero Updated must be rejected for EVERY time-based kind (including room & wiki).
		missingID := validCursor
		missingID.ID = ""
		encMissingID, _ := encodeCursor(missingID)
		if _, err := decodeCursor(encMissingID, kind, accountID, filter); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("%s cursor with empty ID accepted: err=%v", kind, err)
		}
		zeroUpdated := validCursor
		zeroUpdated.Updated = time.Time{}
		encZeroUpdated, _ := encodeCursor(zeroUpdated)
		if _, err := decodeCursor(encZeroUpdated, kind, accountID, filter); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("%s cursor with zero Updated accepted: err=%v", kind, err)
		}

		// Mismatched kind, accountID, or filter must be rejected.
		if _, err := decodeCursor(encoded, kind+"_other", accountID, filter); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("mismatched kind cursor accepted: err=%v", err)
		}
		if _, err := decodeCursor(encoded, kind, accountID+"_other", filter); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("mismatched account cursor accepted: err=%v", err)
		}
		if _, err := decodeCursor(encoded, kind, accountID, filter+"_other"); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("mismatched filter cursor accepted: err=%v", err)
		}

		// 4. "versions" kind requires Version >= 1.
		ver := rapid.IntRange(-5, 10).Draw(t, "ver")
		verEncoded, err := encodeCursor(cursorState{
			Kind:          "versions",
			PrincipalHash: principalHash(accountID),
			Filter:        filter,
			Version:       ver,
		})
		if err != nil {
			t.Fatal(err)
		}
		_, verErr := decodeCursor(verEncoded, "versions", accountID, filter)
		if ver < 1 && !errors.Is(verErr, ErrInvalidInput) {
			t.Fatalf("versions cursor Version=%d accepted: err=%v", ver, verErr)
		}
		if ver >= 1 && verErr != nil {
			t.Fatalf("versions cursor Version=%d rejected: err=%v", ver, verErr)
		}

		// 5. Malformed base64url or non-JSON is rejected.
		malformed := rapid.SampledFrom([]string{
			"!!!not-base64!!!",
			base64.RawURLEncoding.EncodeToString([]byte("not-json")),
			base64.RawURLEncoding.EncodeToString([]byte(`{"Kind":123}`)),
		}).Draw(t, "malformed")
		if _, err := decodeCursor(malformed, kind, accountID, filter); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("malformed cursor %q accepted: err=%v", malformed, err)
		}
	})
}

// Regression commits: c8e24d1a9
func TestPropertyCommentAndAnchorValidation(t *testing.T) {
	t.Parallel()

	longQuoted := strings.Repeat("q", 10001)
	longBlock := strings.Repeat("b", 256)
	longCtx := strings.Repeat("c", 2001)
	longSeg := strings.Repeat("s", 50001)

	rapid.Check(t, func(t *rapid.T) {
		// 1. Valid anchor & segments pass validateCreateInput.
		goodAnchor := AnchorInput{
			QuotedText:    rapid.StringMatching(`[A-Za-z0-9 ]{1,30}`).Filter(func(s string) bool { return strings.TrimSpace(s) != "" }).Draw(t, "qOK"),
			BlockID:       rapid.StringMatching(`[a-z0-9_-]{1,30}`).Draw(t, "bOK"),
			ContextBefore: rapid.StringMatching(`[a-z0-9 ]{0,30}`).Draw(t, "cbOK"),
			ContextAfter:  rapid.StringMatching(`[a-z0-9 ]{0,30}`).Draw(t, "caOK"),
		}
		if !validAnchorInput(goodAnchor) {
			t.Fatalf("validAnchorInput rejected valid anchor %+v", goodAnchor)
		}
		goodSegs := []Segment{
			{Type: "text", Content: rapid.StringMatching(`[a-zA-Z0-9 ]{1,20}`).Draw(t, "segText")},
			{Type: "reference", Content: "@alice", ActorID: rapid.StringMatching(`actor_[a-z0-9]{2,8}`).Draw(t, "refActor")},
		}
		body, refs, err := validateCreateInput(CreateThreadInput{
			AccountID:  "acc_1",
			DocumentID: "doc_1",
			Anchor:     &goodAnchor,
			Segments:   goodSegs,
		})
		if err != nil || body != goodSegs[0].Content+goodSegs[1].Content || len(refs) != 1 || refs[0] != goodSegs[1].ActorID {
			t.Fatalf("validateCreateInput(valid) = (%q, %v, %v)", body, refs, err)
		}

		// 2. Any anchor field with invalid UTF-8, NUL, blank required field, or over-limit runes fails.
		badText := genPropInvalidUTF8OrNUL(t, "anchorBad")
		badAnchorCase := rapid.IntRange(0, 9).Draw(t, "badAnchorCase")
		a := goodAnchor
		switch badAnchorCase {
		case 0:
			a.QuotedText = badText
		case 1:
			a.QuotedText = rapid.SampledFrom([]string{"", "   ", "\t\n"}).Draw(t, "blankQ")
		case 2:
			a.QuotedText = longQuoted
		case 3:
			a.BlockID = badText
		case 4:
			a.BlockID = rapid.SampledFrom([]string{"", "  "}).Draw(t, "blankB")
		case 5:
			a.BlockID = longBlock
		case 6:
			a.ContextBefore = badText
		case 7:
			a.ContextBefore = longCtx
		case 8:
			a.ContextAfter = badText
		case 9:
			a.ContextAfter = longCtx
		}
		if validAnchorInput(a) {
			t.Fatalf("validAnchorInput accepted bad case %d: %+v", badAnchorCase, a)
		}

		// 3. validateContent rejects invalid UTF-8 / NUL in Content or reference ActorID, blank content, bad types, > 50000 runes.
		badSegCase := rapid.IntRange(0, 6).Draw(t, "badSegCase")
		var badSegs []Segment
		switch badSegCase {
		case 0:
			badSegs = nil
		case 1:
			badSegs = []Segment{{Type: "text", Content: badText}}
		case 2:
			badSegs = []Segment{{Type: "text", Content: ""}}
		case 3:
			badSegs = []Segment{{Type: "text", Content: longSeg}}
		case 4:
			badSegs = []Segment{{Type: "text", Content: "hi", ActorID: "actor_1"}}
		case 5:
			badSegs = []Segment{{Type: "reference", Content: "@x", ActorID: badText}}
		case 6:
			badSegs = []Segment{{Type: "unknown", Content: "hi"}}
		}
		if _, _, err := validateContent(badSegs); !errors.Is(err, ErrCommentInvalidInput) {
			t.Fatalf("validateContent(bad case %d) err = %v, want ErrCommentInvalidInput", badSegCase, err)
		}

		// 4. CurrentContextSelector with invalid UTF-8, NUL, wrong kind, or > 255 bytes fails validateCreateInput.
		badCtx := rapid.SampledFrom([]*CurrentContextSelector{
			{BindingKind: "task", ContextID: "t1"},
			{BindingKind: "room", ContextID: ""},
			{BindingKind: "room", ContextID: strings.Repeat("r", 256)},
			{BindingKind: "room", ContextID: badText},
		}).Draw(t, "badCtx")
		if _, _, err := validateCreateInput(CreateThreadInput{
			AccountID:      "acc_1",
			DocumentID:     "doc_1",
			CurrentContext: badCtx,
			Anchor:         &goodAnchor,
			Segments:       goodSegs,
		}); !errors.Is(err, ErrCommentInvalidInput) {
			t.Fatalf("validateCreateInput(bad CurrentContext %+v) err = %v, want ErrCommentInvalidInput", badCtx, err)
		}
	})
}

// Regression commits: c8e24d1a9
func TestPropertyTreeFileFormatAndPublicationText(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		// 1. For ANY relative path, treeFileFormat NEVER returns "blocknote", > 32 bytes, invalid UTF-8, or control chars.
		relPath := rapid.OneOf(
			rapid.StringOfN(rapid.Rune(), 0, 128, -1),
			rapid.Custom(func(t *rapid.T) string {
				return string(rapid.SliceOfN(rapid.Byte(), 0, 80).Draw(t, "rawRel"))
			}),
			rapid.Custom(func(t *rapid.T) string {
				ext := rapid.OneOf(
					rapid.Just(genPropMixedCase(t, "bn", "blocknote")),
					rapid.Just(genPropMixedCase(t, "md", "markdown")),
					rapid.Just(genPropMixedCase(t, "htm", "html")),
					rapid.Just(strings.Repeat("x", rapid.IntRange(33, 64).Draw(t, "longExt"))),
					rapid.Custom(func(t *rapid.T) string { return genPropInvalidUTF8OrNUL(t, "badExt") }),
					rapid.StringMatching(`[a-zA-Z0-9]{1,10}`),
				).Draw(t, "ext")
				return "folder/doc." + ext
			}),
		).Draw(t, "relPath")

		got := treeFileFormat(relPath)
		if got == "" || got == "blocknote" || len(got) > 32 || !utf8.ValidString(got) || containsASCIIControl(got) {
			t.Fatalf("treeFileFormat(%q) = %q violated invariants", relPath, got)
		}
		if strings.EqualFold(path.Ext(relPath), ".blocknote") && got != "file" {
			t.Fatalf("treeFileFormat(%q) = %q, want \"file\"", relPath, got)
		}

		// 2. validPublicationText exact invariant: non-empty, len <= max, valid UTF-8, no ASCII control bytes.
		maxLen := rapid.IntRange(1, 64).Draw(t, "maxLen")
		rawText := rapid.OneOf(
			rapid.Custom(func(t *rapid.T) string {
				return string(rapid.SliceOfN(rapid.Byte(), 0, 96).Draw(t, "pubBytes"))
			}),
			rapid.StringMatching(`[a-zA-Z0-9 _.-]{1,80}`),
		).Draw(t, "rawText")

		wantOK := rawText != "" && len(rawText) <= maxLen && utf8.ValidString(rawText) && !containsASCIIControl(rawText)
		if ok := validPublicationText(rawText, maxLen); ok != wantOK {
			t.Fatalf("validPublicationText(%q, %d) = %v, want %v", rawText, maxLen, ok, wantOK)
		}
	})
}

// Regression commits: c8e24d1a9
func TestPropertyWikiPreviewPageKeyAndRefreshHash(t *testing.T) {
	t.Parallel()

	// Pre-allocate large slices/strings once outside rapid loop.
	chunk12MiB := strings.Repeat("a", 12<<20)
	over16MiB := bytes.Repeat([]byte("b"), (16<<20)+1)

	rapid.Check(t, func(t *rapid.T) {
		// 1. validWikiPageKey enforces <= 512 bytes, basename <= 255 bytes, lowercase, no "//", no traversal, ".md" suffix.
		candKey := rapid.OneOf(
			rapid.StringOfN(rapid.Rune(), 0, 100, -1),
			rapid.SampledFrom([]string{
				"", ".md", "Index.md", "a//b.md", "a/../b.md", "a/./b.md", "../a.md",
				"dir/" + strings.Repeat("a", 253) + ".md",
				strings.Repeat("a/", 260) + "x.md",
				"valid/page_1.md", "index.md",
			}),
			rapid.Custom(func(t *rapid.T) string {
				dir := rapid.StringMatching(`[a-z0-9_-]{1,10}`).Draw(t, "wdir")
				base := rapid.StringMatching(`[a-z0-9_-]{1,20}`).Draw(t, "wbase")
				return dir + "/" + base + ".md"
			}),
		).Draw(t, "wikiKey")

		okKey := validWikiPageKey(candKey)
		if okKey {
			if len(candKey) > 512 || len(path.Base(candKey)) > 255 ||
				candKey != strings.ToLower(candKey) ||
				strings.Contains(candKey, "//") ||
				strings.Contains("/"+candKey+"/", "/../") ||
				strings.Contains("/"+candKey+"/", "/./") ||
				!strings.HasSuffix(candKey, ".md") {
				t.Fatalf("validWikiPageKey accepted invalid key %q", candKey)
			}
		}

		// Uppercase, "//", basename > 255, or total length > 512 must ALWAYS be rejected.
		if validWikiPageKey("Dir/page.md") || validWikiPageKey("dir//page.md") ||
			validWikiPageKey("dir/"+strings.Repeat("x", 253)+".md") ||
			validWikiPageKey(strings.Repeat("d/", 260)+"a.md") {
			t.Fatal("validWikiPageKey accepted known invalid key")
		}

		// 2. validateWikiPreviewPages & normalizeWikiCandidates reject invalid UTF-8 and NUL.
		badContent := genPropInvalidUTF8OrNUL(t, "wikiBadContent")
		if err := validateWikiPreviewPages(map[string]string{"index.md": badContent}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("validateWikiPreviewPages(bad content) err = %v, want ErrInvalidInput", err)
		}
		if _, _, err := normalizeWikiCandidates([]WikiPageCandidate{{
			PageKey: "index.md", Markdown: []byte(badContent),
		}}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("normalizeWikiCandidates(bad content) err = %v, want ErrInvalidInput", err)
		}

		// Valid candidate sets normalize deterministically regardless of input permutation.
		pageCount := rapid.IntRange(1, 5).Draw(t, "pageCount")
		pages := make([]WikiPageCandidate, pageCount)
		previewMap := make(map[string]string, pageCount)
		for i := range pageCount {
			k := fmt.Sprintf("sec_%d/page_%d.md", i, rapid.IntRange(1, 99).Draw(t, fmt.Sprintf("pk_%d", i)))
			body := fmt.Sprintf("# Page %d\n%s", i, rapid.StringMatching(`[a-z0-9 ]{1,24}`).Draw(t, fmt.Sprintf("pb_%d", i)))
			pages[i] = WikiPageCandidate{PageKey: k, Markdown: []byte(body)}
			previewMap[k] = body
		}
		if err := validateWikiPreviewPages(previewMap); err != nil {
			t.Fatalf("validateWikiPreviewPages(valid) failed: %v", err)
		}
		norm1, hash1, err1 := normalizeWikiCandidates(pages)
		permPages := rapid.Permutation(pages).Draw(t, "permPages")
		norm2, hash2, err2 := normalizeWikiCandidates(permPages)
		if err1 != nil || err2 != nil || hash1 != hash2 || len(norm1) != len(norm2) {
			t.Fatalf("normalizeWikiCandidates permutation mismatch: err1=%v err2=%v hash1=%q hash2=%q", err1, err2, hash1, hash2)
		}

		// 3. wikiRefreshRequestHash distinguishes distinct (tenantID, captureID) pairs (without NULs in tenantID).
		t1 := rapid.StringMatching(`tenant_[a-z0-9]{1,10}`).Draw(t, "t1")
		c1 := rapid.SampledFrom([]string{"", rapid.StringMatching(`cap_[a-z0-9]{1,10}`).Draw(t, "c1v")}).Draw(t, "c1")
		t2 := rapid.StringMatching(`tenant_[a-z0-9]{1,10}`).Draw(t, "t2")
		c2 := rapid.SampledFrom([]string{"", rapid.StringMatching(`cap_[a-z0-9]{1,10}`).Draw(t, "c2v")}).Draw(t, "c2")
		if (t1 != t2 || c1 != c2) && wikiRefreshRequestHash(t1, c1) == wikiRefreshRequestHash(t2, c2) {
			t.Fatalf("wikiRefreshRequestHash collision between (%q,%q) and (%q,%q)", t1, c1, t2, c2)
		}
	})

	// Boundary checks for 16 MiB per page, 32 MiB aggregate preview cap, and > maxWikiPages count cap.
	if err := validateWikiPreviewPages(map[string]string{
		"a.md": chunk12MiB, "b.md": chunk12MiB, "c.md": chunk12MiB,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("validateWikiPreviewPages(> 32 MiB total) err = %v, want ErrInvalidInput", err)
	}
	if _, _, err := normalizeWikiCandidates([]WikiPageCandidate{{
		PageKey: "big.md", Markdown: over16MiB,
	}}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("normalizeWikiCandidates(> 16 MiB page) err = %v, want ErrInvalidInput", err)
	}
	tooManyPages := make(map[string]string, maxWikiPages+1)
	for i := range maxWikiPages + 1 {
		tooManyPages[fmt.Sprintf("p%d.md", i)] = "x"
	}
	if err := validateWikiPreviewPages(tooManyPages); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("validateWikiPreviewPages(> maxWikiPages) err = %v, want ErrInvalidInput", err)
	}
}

// Regression commits: c8e24d1a9
func TestPropertyNativeEditOperationValidation(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		pre := rapid.StringMatching(`[a-z]{1,8}`).Draw(t, "nePre")
		suf := rapid.StringMatching(`[a-z]{1,8}`).Draw(t, "neSuf")
		nulStr := pre + "\x00" + suf
		goodStr := pre + "_" + suf

		// 1. NUL byte in any of Content, Pattern, Caption, or Name MUST be rejected with ErrInvalidInput.
		fieldCase := rapid.IntRange(0, 4).Draw(t, "fieldCase")
		var nulPayload map[string]any
		var okPayload map[string]any
		switch fieldCase {
		case 0:
			nulPayload = map[string]any{
				"kind": "edit_document", "parser_version": "markdown-v1", "command": "append",
				"content": nulStr,
			}
			okPayload = map[string]any{
				"kind": "edit_document", "parser_version": "markdown-v1", "command": "append",
				"content": goodStr,
			}
		case 1:
			nulPayload = map[string]any{
				"kind": "edit_document", "parser_version": "markdown-v1", "command": "str_replace",
				"pattern": nulStr, "content": goodStr,
			}
			okPayload = map[string]any{
				"kind": "edit_document", "parser_version": "markdown-v1", "command": "str_replace",
				"pattern": goodStr, "content": goodStr,
			}
		case 2:
			nulPayload = map[string]any{
				"kind": "edit_document", "parser_version": "markdown-v1", "command": "str_replace",
				"pattern": goodStr, "content": nulStr,
			}
			okPayload = map[string]any{
				"kind": "edit_document", "parser_version": "markdown-v1", "command": "str_replace",
				"pattern": goodStr, "content": goodStr,
			}
		case 3:
			nulPayload = map[string]any{
				"kind": "edit_document", "parser_version": "markdown-v1", "command": "image_insert_after",
				"block_id": "blk_1", "asset_id": "asset_1", "caption": nulStr,
			}
			okPayload = map[string]any{
				"kind": "edit_document", "parser_version": "markdown-v1", "command": "image_insert_after",
				"block_id": "blk_1", "asset_id": "asset_1", "caption": goodStr,
			}
		case 4:
			nulPayload = map[string]any{
				"kind": "edit_document", "parser_version": "markdown-v1", "command": "file_insert_after",
				"block_id": "blk_1", "asset_id": "asset_1", "name": nulStr + ".pdf",
			}
			okPayload = map[string]any{
				"kind": "edit_document", "parser_version": "markdown-v1", "command": "file_insert_after",
				"block_id": "blk_1", "asset_id": "asset_1", "name": goodStr + ".pdf",
			}
		}

		nulRaw, err := json.Marshal(nulPayload)
		if err != nil {
			t.Fatal(err)
		}
		if err := validateNativeEditOperation(nulRaw); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("validateNativeEditOperation(NUL case %d) err = %v, want ErrInvalidInput", fieldCase, err)
		}

		okRaw, err := json.Marshal(okPayload)
		if err != nil {
			t.Fatal(err)
		}
		if err := validateNativeEditOperation(okRaw); err != nil {
			t.Fatalf("validateNativeEditOperation(valid case %d) failed: %v", fieldCase, err)
		}

		// 2. Disallowed field combinations, wrong parser_version, or null field values are rejected.
		badEdit := rapid.SampledFrom([]string{
			`{"kind":"edit_document","parser_version":"markdown-v2","command":"append","content":"ok"}`,
			`{"kind":"edit_document","parser_version":"markdown-v1","command":"append","content":null}`,
			`{"kind":"edit_document","parser_version":"markdown-v1","command":"append","content":"ok","title":"disallowed"}`,
			`{"kind":"edit_document","parser_version":"markdown-v1","command":"block_delete","block_id":"b1","start_block_id":"b1","end_block_id":"b2"}`,
			`{"kind":"edit_document","parser_version":"markdown-v1","command":"set_title","title":"bad\u0000title"}`,
		}).Draw(t, "badEdit")
		if err := validateNativeEditOperation(json.RawMessage(badEdit)); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("validateNativeEditOperation(%s) err = %v, want ErrInvalidInput", badEdit, err)
		}
	})

	t.Run("raw_invalid_utf8_in_native_edit_json", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			badByte := rapid.SampledFrom([]byte{0x80, 0xc0, 0xfe, 0xff}).Draw(t, "badByte")
			fieldKind := rapid.IntRange(0, 3).Draw(t, "fieldKind")
			var rawEdit []byte
			switch fieldKind {
			case 0:
				rawEdit = append([]byte(`{"kind":"edit_document","parser_version":"markdown-v1","command":"append","content":"a`), badByte)
				rawEdit = append(rawEdit, []byte(`b"}`)...)
			case 1:
				rawEdit = append([]byte(`{"kind":"edit_document","parser_version":"markdown-v1","command":"str_replace","block_id":"b1","content":"ok","pattern":"a`), badByte)
				rawEdit = append(rawEdit, []byte(`b"}`)...)
			case 2:
				rawEdit = append([]byte(`{"kind":"edit_document","parser_version":"markdown-v1","command":"image_insert_after","block_id":"b1","asset_id":"asset_1","caption":"a`), badByte)
				rawEdit = append(rawEdit, []byte(`b"}`)...)
			default:
				rawEdit = append([]byte(`{"kind":"edit_document","parser_version":"markdown-v1","command":"file_insert_after","block_id":"b1","asset_id":"asset_1","name":"a`), badByte)
				rawEdit = append(rawEdit, []byte(`b"}`)...)
			}
			if err := validateNativeEditOperation(rawEdit); !errors.Is(err, ErrInvalidInput) {
				t.Fatalf("validateNativeEditOperation(raw invalid UTF-8, kind=%d) = %v, want ErrInvalidInput", fieldKind, err)
			}
		})
	})
}
