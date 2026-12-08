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
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"unicode/utf8"

	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"pgregory.net/rapid"
)

func genPropMixedCase(t *rapid.T, label, s string) string {
	out := make([]byte, len(s))
	for i := range len(s) {
		ch := s[i]
		if ch >= 'a' && ch <= 'z' && rapid.Bool().Draw(t, fmt.Sprintf("%s_u_%d", label, i)) {
			ch -= 'a' - 'A'
		}
		out[i] = ch
	}
	return string(out)
}

func genPropInvalidUTF8OrNUL(t *rapid.T, label string) string {
	pre := rapid.StringMatching(`[a-z]{1,6}`).Draw(t, label+"_pre")
	suf := rapid.StringMatching(`[a-z]{0,6}`).Draw(t, label+"_suf")
	if rapid.Bool().Draw(t, label+"_nul") {
		return pre + "\x00" + suf
	}
	bad := rapid.SampledFrom([]byte{0x80, 0xc0, 0xfe, 0xff}).Draw(t, label+"_bad")
	return pre + string([]byte{bad}) + suf
}

// Regression commits: f23c1e169
func TestPropertyLatestProjectionFlightCoalescingPanicAndClose(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		scenario := rapid.IntRange(0, 2).Draw(t, "scenario")
		waiters := rapid.IntRange(2, 5).Draw(t, "waiters")
		docID := fmt.Sprintf("doc_%d", rapid.IntRange(1, 100).Draw(t, "docN"))
		revID := fmt.Sprintf("rev_%d", rapid.IntRange(1, 20).Draw(t, "revN"))
		format := rapid.SampledFrom([]string{"markdown", "plain_text", "html"}).Draw(t, "format")
		candidate := latestProjectionCandidate{
			documentID:           docID,
			revisionID:           revID,
			representationFormat: format,
		}
		key := "tenant_1\x00" + docID + "\x00" + revID + "\x00" + format

		svc := New(nil)
		defer svc.Close()

		switch scenario {
		case 0:
			// Coalescing across identical keys + distinct key independence.
			var sameCalls atomic.Int32
			started := make(chan struct{})
			release := make(chan struct{})
			wantSettled := rapid.Bool().Draw(t, "wantSettled")
			wantErr := error(nil)
			if !wantSettled && rapid.Bool().Draw(t, "withErr") {
				wantErr = ErrRuntimeUnavailable
			}
			svc.materializeProjection = func(_ context.Context, _ string, c latestProjectionCandidate) (bool, error) {
				if c.documentID == docID {
					if sameCalls.Add(1) == 1 {
						close(started)
					}
					<-release
					return wantSettled, wantErr
				}
				return true, nil
			}

			type res struct {
				settled bool
				err     error
			}
			results := make([]res, waiters)
			var wg sync.WaitGroup
			wg.Add(1)
			go func() {
				defer wg.Done()
				s, err := svc.ensureLatestProjection(context.Background(), "tenant_1", candidate)
				results[0] = res{settled: s, err: err}
			}()
			<-started
			// Spawn remaining waiters while flight is guaranteed in-flight.
			for i := 1; i < waiters; i++ {
				wg.Add(1)
				go func(idx int) {
					defer wg.Done()
					s, err := svc.ensureLatestProjection(context.Background(), "tenant_1", candidate)
					results[idx] = res{settled: s, err: err}
				}(i)
			}
			// Wait until all waiters have attached to the same flight entry.
			for {
				svc.latestProjectionMu.Lock()
				f := svc.latestProjectionFlights[key]
				n := 0
				if f != nil {
					n = f.waiters
				}
				svc.latestProjectionMu.Unlock()
				if n == waiters {
					break
				}
				runtime.Gosched()
			}
			// A distinct key must not be blocked by the first key's flight.
			otherSettled, otherErr := svc.ensureLatestProjection(context.Background(), "tenant_1", latestProjectionCandidate{
				documentID:           "distinct_" + docID,
				revisionID:           revID,
				representationFormat: format,
			})
			if !otherSettled || otherErr != nil {
				close(release)
				wg.Wait()
				t.Fatalf("distinct key failed while other key in-flight: (%v, %v)", otherSettled, otherErr)
			}
			close(release)
			wg.Wait()

			if got := sameCalls.Load(); got != 1 {
				t.Fatalf("identical key materialized %d times across %d waiters, want 1", got, waiters)
			}
			for i, r := range results {
				if r.settled != wantSettled || !errors.Is(r.err, wantErr) {
					t.Fatalf("waiter %d got (%v, %v), want (%v, %v)", i, r.settled, r.err, wantSettled, wantErr)
				}
			}

		case 1:
			// Panicking materializer converts panic to error, unblocks all waiters, and cleans map entry.
			var calls atomic.Int32
			started := make(chan struct{})
			release := make(chan struct{})
			panicPayload := rapid.StringMatching(`[a-z0-9_]{3,12}`).Draw(t, "panicPayload")
			svc.materializeProjection = func(_ context.Context, _ string, _ latestProjectionCandidate) (bool, error) {
				if calls.Add(1) == 1 {
					close(started)
					<-release
					panic(panicPayload)
				}
				return true, nil
			}
			errs := make([]error, waiters)
			var wg sync.WaitGroup
			wg.Add(1)
			go func() {
				defer wg.Done()
				_, errs[0] = svc.ensureLatestProjection(context.Background(), "tenant_1", candidate)
			}()
			<-started
			for i := 1; i < waiters; i++ {
				wg.Add(1)
				go func(idx int) {
					defer wg.Done()
					_, errs[idx] = svc.ensureLatestProjection(context.Background(), "tenant_1", candidate)
				}(i)
			}
			for {
				svc.latestProjectionMu.Lock()
				f := svc.latestProjectionFlights[key]
				n := 0
				if f != nil {
					n = f.waiters
				}
				svc.latestProjectionMu.Unlock()
				if n == waiters {
					break
				}
				runtime.Gosched()
			}
			close(release)
			wg.Wait()

			for i, err := range errs {
				if err == nil || !strings.Contains(err.Error(), "panic") || !strings.Contains(err.Error(), panicPayload) {
					t.Fatalf("waiter %d got err=%v, want recovered panic containing %q", i, err, panicPayload)
				}
			}
			// Stale flight entry must be gone so retry succeeds cleanly.
			svc.latestProjectionMu.Lock()
			_, leaked := svc.latestProjectionFlights[key]
			svc.latestProjectionMu.Unlock()
			if leaked {
				t.Fatal("panicking flight leaked map entry")
			}
			settled, retryErr := svc.ensureLatestProjection(context.Background(), "tenant_1", candidate)
			if !settled || retryErr != nil {
				t.Fatalf("post-panic retry = (%v, %v), want (true, nil)", settled, retryErr)
			}

		case 2:
			// Concurrent Close calls cancel and await all in-flight materializers; post-Close fails immediately.
			var active atomic.Int32
			var postCloseRuns atomic.Int32
			var closedFlag atomic.Bool
			started := make(chan struct{}, waiters)
			svc.materializeProjection = func(ctx context.Context, _ string, _ latestProjectionCandidate) (bool, error) {
				active.Add(1)
				defer active.Add(-1)
				if closedFlag.Load() {
					postCloseRuns.Add(1)
				}
				select {
				case started <- struct{}{}:
				default:
				}
				<-ctx.Done()
				return false, ctx.Err()
			}

			distinctKeys := rapid.IntRange(1, 3).Draw(t, "distinctKeys")
			var wg sync.WaitGroup
			for i := range waiters {
				wg.Add(1)
				go func(idx int) {
					defer wg.Done()
					_, _ = svc.ensureLatestProjection(context.Background(), "tenant_1", latestProjectionCandidate{
						documentID:           fmt.Sprintf("doc_%d", idx%distinctKeys),
						revisionID:           revID,
						representationFormat: format,
					})
				}(i)
			}
			<-started

			// Invoke Close concurrently from multiple goroutines to prove idempotency and waiting.
			closeCalls := rapid.IntRange(2, 4).Draw(t, "closeCalls")
			var closeWG sync.WaitGroup
			closeWG.Add(closeCalls)
			for range closeCalls {
				go func() {
					defer closeWG.Done()
					svc.Close()
				}()
			}
			closeWG.Wait()
			closedFlag.Store(true)
			if got := active.Load(); got != 0 {
				t.Fatalf("Close returned with %d active materializers still running", got)
			}
			wg.Wait()

			// Post-Close call must immediately fail with context.Canceled without running materializeProjection.
			settled, err := svc.ensureLatestProjection(context.Background(), "tenant_1", candidate)
			if settled || !errors.Is(err, context.Canceled) {
				t.Fatalf("post-Close ensureLatestProjection = (%v, %v), want (false, context.Canceled)", settled, err)
			}
			if got := postCloseRuns.Load(); got != 0 {
				t.Fatalf("post-Close materializer ran %d times", got)
			}
		}
	})
}

// Regression commits: 6d1d00e96
func TestPropertyNativeImportClaimExclusivity(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		docCount := rapid.IntRange(1, 5).Draw(t, "docCount")
		docIDs := make([]string, docCount)
		for i := range docCount {
			docIDs[i] = fmt.Sprintf("doc_%d", i)
		}
		svc := &Service{}

		// 1. Sequential model check: repeated releases are idempotent and never revoke a new holder's claim.
		steps := rapid.IntRange(10, 40).Draw(t, "steps")
		type holder struct {
			release func()
			active  bool
		}
		current := make(map[string]*holder, docCount)
		staleReleases := make([]func(), 0, steps)

		for step := range steps {
			docID := docIDs[rapid.IntRange(0, docCount-1).Draw(t, fmt.Sprintf("doc_%d", step))]
			op := rapid.IntRange(0, 2).Draw(t, fmt.Sprintf("op_%d", step))
			switch op {
			case 0:
				// Attempt claim.
				rel, ok := svc.tryClaimNativeImport(docID)
				if current[docID] != nil {
					if ok || rel != nil {
						t.Fatalf("step %d: duplicate claim on held %q succeeded", step, docID)
					}
				} else {
					if !ok || rel == nil {
						t.Fatalf("step %d: claim on free %q failed", step, docID)
					}
					current[docID] = &holder{release: rel, active: true}
				}
			case 1:
				// Release current holder if any, and save its release func to re-invoke later.
				if h := current[docID]; h != nil {
					h.release()
					h.release() // Immediate double release must be safe.
					staleReleases = append(staleReleases, h.release)
					delete(current, docID)
				}
			case 2:
				// Re-invoke an arbitrary stale release func; must NEVER revoke any active holder's claim.
				if len(staleReleases) > 0 {
					idx := rapid.IntRange(0, len(staleReleases)-1).Draw(t, fmt.Sprintf("stale_%d", step))
					staleReleases[idx]()
					for heldID := range current {
						if _, ok := svc.tryClaimNativeImport(heldID); ok {
							t.Fatalf("step %d: stale release revoked active claim on %q", step, heldID)
						}
					}
				}
			}
		}
		for id, h := range current {
			h.release()
			delete(current, id)
		}
		// All keys must be claimable again and map must be empty.
		svc.nativeImportMu.Lock()
		leaked := len(svc.nativeImportInFlight)
		svc.nativeImportMu.Unlock()
		if leaked != 0 {
			t.Fatalf("nativeImportInFlight leaked %d entries after full release", leaked)
		}

		// 2. Concurrent exclusivity: at most one goroutine holds a claim per documentID at any instant.
		workers := rapid.IntRange(4, 10).Draw(t, "workers")
		rounds := rapid.IntRange(5, 15).Draw(t, "rounds")
		activeCount := make([]atomic.Int32, docCount)
		var violated atomic.Bool
		var wg sync.WaitGroup
		wg.Add(workers)
		for w := range workers {
			go func(workerID int) {
				defer wg.Done()
				for r := range rounds {
					idx := (workerID + r) % docCount
					rel, ok := svc.tryClaimNativeImport(docIDs[idx])
					if !ok {
						continue
					}
					if activeCount[idx].Add(1) != 1 {
						violated.Store(true)
					}
					runtime.Gosched()
					activeCount[idx].Add(-1)
					rel()
					rel() // Repeated release under contention must never drop the next owner's claim.
				}
			}(w)
		}
		wg.Wait()
		if violated.Load() {
			t.Fatal("concurrent mutual exclusion violated on tryClaimNativeImport")
		}
		svc.nativeImportMu.Lock()
		leaked = len(svc.nativeImportInFlight)
		svc.nativeImportMu.Unlock()
		if leaked != 0 {
			t.Fatalf("concurrent nativeImportInFlight leaked %d entries", leaked)
		}
	})
}

// Regression commits: c8e24d1a9
func TestPropertyMarkdownImportDangerousSchemeSanitization(t *testing.T) {
	t.Parallel()

	// Verify MaxImportBytes cap once (avoids allocating 50 MiB per rapid iteration).
	oversized := bytes.Repeat([]byte("a"), MaxImportBytes+1)
	if _, err := PrepareImport(oversized); !errors.Is(err, ErrInvalidMarkdown) {
		t.Fatalf("PrepareImport(> MaxImportBytes) err = %v, want ErrInvalidMarkdown", err)
	}

	// Verify 4096 distinct embedded asset cap once.
	pngBase, err := base64.StdEncoding.DecodeString(embeddedPNG)
	if err != nil {
		t.Fatal(err)
	}
	var manyAssets bytes.Buffer
	for i := range 4097 {
		variant := append(append([]byte(nil), pngBase...), byte(i>>8), byte(i))
		manyAssets.WriteString("![a](data:image/png;base64,")
		manyAssets.WriteString(base64.StdEncoding.EncodeToString(variant))
		manyAssets.WriteString(")\n")
	}
	if _, err := PrepareImport(manyAssets.Bytes()); !errors.Is(err, ErrInvalidMarkdown) {
		t.Fatalf("PrepareImport(4097 distinct assets) err = %v, want ErrInvalidMarkdown", err)
	}

	validPNGURI := "data:image/png;base64," + embeddedPNG

	rapid.Check(t, func(t *rapid.T) {
		// 1. Invalid UTF-8 or NUL bytes are always rejected.
		badRaw := genPropInvalidUTF8OrNUL(t, "mdBad")
		if _, err := PrepareImport([]byte(badRaw)); !errors.Is(err, ErrInvalidMarkdown) {
			t.Fatalf("PrepareImport(%q) err = %v, want ErrInvalidMarkdown", badRaw, err)
		}

		// 2. Obfuscated javascript:, vbscript:, and data: schemes are rejected in links, images, and raw HTML.
		scheme := rapid.SampledFrom([]string{"javascript", "vbscript", "data"}).Draw(t, "scheme")
		obfMode := rapid.IntRange(0, 4).Draw(t, "obfMode")
		var obfScheme string
		switch obfMode {
		case 0:
			obfScheme = genPropMixedCase(t, "mix", scheme) + ":"
		case 1:
			// HTML decimal entity on first letter.
			obfScheme = fmt.Sprintf("&#%d;%s:", scheme[0], scheme[1:])
		case 2:
			// HTML hex entity + embedded tab entity.
			obfScheme = fmt.Sprintf("&#x%x;%s&#x09;%s:", scheme[0], scheme[1:2], scheme[2:])
		case 3:
			// CommonMark backslash-escaped colon.
			obfScheme = genPropMixedCase(t, "bs", scheme) + `\:`
		case 4:
			// Leading ASCII control character before scheme.
			ctrl := byte(rapid.IntRange(1, 0x1f).Draw(t, "leadCtrl"))
			if ctrl == '\n' || ctrl == '\r' {
				ctrl = '\x01'
			}
			obfScheme = string([]byte{ctrl}) + scheme + ":"
		}

		payload := "alert(1)"
		if scheme == "data" {
			payload = "text/html;base64,PGgxPg=="
		}
		uri := obfScheme + payload

		// Direct helper invariant.
		if !hasDangerousMarkdownScheme(uri, true) {
			t.Fatalf("hasDangerousMarkdownScheme(%q, true) = false, want true", uri)
		}
		if scheme != "data" && !hasDangerousMarkdownScheme(uri, false) {
			t.Fatalf("hasDangerousMarkdownScheme(%q, false) = false, want true", uri)
		}

		// Markdown link with angle brackets (ensures goldmark parses even with control chars).
		mdLink := "[click](<" + uri + ">)\n"
		if _, err := PrepareImport([]byte(mdLink)); !errors.Is(err, ErrInvalidMarkdown) {
			t.Fatalf("PrepareImport(md link %q) err = %v, want ErrInvalidMarkdown", mdLink, err)
		}

		// Raw HTML attribute (href, src, data, action, formaction, xlink:href, srcset).
		attr := rapid.SampledFrom([]string{"href", "src", "data", "action", "formaction", "xlink:href", "srcset"}).Draw(t, "attr")
		attrVal := uri
		if attr == "srcset" {
			attrVal = "https://example.com/a.png 1x, " + uri + " 2x"
		}
		quote := rapid.SampledFrom([]string{`"`, `'`}).Draw(t, "quote")
		leadingSpaces := strings.Repeat(" ", rapid.IntRange(0, 3).Draw(t, "leadSp"))
		rawHTML := fmt.Sprintf("<a %s=%s%s%s%s>x</a>\n", attr, quote, leadingSpaces, attrVal, quote)
		if _, err := PrepareImport([]byte(rawHTML)); !errors.Is(err, ErrInvalidMarkdown) {
			t.Fatalf("PrepareImport(raw HTML %q) err = %v, want ErrInvalidMarkdown", rawHTML, err)
		}

		// Raw HTML iframe srcdoc (any case) is always rejected.
		srcdocAttr := genPropMixedCase(t, "srcdoc", "srcdoc")
		srcdocHTML := fmt.Sprintf(`<iframe %s="<p>hi</p>"></iframe>`+"\n", srcdocAttr)
		if _, err := PrepareImport([]byte(srcdocHTML)); !errors.Is(err, ErrInvalidMarkdown) {
			t.Fatalf("PrepareImport(srcdoc %q) err = %v, want ErrInvalidMarkdown", srcdocHTML, err)
		}

		// 3. Valid embedded PNG data URI is extracted and cleanly rewritten without leftover data: URI.
		alt := rapid.StringMatching(`[a-zA-Z0-9 _-]{1,16}`).Draw(t, "alt")
		validMD := fmt.Sprintf("# Title\n\n![%s](%s)\n\n[safe](https://example.com/ok)\n", alt, validPNGURI)
		prepared, err := PrepareImport([]byte(validMD))
		if err != nil {
			t.Fatalf("PrepareImport(valid MD) failed: %v", err)
		}
		if len(prepared.Assets) != 1 || prepared.Assets[0].MediaType != "image/png" {
			t.Fatalf("unexpected extracted assets: %+v", prepared.Assets)
		}
		rewritten, err := prepared.Rewrite(map[string]string{prepared.Assets[0].Key: "asset_1"})
		if err != nil {
			t.Fatalf("Rewrite(valid MD) failed: %v", err)
		}
		if strings.Contains(string(rewritten), "data:image/png") || !strings.Contains(string(rewritten), "document-asset:asset_1") {
			t.Fatalf("Rewrite did not replace data URI cleanly: %q", string(rewritten))
		}
	})
}

// Regression commits: c8e24d1a9
func TestPropertyAssetMediaTypeBlockMagicSniffAndConfigConcurrency(t *testing.T) {
	t.Parallel()

	store, err := artifactstore.NewLocalStore(t.TempDir(), 4<<20)
	if err != nil {
		t.Fatal(err)
	}
	pngBytes, err := base64.StdEncoding.DecodeString(embeddedPNG)
	if err != nil {
		t.Fatal(err)
	}
	jpegBytes := []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00, 0x01}
	gifBytes := []byte("GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;")
	webpBytes := []byte{'R', 'I', 'F', 'F', 0x10, 0x00, 0x00, 0x00, 'W', 'E', 'B', 'P', 'V', 'P', '8', ' ', 0, 0, 0, 0}

	rasterPayloads := map[string][]byte{
		"image/png":  pngBytes,
		"image/jpeg": jpegBytes,
		"image/gif":  gifBytes,
		"image/webp": webpBytes,
	}
	blockedList := []string{
		"text/html", "application/xhtml+xml", "image/svg+xml",
		"text/javascript", "application/javascript", "application/x-javascript",
		"text/ecmascript", "application/ecmascript",
	}
	digest := sha256.Sum256([]byte("payload"))
	hexDigest := hex.EncodeToString(digest[:])

	rapid.Check(t, func(t *rapid.T) {
		svc := NewWithObjectStore(nil, store)

		// 1. Every blocked active web media type is rejected regardless of casing, whitespace, or MIME parameters.
		blocked := rapid.SampledFrom(blockedList).Draw(t, "blocked")
		mixedBlocked := genPropMixedCase(t, "blk", blocked)
		param := rapid.SampledFrom([]string{"", "; charset=utf-8", "; foo=bar"}).Draw(t, "param")
		pad := rapid.SampledFrom([]string{"", " ", "\t"}).Draw(t, "pad")
		adversarialMediaType := pad + mixedBlocked + param + pad

		plan := PlanAssetInput{
			AccountID:      "acc_1",
			DocumentID:     "doc_1",
			Filename:       "asset.dat",
			MediaType:      adversarialMediaType,
			SizeBytes:      16,
			SHA256:         hexDigest,
			IdempotencyKey: "asset-key-12345678",
		}
		if svc.validAssetPlan(plan) {
			t.Fatalf("validAssetPlan accepted blocked media type %q", adversarialMediaType)
		}
		// PlanAsset normalizes casing/whitespace before validAssetPlan and must still return ErrInvalidInput without hitting pool.
		if _, err := svc.PlanAsset(context.Background(), plan); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("PlanAsset(%q) err = %v, want ErrInvalidInput", adversarialMediaType, err)
		}

		// 2. Raster magic-byte verification: matching magic passes & preserves exact bytes; mismatching fails.
		declared := rapid.SampledFrom([]string{"image/png", "image/jpeg", "image/gif", "image/webp"}).Draw(t, "declared")
		goodBytes := rasterPayloads[declared]
		extraTail := rapid.SliceOfN(rapid.Byte(), 0, 600).Draw(t, "tail")
		fullGood := append(append([]byte(nil), goodBytes...), extraTail...)
		if http.DetectContentType(fullGood) == declared {
			verified, err := verifyAssetUploadStream(declared, bytes.NewReader(fullGood))
			if err != nil {
				t.Fatalf("verifyAssetUploadStream(%q, valid bytes) failed: %v", declared, err)
			}
			roundTrip, readErr := io.ReadAll(verified)
			if readErr != nil || !bytes.Equal(roundTrip, fullGood) {
				t.Fatalf("verifyAssetUploadStream(%q) corrupted stream bytes: readErr=%v len=%d want=%d",
					declared, readErr, len(roundTrip), len(fullGood))
			}
		}

		badPayload := rapid.OneOf(
			rapid.SampledFrom([][]byte{
				nil,
				[]byte("<html><body><script>alert(1)</script></body></html>"),
				[]byte(`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>`),
				[]byte("plain text masquerading as raster image"),
			}),
			rapid.SliceOfN(rapid.Byte(), 1, 64),
		).Draw(t, "badPayload")
		if len(badPayload) == 0 || http.DetectContentType(badPayload) != declared {
			if _, err := verifyAssetUploadStream(declared, bytes.NewReader(badPayload)); !errors.Is(err, ErrAssetContentMismatch) {
				t.Fatalf("verifyAssetUploadStream(%q, mismatch detected=%q) err = %v, want ErrAssetContentMismatch",
					declared, http.DetectContentType(badPayload), err)
			}
		}

		// 3. Concurrent ConfigureAssets and resolvedAssetOptions are race-free and always yield positive limits.
		var wg sync.WaitGroup
		wg.Add(4)
		for g := range 4 {
			limit := int64(rapid.IntRange(-10, 10000).Draw(t, fmt.Sprintf("lim_%d", g)))
			go func(id int, lim int64) {
				defer wg.Done()
				for range 8 {
					if id%2 == 0 {
						svc.ConfigureAssets(AssetOptions{MaxAssetBytes: lim})
					} else {
						opts := svc.resolvedAssetOptions()
						if opts.MaxAssetBytes <= 0 || opts.MaxDocumentBytes <= 0 || opts.MaxTenantBytes <= 0 ||
							opts.MaxDocumentObjects <= 0 || opts.MaxTenantObjects <= 0 {
							t.Errorf("resolvedAssetOptions returned non-positive quota: %+v", opts)
						}
					}
				}
			}(g, limit)
		}
		wg.Wait()
	})
}

// Regression commits: c8e24d1a9
func TestPropertyConnectionTokenSigningValidation(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		key := rapid.SliceOfN(rapid.Byte(), 0, 64).Draw(t, "key")
		claims := ConnectionTokenClaims{
			SessionID:       rapid.SampledFrom([]string{"", "sess_1", rapid.StringMatching(`[a-z0-9_-]{1,16}`).Draw(t, "sid")}).Draw(t, "session"),
			DocumentID:      rapid.SampledFrom([]string{"", "doc_1", rapid.StringMatching(`[a-z0-9_-]{1,16}`).Draw(t, "did")}).Draw(t, "doc"),
			ActorID:         rapid.SampledFrom([]string{"", "actor_1", rapid.StringMatching(`[a-z0-9_-]{1,16}`).Draw(t, "aid")}).Draw(t, "actor"),
			Mode:            rapid.SampledFrom([]string{"", "read", "write", "admin", "READ", "WRITE", "owner"}).Draw(t, "mode"),
			ExpiresAtMillis: rapid.OneOf(rapid.Int64Range(-100, 0), rapid.Int64Range(1, 1<<50)).Draw(t, "exp"),
			PermissionCount: rapid.Int64Range(-5, 100).Draw(t, "perm"),
		}

		token, err := signConnectionToken(key, claims)
		if len(key) == 0 {
			if err == nil || token != "" {
				t.Fatalf("signConnectionToken accepted empty key: token=%q err=%v", token, err)
			}
			return
		}
		validClaims := claims.SessionID != "" && claims.DocumentID != "" && claims.ActorID != "" &&
			(claims.Mode == "read" || claims.Mode == "write") &&
			claims.ExpiresAtMillis > 0 && claims.PermissionCount >= 0
		if !validClaims {
			if !errors.Is(err, ErrInvalidInput) || token != "" {
				t.Fatalf("signConnectionToken(invalid %+v) = (%q, %v), want ErrInvalidInput", claims, token, err)
			}
			return
		}
		if err != nil {
			t.Fatalf("signConnectionToken(valid %+v) failed: %v", claims, err)
		}

		// Verify token format, HMAC integrity, and exact claims round-trip.
		encoded, sig, ok := strings.Cut(token, ".")
		if !ok || encoded == "" || sig == "" {
			t.Fatalf("malformed signed token: %q", token)
		}
		sigBytes, decErr := base64.RawURLEncoding.DecodeString(sig)
		if decErr != nil {
			t.Fatalf("decode signature failed: %v", decErr)
		}
		if !hmac.Equal(sigBytes, connectionTokenMAC(key, encoded)) {
			t.Fatal("HMAC verification failed for signed token")
		}
		payloadBytes, decErr := base64.RawURLEncoding.DecodeString(encoded)
		if decErr != nil || !utf8.Valid(payloadBytes) {
			t.Fatalf("decode payload failed: %v", decErr)
		}
		var roundTrip ConnectionTokenClaims
		if err := json.Unmarshal(payloadBytes, &roundTrip); err != nil {
			t.Fatalf("unmarshal claims failed: %v", err)
		}
		if roundTrip != claims {
			t.Fatalf("claims round-trip mismatch: got %+v want %+v", roundTrip, claims)
		}
	})
}
