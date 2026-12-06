package document

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
)

func TestCommentCurrentContextAndInputValidation(t *testing.T) {
	if !validCurrentContextInput(nil) {
		t.Fatal("nil current context must be valid")
	}
	if !validCurrentContextInput(&CurrentContextSelector{BindingKind: "room", ContextID: "room_valid_1"}) {
		t.Fatal("valid room current context rejected")
	}
	for name, selector := range map[string]*CurrentContextSelector{
		"non-room kind": {BindingKind: "task", ContextID: "task_1"},
		"empty id":      {BindingKind: "room", ContextID: ""},
		"too long":      {BindingKind: "room", ContextID: strings.Repeat("a", 256)},
		"nul byte":      {BindingKind: "room", ContextID: "room_\x00bad"},
		"invalid utf8":  {BindingKind: "room", ContextID: "room_\xffbad"},
	} {
		t.Run("selector/"+name, func(t *testing.T) {
			if validCurrentContextInput(selector) {
				t.Fatalf("selector %+v unexpectedly accepted", selector)
			}
			_, _, err := validateCreateInput(CreateThreadInput{
				AccountID:      "acc_1",
				DocumentID:     "doc_1",
				CurrentContext: selector,
				Anchor: &AnchorInput{
					QuotedText: "selected",
					BlockID:    "block_1",
				},
				Segments: []Segment{{Type: "text", Content: "hello"}},
			})
			if !errors.Is(err, ErrCommentInvalidInput) {
				t.Fatalf("validateCreateInput error=%v want ErrCommentInvalidInput", err)
			}
		})
	}

	// NUL bytes and invalid UTF-8 must be rejected across anchors, segments,
	// reaction emojis, and comment replacements.
	for name, anchor := range map[string]AnchorInput{
		"quoted nul":  {QuotedText: "ab\x00cd", BlockID: "blk"},
		"quoted utf8": {QuotedText: "ab\xffcd", BlockID: "blk"},
		"block nul":   {QuotedText: "quote", BlockID: "blk\x001"},
		"block utf8":  {QuotedText: "quote", BlockID: "blk\xff1"},
		"before nul":  {QuotedText: "quote", BlockID: "blk", ContextBefore: "pre\x00"},
		"before utf8": {QuotedText: "quote", BlockID: "blk", ContextBefore: "pre\xff"},
		"after nul":   {QuotedText: "quote", BlockID: "blk", ContextAfter: "post\x00"},
		"after utf8":  {QuotedText: "quote", BlockID: "blk", ContextAfter: "post\xff"},
	} {
		t.Run("anchor/"+name, func(t *testing.T) {
			if validAnchorInput(anchor) {
				t.Fatalf("anchor %+v unexpectedly accepted", anchor)
			}
		})
	}

	for name, segs := range map[string][]Segment{
		"content invalid utf8": {{Type: "text", Content: "bad\xfftext"}},
		"content nul":          {{Type: "text", Content: "bad\x00text"}},
		"ref actor nul":        {{Type: "reference", Content: "@a", ActorID: "actor_\x00"}},
		"ref actor utf8":       {{Type: "reference", Content: "@a", ActorID: "actor_\xff"}},
	} {
		t.Run("segments/"+name, func(t *testing.T) {
			if _, _, err := validateContent(segs); !errors.Is(err, ErrCommentInvalidInput) {
				t.Fatalf("validateContent error=%v want ErrCommentInvalidInput", err)
			}
		})
	}

	svc := &CommentService{}
	for _, badEmoji := range []string{"ok\x00", "bad\xff"} {
		if err := svc.PutReaction(context.Background(), ReactionInput{
			AccountID: "acc_1", CommentID: "c_1", Emoji: badEmoji,
		}); !errors.Is(err, ErrCommentInvalidInput) {
			t.Fatalf("PutReaction(%q) error=%v want ErrCommentInvalidInput", badEmoji, err)
		}
	}

	if ValidCommentReplacement("hello\x00world") || ValidCommentReplacement("bad\xff") {
		t.Fatal("ValidCommentReplacement accepted NUL or invalid UTF-8")
	}
}

func TestMarkdownImportBlocksDangerousSchemesAndObfuscation(t *testing.T) {
	pngURI := "data:image/png;base64," + embeddedPNG
	rejected := map[string]string{
		"nul byte":                     "hello\x00world",
		"html leading space data":      `<img src="   ` + pngURI + `">`,
		"html entity data":             `<img src="&#100;ata:text/html;base64,PGgxPg==">`,
		"html entity tab javascript":   `<a href="&#x6a;ava&#x09;script:alert(1)">click</a>`,
		"html srcset data":             `<img srcset="https://ok.example/a.png 1x, ` + pngURI + ` 2x">`,
		"html object data uri":         `<object data="data:text/html;base64,PGgxPg=="></object>`,
		"html iframe srcdoc":           `<iframe srcdoc="<script>alert(1)</script>"></iframe>`,
		"html unquoted vbscript":       `<a href=vbscript:msgbox(1)>x</a>`,
		"md link javascript":           `[click](javascript:alert(1))`,
		"md link entity js":            `[click](&#106;avascript:alert(1))`,
		"md link entity tab js":        `[click](java&#x09;script:alert(1))`,
		"md link angle tab js":         `[click](<java&#x09;script:alert(1)>)`,
		"md link backslash colon js":   `[click](javascript\:alert(1))`,
		"md link vbscript":             `[click](vbscript:msgbox(1))`,
		"md link data html":            `[click](data:text/html;base64,PGgxPg==)`,
		"md link entity data html":     `[click](&#100;ata:text/html;base64,PGgxPg==)`,
		"md link backslash data html":  `[click](data\:text/html;base64,PGgxPg==)`,
		"md autolink javascript":       `<javascript:alert(1)>`,
		"md autolink data":             `<data:text/html;base64,PGgxPg==>`,
		"md image javascript":          `![pic](javascript:alert(1))`,
		"md image entity data":         `![pic](&#100;ata:text/html;base64,PGgxPg==)`,
		"md image backslash data":      `![pic](data\:text/html;base64,PGgxPg==)`,
		"md image control prefix data": "![pic](\x01" + pngURI + ")",
	}
	for name, src := range rejected {
		t.Run("reject/"+name, func(t *testing.T) {
			if _, err := PrepareImport([]byte(src)); !errors.Is(err, ErrInvalidMarkdown) {
				t.Fatalf("PrepareImport(%s) error=%v want ErrInvalidMarkdown", name, err)
			}
		})
	}

	allowed := map[string]string{
		"https link":      `[docs](https://example.com/guide)`,
		"relative link":   `[local](/docs/readme.md)`,
		"mailto link":     `[mail](mailto:user@example.com)`,
		"benign raw html": `<p><img src="https://example.com/a.png" alt="ok"></p>`,
		"benign srcset":   `<img srcset="https://example.com/a.png 1x, https://example.com/b.png 2x">`,
	}
	for name, src := range allowed {
		t.Run("allow/"+name, func(t *testing.T) {
			if _, err := PrepareImport([]byte(src)); err != nil {
				t.Fatalf("PrepareImport(%s) unexpectedly failed: %v", name, err)
			}
		})
	}
}

func TestMarkdownImportRewriteRefusesEscapedDataImageBypass(t *testing.T) {
	// CommonMark entity or backslash-escaped data: image destinations must be
	// rejected during PrepareImport so they can never pass through unrewritten.
	escapedPNG := strings.Replace(embeddedPNG, "+", `\+`, 1)
	if escapedPNG == embeddedPNG {
		t.Fatal("test fixture embeddedPNG must contain '+'")
	}
	for name, src := range map[string]string{
		"backslash payload": "![escaped](data:image/png;base64," + escapedPNG + ")\n",
		"entity scheme":     "![escaped](&#100;ata:image/png;base64," + embeddedPNG + ")\n",
		"backslash colon":   "![escaped](data\\:image/png;base64," + embeddedPNG + ")\n",
	} {
		t.Run("prepare/"+name, func(t *testing.T) {
			if _, err := PrepareImport([]byte(src)); !errors.Is(err, ErrInvalidMarkdown) {
				t.Fatalf("PrepareImport(%s) error=%v want ErrInvalidMarkdown", name, err)
			}
		})
	}

	// Defense in depth in Rewrite: if a tracked data URI cannot be matched in
	// non-code source bytes, Rewrite must fail closed rather than returning raw
	// data: URIs untouched.
	literalURI := "data:image/png;base64," + embeddedPNG
	prepared, err := PrepareImport([]byte("![img](" + literalURI + ")\n"))
	if err != nil {
		t.Fatalf("PrepareImport literal failed: %v", err)
	}
	prepared.source = []byte("![img](data:image/png;base64,other)\n")
	if _, err := prepared.Rewrite(map[string]string{prepared.Assets[0].Key: "asset_1"}); !errors.Is(err, ErrInvalidMarkdown) {
		t.Fatalf("Rewrite unmatched URI error=%v want ErrInvalidMarkdown", err)
	}
}

func TestAssetPlanAndMagicByteHardening(t *testing.T) {
	store, err := artifactstore.NewLocalStore(t.TempDir(), 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	svc := NewWithObjectStore(nil, store)
	digest := sha256.Sum256([]byte("payload"))
	hexDigest := hex.EncodeToString(digest[:])

	for _, blocked := range []string{
		"text/html",
		"application/xhtml+xml",
		"image/svg+xml",
		"text/javascript",
		"application/javascript",
		"application/x-javascript",
		"text/ecmascript",
		"application/ecmascript",
	} {
		plan := PlanAssetInput{
			AccountID: "acc_1", DocumentID: "doc_1",
			Filename: "file.dat", MediaType: blocked,
			SizeBytes: 7, SHA256: hexDigest, IdempotencyKey: "asset-key-123456",
		}
		if svc.validAssetPlan(plan) {
			t.Fatalf("blocked media type %q was accepted by validAssetPlan", blocked)
		}
	}

	for _, badName := range []string{
		"evil\r\nSet-Cookie: a=1",
		"bad\nname.png",
		"bad\tname.png",
		"bad\x01name.png",
		"bad\x7fname.png",
		"bad\xffname.png",
		"../escape.png",
		"sub/file.png",
	} {
		if validAssetFilename(badName) {
			t.Fatalf("unsafe filename %q was accepted", badName)
		}
	}

	validPlan := PlanAssetInput{
		AccountID: "acc_1", DocumentID: "doc_1",
		Filename: "diagram.png", MediaType: "image/png",
		SizeBytes: 7, SHA256: hexDigest, IdempotencyKey: "asset-key-123456",
	}
	if !svc.validAssetPlan(validPlan) {
		t.Fatal("valid image/png plan rejected")
	}

	// Verify magic-byte stream verification accepts valid PNG and preserves full
	// content, while rejecting HTML/SVG/text polyglots declared as raster images.
	pngBytes, err := base64.StdEncoding.DecodeString(embeddedPNG)
	if err != nil {
		t.Fatal(err)
	}
	verifiedReader, err := verifyAssetUploadStream("image/png", bytes.NewReader(pngBytes))
	if err != nil {
		t.Fatalf("valid PNG rejected: %v", err)
	}
	roundTrip, err := io.ReadAll(verifiedReader)
	if err != nil || !bytes.Equal(roundTrip, pngBytes) {
		t.Fatalf("verified PNG bytes mismatch: err=%v len=%d want=%d", err, len(roundTrip), len(pngBytes))
	}

	for name, payload := range map[string][]byte{
		"html as png":  []byte("<html><body><script>alert(1)</script></body></html>"),
		"svg as png":   []byte(`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>`),
		"text as png":  []byte("plain text masquerading as png"),
		"empty as png": {},
	} {
		t.Run("polyglot/"+name, func(t *testing.T) {
			if _, err := verifyAssetUploadStream("image/png", bytes.NewReader(payload)); !errors.Is(err, ErrAssetContentMismatch) {
				t.Fatalf("verifyAssetUploadStream(%s) error=%v want ErrAssetContentMismatch", name, err)
			}
		})
	}
}

func TestConnectionTokenRejectsEmptyKeyInvalidClaimsAndRaces(t *testing.T) {
	validClaims := ConnectionTokenClaims{
		SessionID:       "sess_1",
		DocumentID:      "doc_1",
		ActorID:         "actor_1",
		Mode:            "write",
		ExpiresAtMillis: time.Now().Add(time.Minute).UnixMilli(),
		PermissionCount: 1,
	}
	if _, err := signConnectionToken(nil, validClaims); err == nil {
		t.Fatal("signConnectionToken accepted nil key")
	}
	if _, err := signConnectionToken([]byte{}, validClaims); err == nil {
		t.Fatal("signConnectionToken accepted empty key")
	}

	badClaims := []ConnectionTokenClaims{
		{DocumentID: "doc_1", ActorID: "actor_1", Mode: "write", ExpiresAtMillis: 1000},
		{SessionID: "s", ActorID: "actor_1", Mode: "write", ExpiresAtMillis: 1000},
		{SessionID: "s", DocumentID: "doc_1", Mode: "write", ExpiresAtMillis: 1000},
		{SessionID: "s", DocumentID: "doc_1", ActorID: "actor_1", Mode: "admin", ExpiresAtMillis: 1000},
		{SessionID: "s", DocumentID: "doc_1", ActorID: "actor_1", Mode: "read", ExpiresAtMillis: 0},
		{SessionID: "s", DocumentID: "doc_1", ActorID: "actor_1", Mode: "read", ExpiresAtMillis: 1000, PermissionCount: -1},
	}
	for i, claims := range badClaims {
		if _, err := signConnectionToken([]byte("secret-key"), claims); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("case %d: error=%v want ErrInvalidInput", i, err)
		}
	}

	// Unconfigured Service must derive a non-empty CSPRNG ephemeral key that
	// never verifies against an empty HMAC key, and concurrent config + reads
	// must be race-free.
	svc := New(nil)
	svc.ConfigureConnectionTokens("   ")
	key, err := svc.signingConnectionTokenKey()
	if err != nil || len(key) < 32 {
		t.Fatalf("ephemeral key len=%d err=%v", len(key), err)
	}
	token, err := signConnectionToken(key, validClaims)
	if err != nil {
		t.Fatal(err)
	}
	encoded, sig, _ := strings.Cut(token, ".")
	sigBytes, err := base64.RawURLEncoding.DecodeString(sig)
	if err != nil {
		t.Fatal(err)
	}
	if hmac.Equal(sigBytes, connectionTokenMAC(nil, encoded)) {
		t.Fatal("ephemeral key token verified under empty key")
	}

	var wg sync.WaitGroup
	for g := range 16 {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := range 64 {
				if (id+i)%2 == 0 {
					svc.ConfigureConnectionTokens(fmt.Sprintf("key-%d-%d", id, i))
					svc.ConfigureAssets(AssetOptions{MaxAssetBytes: int64(1024 + i)})
				} else {
					svc.ConfigureConnectionTokens("")
					if k, kErr := svc.signingConnectionTokenKey(); kErr != nil || len(k) == 0 {
						t.Errorf("concurrent signingConnectionTokenKey failed: len=%d err=%v", len(k), kErr)
					}
					if opts := svc.resolvedAssetOptions(); opts.MaxAssetBytes <= 0 {
						t.Errorf("concurrent resolvedAssetOptions invalid: %+v", opts)
					}
				}
			}
		}(g)
	}
	wg.Wait()
}

func TestSemanticBlocksDepthCountAndNulHardening(t *testing.T) {
	// Nested children exceeding total limit of 2048 blocks must be rejected.
	children := make([]any, 2048)
	for i := range children {
		children[i] = map[string]any{"id": fmt.Sprintf("child_%d", i)}
	}
	tooManyNested := []map[string]any{{"id": "root", "children": children}}
	if validSemanticBlocks(tooManyNested, true) {
		t.Fatal("validSemanticBlocks accepted 2049 total nested blocks")
	}

	// Build depth 64 (valid) vs depth 65 (rejected).
	buildChain := func(depth int) []map[string]any {
		node := map[string]any{"id": fmt.Sprintf("node_%d", depth)}
		for level := depth - 1; level >= 1; level-- {
			node = map[string]any{
				"id":       fmt.Sprintf("node_%d", level),
				"children": []any{node},
			}
		}
		return []map[string]any{node}
	}
	if !validSemanticBlocks(buildChain(maxSemanticBlockDepth), true) {
		t.Fatalf("validSemanticBlocks rejected depth %d", maxSemanticBlockDepth)
	}
	if validSemanticBlocks(buildChain(maxSemanticBlockDepth+1), true) {
		t.Fatalf("validSemanticBlocks accepted depth %d", maxSemanticBlockDepth+1)
	}

	// NUL bytes in replace_body_html and native_edit fields must be rejected.
	if err := validateSemanticOperation(json.RawMessage(`{"kind":"replace_body_html","html":"<p>a\u0000b</p>"}`)); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("replace_body_html NUL error=%v want ErrInvalidInput", err)
	}
	for name, raw := range map[string]string{
		"append nul":      `{"kind":"edit_document","parser_version":"markdown-v1","command":"append","content":"a\u0000b"}`,
		"str_replace nul": `{"kind":"edit_document","parser_version":"markdown-v1","command":"str_replace","pattern":"a\u0000b","content":"ok"}`,
		"caption nul":     `{"kind":"edit_document","parser_version":"markdown-v1","command":"image_insert_after","block_id":"b1","asset_id":"a1","caption":"c\u0000d"}`,
		"name nul":        `{"kind":"edit_document","parser_version":"markdown-v1","command":"file_insert_after","block_id":"b1","asset_id":"a1","name":"f\u0000.pdf"}`,
	} {
		t.Run("native_edit/"+name, func(t *testing.T) {
			if err := validateNativeEditOperation(json.RawMessage(raw)); !errors.Is(err, ErrInvalidInput) {
				t.Fatalf("validateNativeEditOperation(%s) error=%v want ErrInvalidInput", name, err)
			}
		})
	}
}

func TestWikiCandidateHTTPGeneratorRedirectAndStreamCaps(t *testing.T) {
	var redirectHits atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirectHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer target.Close()

	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL, http.StatusTemporaryRedirect)
	}))
	defer redirector.Close()

	callerClient := &http.Client{Timeout: 5 * time.Second}
	gen, err := NewHTTPWikiCandidateGenerator(redirector.URL, "secret-token-value", callerClient)
	if err != nil {
		t.Fatal(err)
	}
	if callerClient.CheckRedirect != nil {
		t.Fatal("NewHTTPWikiCandidateGenerator mutated caller http.Client")
	}

	noteDigest := sha256.Sum256([]byte("note"))
	noteSHA := hex.EncodeToString(noteDigest[:])
	_, err = gen.GenerateWikiCandidates(context.Background(), WikiCandidateGenerationRequest{
		RefreshID:             "refresh_redirect_1",
		TenantID:              "tenant_1",
		GeneratorAgentActorID: "actor_agent_1",
		Mode:                  "initialize",
		Changes: WikiCandidateSourceChanges{
			Added: []WikiCandidateSource{{
				DocumentID:        "doc_1",
				DocumentVersionID: "ver_1",
				Filename:          "note.md",
				SHA256:            noteSHA,
				SizeBytes:         4,
				Content:           []byte("note"),
			}},
		},
	})
	if !errors.Is(err, ErrRuntimeUnavailable) {
		t.Fatalf("redirect error=%v want ErrRuntimeUnavailable", err)
	}
	if redirectHits.Load() != 0 {
		t.Fatalf("redirect target was contacted %d times; Authorization token must not follow redirects", redirectHits.Load())
	}

	// Preview stream with > maxWikiPreviewFrames must be rejected.
	var streamBuf bytes.Buffer
	for i := 0; i <= maxWikiPreviewFrames; i++ {
		streamBuf.WriteString(`{"kind":"preview","pages":{"index.md":"v"}}` + "\n")
	}
	streamBuf.WriteString(`{"kind":"final","status":200,"body":{"wiki_refresh_id":"r","pages":[]}}` + "\n")
	if _, _, err := readWikiPreviewStream(&streamBuf, func(map[string]string) error { return nil }); !errors.Is(err, ErrRuntimeUnavailable) {
		t.Fatalf("excessive preview frames error=%v want ErrRuntimeUnavailable", err)
	}

	// Missing terminal frame must fail closed.
	if _, _, err := readWikiPreviewStream(strings.NewReader(`{"kind":"preview","pages":{"index.md":"ok"}}`+"\n"), func(map[string]string) error { return nil }); !errors.Is(err, ErrRuntimeUnavailable) {
		t.Fatalf("unterminated preview stream error=%v want ErrRuntimeUnavailable", err)
	}

	// Valid NDJSON stream with charset parameter in Content-Type succeeds.
	pageContent := []byte("# Index\n")
	pageSum := sha256.Sum256(pageContent)
	finalBody, err := json.Marshal(map[string]any{
		"wiki_refresh_id": "refresh_ndjson_1",
		"pages": []map[string]any{{
			"page_key":         "index.md",
			"markdown_content": base64.StdEncoding.EncodeToString(pageContent),
			"markdown_sha256":  hex.EncodeToString(pageSum[:]),
		}},
		"unsettled_sources": []any{},
		"deferred_sources":  []any{},
	})
	if err != nil {
		t.Fatal(err)
	}
	ndjsonServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/x-ndjson; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `{"kind":"preview","pages":{"index.md":"# Draft"}}`+"\n")
		_, _ = fmt.Fprintf(w, `{"kind":"final","status":200,"body":%s}`+"\n", finalBody)
	}))
	defer ndjsonServer.Close()

	ndjsonGen, err := NewHTTPWikiCandidateGenerator(ndjsonServer.URL, "secret-token-value", nil)
	if err != nil {
		t.Fatal(err)
	}
	previews := 0
	res, err := ndjsonGen.GenerateWikiCandidates(context.Background(), WikiCandidateGenerationRequest{
		RefreshID:             "refresh_ndjson_1",
		TenantID:              "tenant_1",
		GeneratorAgentActorID: "actor_agent_1",
		Mode:                  "initialize",
		SavePreview: func(pages map[string]string) error {
			previews++
			return validateWikiPreviewPages(pages)
		},
		Changes: WikiCandidateSourceChanges{
			Added: []WikiCandidateSource{{
				DocumentID:        "doc_1",
				DocumentVersionID: "ver_1",
				Filename:          "note.md",
				SHA256:            noteSHA,
				SizeBytes:         4,
				Content:           []byte("note"),
			}},
		},
	})
	if err != nil || previews != 1 || len(res.Pages) != 1 || res.Pages[0].PageKey != "index.md" {
		t.Fatalf("ndjson generation result=%+v previews=%d err=%v", res, previews, err)
	}
}

func TestWikiCandidateAndPreviewValidation(t *testing.T) {
	// Total preview size cap (> 32 MiB across multiple pages).
	big := strings.Repeat("a", 12<<20)
	if err := validateWikiPreviewPages(map[string]string{
		"a.md": big,
		"b.md": big,
		"c.md": big,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("oversized total preview error=%v want ErrInvalidInput", err)
	}
	if err := validateWikiPreviewPages(map[string]string{"index.md": "bad\x00nul"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("preview NUL error=%v want ErrInvalidInput", err)
	}
	if err := validateWikiPreviewPages(map[string]string{"index.md": "bad\xffutf8"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("preview invalid UTF-8 error=%v want ErrInvalidInput", err)
	}

	// Candidate normalization rejects NUL, invalid UTF-8, and basename > 255.
	for name, candidate := range map[string]WikiPageCandidate{
		"nul markdown":  {PageKey: "index.md", Markdown: []byte("a\x00b")},
		"invalid utf8":  {PageKey: "index.md", Markdown: []byte{0xff, 0xfe}},
		"long basename": {PageKey: "dir/" + strings.Repeat("a", 253) + ".md", Markdown: []byte("# ok")},
	} {
		t.Run("candidate/"+name, func(t *testing.T) {
			if _, _, err := normalizeWikiCandidates([]WikiPageCandidate{candidate}); !errors.Is(err, ErrInvalidInput) {
				t.Fatalf("normalizeWikiCandidates(%s) error=%v want ErrInvalidInput", name, err)
			}
		})
	}

	// Refresh request hash isolates nightly vs meeting refreshes and distinct captures.
	nightly := wikiRefreshRequestHash("tenant_1", "")
	meetingA := wikiRefreshRequestHash("tenant_1", "capture_a")
	meetingB := wikiRefreshRequestHash("tenant_1", "capture_b")
	if nightly == meetingA || meetingA == meetingB {
		t.Fatal("wikiRefreshRequestHash collided across capture scopes")
	}
}

func TestInputPathCursorSearchTextAndMetadataHardening(t *testing.T) {
	if ValidDocumentTitle("title\x00bad") || validFolderName("folder\x00bad") {
		t.Fatal("title/folder validators accepted NUL")
	}

	for _, bad := range []string{"a\x01b.html", "a\r\nb.html", "a\x7fb.html", "a\xffb.html"} {
		if _, err := canonicalRequestPath(bad); !errors.Is(err, ErrInvalidPath) {
			t.Fatalf("canonicalRequestPath(%q) error=%v want ErrInvalidPath", bad, err)
		}
		if _, err := Parse(bad); !errors.Is(err, ErrInvalidArtifactPath) {
			t.Fatalf("Parse(%q) error=%v want ErrInvalidArtifactPath", bad, err)
		}
	}

	// Oversized cursor and room/wiki cursors with missing ID or zero Updated.
	if _, err := decodeCursor(strings.Repeat("A", 4097), "library", "acc_1", "owned"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("oversized cursor error=%v want ErrInvalidInput", err)
	}
	for _, kind := range []string{"room", "wiki"} {
		badEncoded, err := encodeCursor(cursorState{
			Kind:          kind,
			PrincipalHash: principalHash("acc_1"),
			Filter:        "scope_1",
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := decodeCursor(badEncoded, kind, "acc_1", "scope_1"); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("empty %s cursor error=%v want ErrInvalidInput", kind, err)
		}
	}

	// MarkdownToSearchText produces valid UTF-8 with no NUL bytes.
	cleaned := MarkdownToSearchText("alpha\xff\xfe\x00beta")
	if !utf8.ValidString(cleaned) || strings.ContainsRune(cleaned, '\x00') || !strings.Contains(cleaned, "alpha") || !strings.Contains(cleaned, "beta") {
		t.Fatalf("MarkdownToSearchText produced %q", cleaned)
	}

	// treeFileFormat prevents blocknote masquerade and oversized extensions.
	if got := treeFileFormat("doc.blocknote"); got != "file" {
		t.Fatalf("treeFileFormat(.blocknote)=%q want file", got)
	}
	if got := treeFileFormat("doc.BLOCKNOTE"); got != "file" {
		t.Fatalf("treeFileFormat(.BLOCKNOTE)=%q want file", got)
	}
	if got := treeFileFormat("doc." + strings.Repeat("a", 33)); got != "file" {
		t.Fatalf("treeFileFormat(long ext)=%q want file", got)
	}
	if got := treeFileFormat("doc.TXT"); got != "txt" {
		t.Fatalf("treeFileFormat(.TXT)=%q want txt", got)
	}
	if validPublicationText("ok\nline", 64) || validPublicationText("ok\x00nul", 64) {
		t.Fatal("validPublicationText accepted control characters")
	}

	// Nil/empty/control-char guards across entrypoints.
	var nilService *Service
	if _, err := nilService.CreateMessageTreeTx(context.Background(), nil, AgentTreePublicationInput{}, nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil CreateMessageTreeTx error=%v want ErrInvalidInput", err)
	}
	if _, err := nilService.DownloadHumanFileAs(context.Background(), "", "doc_1", "markdown"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("DownloadHumanFileAs empty account error=%v want ErrInvalidInput", err)
	}
	if _, err := nilService.DownloadAgentFileConditional(context.Background(), "", "agent_1", "doc_1", "markdown", ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("DownloadAgentFileConditional empty tenant error=%v want ErrInvalidInput", err)
	}

	svc := New(nil)
	if _, err := svc.ReplaceAgentDocumentBody(context.Background(), ReplaceAgentDocumentBodyInput{
		Principal:      &agentcredential.Principal{TenantID: "t", AgentActorID: "a"},
		DocumentID:     "doc_1",
		BaseRevisionID: "rev_1",
		OperationID:    "op-12345678",
		Format:         "html",
		Content:        strings.NewReader("<p>a\x00b</p>"),
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ReplaceAgentDocumentBody NUL error=%v want ErrInvalidInput", err)
	}

	if _, err := svc.UploadVersion(context.Background(), UploadDocumentVersionInput{
		AccountID:                "acc_1",
		DocumentID:               "doc_1",
		ExpectedCurrentVersionID: "ver_1",
		IdempotencyKey:           "upload-ver-key-1",
		Filename:                 "bad\r\nname.txt",
		RepresentationFormat:     "plain_text",
		MediaType:                "text/plain",
		Content:                  strings.NewReader("hello"),
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("UploadVersion control filename error=%v want ErrInvalidInput", err)
	}

	if _, err := svc.CreateMessageAttachmentTx(context.Background(), nil, CreateMessageAttachmentInput{
		TenantID: "t", RoomID: "r", ActorID: "a", UploadID: "u",
		Filename: "ok.txt", RepresentationFormat: "plain_text", MediaType: "text/plain",
		ObjectKey: "obj", SizeBytes: 1, SHA256: strings.Repeat("Z", 64),
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("CreateMessageAttachmentTx invalid SHA256 error=%v want ErrInvalidInput", err)
	}
}
