// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package document

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	stdimage "image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"strings"
	"testing"
	"time"

	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
)

func encodeTestPNG(t *testing.T, width, height int) []byte {
	t.Helper()
	img := stdimage.NewRGBA(stdimage.Rect(0, 0, width, height))
	img.Set(0, 0, color.RGBA{R: 120, G: 180, B: 220, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return buf.Bytes()
}

func encodeTestJPEG(t *testing.T, width, height int) []byte {
	t.Helper()
	img := stdimage.NewRGBA(stdimage.Rect(0, 0, width, height))
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 80}); err != nil {
		t.Fatalf("encode jpeg: %v", err)
	}
	return buf.Bytes()
}

func encodeTestGIF(t *testing.T, width, height int) []byte {
	t.Helper()
	img := stdimage.NewPaletted(stdimage.Rect(0, 0, width, height), color.Palette{color.Black, color.White})
	var buf bytes.Buffer
	if err := gif.Encode(&buf, img, nil); err != nil {
		t.Fatalf("encode gif: %v", err)
	}
	return buf.Bytes()
}

func buildTestWebPVP8X(width, height int) []byte {
	buf := make([]byte, 30)
	copy(buf[0:4], "RIFF")
	binary.LittleEndian.PutUint32(buf[4:8], 22)
	copy(buf[8:12], "WEBP")
	copy(buf[12:16], "VP8X")
	binary.LittleEndian.PutUint32(buf[16:20], 10)
	wMinus1 := width - 1
	hMinus1 := height - 1
	buf[24] = byte(wMinus1)
	buf[25] = byte(wMinus1 >> 8)
	buf[26] = byte(wMinus1 >> 16)
	buf[27] = byte(hMinus1)
	buf[28] = byte(hMinus1 >> 8)
	buf[29] = byte(hMinus1 >> 16)
	return buf
}

func buildTestWebPVP8L(width, height int) []byte {
	buf := make([]byte, 30)
	copy(buf[0:4], "RIFF")
	binary.LittleEndian.PutUint32(buf[4:8], 22)
	copy(buf[8:12], "WEBP")
	copy(buf[12:16], "VP8L")
	buf[20] = 0x2f
	bits := uint32(width-1) | (uint32(height-1) << 14)
	binary.LittleEndian.PutUint32(buf[21:25], bits)
	return buf
}

func buildTestWebPVP8(width, height int) []byte {
	buf := make([]byte, 30)
	copy(buf[0:4], "RIFF")
	binary.LittleEndian.PutUint32(buf[4:8], 22)
	copy(buf[8:12], "WEBP")
	copy(buf[12:16], "VP8 ")
	buf[23] = 0x9d
	buf[24] = 0x01
	buf[25] = 0x2a
	binary.LittleEndian.PutUint16(buf[26:28], uint16(width))
	binary.LittleEndian.PutUint16(buf[28:30], uint16(height))
	return buf
}

func TestProbeImageDimensionsFormats(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name      string
		data      []byte
		wantW     int
		wantH     int
		expectNil bool
	}{
		{name: "png", data: encodeTestPNG(t, 320, 240), wantW: 320, wantH: 240},
		{name: "jpeg", data: encodeTestJPEG(t, 640, 480), wantW: 640, wantH: 480},
		{name: "gif", data: encodeTestGIF(t, 128, 96), wantW: 128, wantH: 96},
		{name: "webp vp8x carry boundary 256x512", data: buildTestWebPVP8X(256, 512), wantW: 256, wantH: 512},
		{name: "webp vp8l", data: buildTestWebPVP8L(800, 600), wantW: 800, wantH: 600},
		{name: "webp vp8", data: buildTestWebPVP8(1024, 768), wantW: 1024, wantH: 768},
		{name: "svg rejected", data: []byte(`<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"></svg>`), expectNil: true},
		{name: "corrupt bytes", data: []byte("not-an-image-payload"), expectNil: true},
		{name: "empty", data: nil, expectNil: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			w, h := probeImageDimensionsFromReader(bytes.NewReader(tc.data))
			if tc.expectNil {
				if w != nil || h != nil {
					t.Fatalf("got (%v, %v), want (nil, nil)", w, h)
				}
				return
			}
			if w == nil || h == nil || *w != tc.wantW || *h != tc.wantH {
				t.Fatalf("got (%v, %v), want (%d, %d)", w, h, tc.wantW, tc.wantH)
			}
		})
	}
}

func TestProbeStoredImageDimensionsSkipsNonRaster(t *testing.T) {
	t.Parallel()
	store, err := artifactstore.NewLocalStore(t.TempDir(), 4<<20)
	if err != nil {
		t.Fatalf("new local store: %v", err)
	}
	pngBytes := encodeTestPNG(t, 512, 384)
	obj, err := store.Put(context.Background(), bytes.NewReader(pngBytes))
	if err != nil {
		t.Fatalf("put png: %v", err)
	}
	svc := NewWithObjectStore(nil, store)

	w, h := svc.probeStoredImageDimensions(context.Background(), "image/png; charset=binary", obj.Key)
	if w == nil || h == nil || *w != 512 || *h != 384 {
		t.Fatalf("got (%v, %v), want (512, 384)", w, h)
	}

	// SVG MIME type is never probed even if bytes happen to be PNG.
	wSVG, hSVG := svc.probeStoredImageDimensions(context.Background(), "image/svg+xml", obj.Key)
	if wSVG != nil || hSVG != nil {
		t.Fatalf("svg got (%v, %v), want (nil, nil)", wSVG, hSVG)
	}
}

func TestNormalizeGallerySearchPattern(t *testing.T) {
	t.Parallel()

	trimmed, pattern, ok := normalizeGallerySearchPattern("  100%_final\\v2.png  ")
	if !ok || trimmed != `100%_final\v2.png` || pattern != `%100\%\_final\\v2.png%` {
		t.Fatalf("got (%q, %q, %v)", trimmed, pattern, ok)
	}
	if _, _, ok := normalizeGallerySearchPattern("bad\x00query"); ok {
		t.Fatal("expected NUL query rejection")
	}
	if _, _, ok := normalizeGallerySearchPattern(strings.Repeat("a", MaxGalleryQueryRunes+1)); ok {
		t.Fatal("expected overly long query rejection")
	}
}

func TestGalleryInputAndCursorValidation(t *testing.T) {
	t.Parallel()
	svc := &Service{}

	if _, err := svc.ListGallery(context.Background(), ListGalleryInput{
		AccountID: "acc_1", TenantID: "ten_1", Origin: "invalid", Limit: 30,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid origin err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.ListGallery(context.Background(), ListGalleryInput{
		AccountID: "acc_1", TenantID: "ten_1", Origin: GalleryOriginAll, RoomID: "../bad", Limit: 30,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid room_id err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.ListGallery(context.Background(), ListGalleryInput{
		AccountID: "acc_1", TenantID: "ten_1", Origin: GalleryOriginAll, Limit: 0,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("zero limit err=%v want ErrInvalidInput", err)
	}
	if err := svc.HideGalleryItem(context.Background(), HideGalleryItemInput{
		AccountID: "acc_1", TenantID: "ten_1", DocumentVersionID: "bad id",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid version id err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.RestoreGalleryItem(context.Background(), RestoreGalleryItemInput{
		AccountID: "acc_1", TenantID: "ten_1", DocumentVersionID: "bad id",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("restore invalid version id err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.RestoreGalleryItem(context.Background(), RestoreGalleryItemInput{
		AccountID: "acc_1", TenantID: "../bad", DocumentVersionID: "doc_ver_1",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("restore invalid tenant id err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.RestoreAllGallery(context.Background(), RestoreAllGalleryInput{
		AccountID: "acc_1", TenantID: "../bad",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("restore-all invalid tenant id err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.RestoreAllGallery(context.Background(), RestoreAllGalleryInput{
		AccountID: "", TenantID: "ten_1",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("restore-all empty account id err=%v want ErrInvalidInput", err)
	}
	if _, err := svc.ClearGallery(context.Background(), ClearGalleryInput{
		AccountID: "acc_1", TenantID: "ten_1", Origin: "bogus",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("clear invalid origin err=%v want ErrInvalidInput", err)
	}

	// Cursor generated for one filter/hidden_only mode/account must fail decode under another.
	filterA, err := galleryFilterKey("ten_1", GalleryOriginGenerated, "", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	filterB, err := galleryFilterKey("ten_1", GalleryOriginAll, "", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	filterHidden, err := galleryFilterKey("ten_1", GalleryOriginGenerated, "", "", new(true))
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := encodeCursor(cursorState{
		Kind:          "gallery",
		PrincipalHash: principalHash("acc_1"),
		Filter:        filterA,
		Updated:       time.Now().UTC(),
		ID:            "document_version_1",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := decodeCursor(encoded, "gallery", "acc_1", filterA); err != nil {
		t.Fatalf("valid gallery cursor rejected: %v", err)
	}
	if _, err := decodeCursor(encoded, "gallery", "acc_1", filterB); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("cross-filter cursor err=%v want ErrInvalidInput", err)
	}
	if _, err := decodeCursor(encoded, "gallery", "acc_1", filterHidden); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("cross-hidden-mode cursor err=%v want ErrInvalidInput", err)
	}
	if _, err := decodeCursor(encoded, "gallery", "acc_2", filterA); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("cross-account cursor err=%v want ErrInvalidInput", err)
	}
}

func TestGalleryCursorAcrossRestoreUpgrade(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name             string
		origin           GalleryOriginFilter
		room, query      string
		legacy, explicit string
	}{
		{
			name: "default", origin: GalleryOriginAll,
			legacy:   `{"tenant_id":"ten_1","origin":"all","room_id":"","query":""}`,
			explicit: `{"tenant_id":"ten_1","origin":"all","room_id":"","query":"","hidden_only":false}`,
		},
		{
			name: "filtered", origin: GalleryOriginGenerated, room: "r1", query: "sample",
			legacy:   `{"tenant_id":"ten_1","origin":"generated","room_id":"r1","query":"sample"}`,
			explicit: `{"tenant_id":"ten_1","origin":"generated","room_id":"r1","query":"sample","hidden_only":false}`,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			input := ListGalleryInput{AccountID: "acc_1", TenantID: "ten_1", RoomID: tc.room}
			key, first, err := galleryPageCursor(input, tc.origin, tc.query)
			if err != nil || first != nil || key != tc.legacy {
				t.Fatalf("first visible page: key=%q cursor=%+v err=%v", key, first, err)
			}

			stamp := time.Unix(100, 0).UTC()
			encode := func(filter string) string {
				t.Helper()
				token, err := encodeCursor(cursorState{
					Kind: "gallery", PrincipalHash: principalHash(input.AccountID),
					Filter: filter, Updated: stamp, ID: "v1",
				})
				if err != nil {
					t.Fatal(err)
				}
				return token
			}
			// Old servers compare the entire serialized filter byte for byte.
			if _, err := decodeCursor(encode(key), "gallery", input.AccountID, tc.legacy); err != nil {
				t.Fatalf("legacy server rejected the new visible cursor: %v", err)
			}
			for _, filter := range []string{tc.legacy, tc.explicit} {
				input.Cursor = encode(filter)
				next, cursor, err := galleryPageCursor(input, tc.origin, tc.query)
				if err != nil || next != tc.legacy || cursor == nil || cursor.ID != "v1" || !cursor.Updated.Equal(stamp) {
					t.Fatalf("resume %q: key=%q cursor=%+v err=%v", filter, next, cursor, err)
				}
				for _, bad := range []struct {
					field  string
					change func(*ListGalleryInput)
				}{
					{"account", func(in *ListGalleryInput) { in.AccountID = "acc_2" }},
					{"tenant", func(in *ListGalleryInput) { in.TenantID = "ten_2" }},
					{"room", func(in *ListGalleryInput) { in.RoomID = "r2" }},
					{"hidden mode", func(in *ListGalleryInput) { in.HiddenOnly = true }},
				} {
					other := input
					bad.change(&other)
					if _, _, err := galleryPageCursor(other, tc.origin, tc.query); !errors.Is(err, ErrInvalidInput) {
						t.Fatalf("changed %s with %q: %v", bad.field, filter, err)
					}
				}
				if _, _, err := galleryPageCursor(input, GalleryOriginUploaded, tc.query); !errors.Is(err, ErrInvalidInput) {
					t.Fatalf("changed origin with %q: %v", filter, err)
				}
				if _, _, err := galleryPageCursor(input, tc.origin, "different"); !errors.Is(err, ErrInvalidInput) {
					t.Fatalf("changed query with %q: %v", filter, err)
				}
			}
			input.HiddenOnly = true
			input.Cursor = ""
			hidden, _, err := galleryPageCursor(input, tc.origin, tc.query)
			if err != nil {
				t.Fatal(err)
			}
			input.Cursor = encode(hidden)
			if _, cursor, err := galleryPageCursor(input, tc.origin, tc.query); err != nil || cursor == nil {
				t.Fatalf("hidden cursor rejected in hidden mode: %v", err)
			}
			input.HiddenOnly = false
			if _, _, err := galleryPageCursor(input, tc.origin, tc.query); !errors.Is(err, ErrInvalidInput) {
				t.Fatalf("hidden cursor accepted on visible page: %v", err)
			}
		})
	}
}

func TestGalleryCursorBoundedFor200CharCJKQuery(t *testing.T) {
	t.Parallel()

	cjkQuery := strings.Repeat("\u56fe", MaxGalleryQueryRunes)
	input := ListGalleryInput{
		AccountID: "acc_1",
		TenantID:  "ten_1",
		Origin:    GalleryOriginAll,
		RoomID:    "room_design_1",
		Query:     cjkQuery,
	}
	key, first, err := galleryPageCursor(input, GalleryOriginAll, cjkQuery)
	if err != nil || first != nil {
		t.Fatalf("first page cursor err=%v cursor=%+v", err, first)
	}
	if !strings.HasPrefix(key, "gf2:") {
		t.Fatalf("expected hashed gf2 filter key for 200-char CJK query, got %q", key)
	}

	stamp := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	token, err := encodeCursor(cursorState{
		Kind:          "gallery",
		PrincipalHash: principalHash(input.AccountID),
		Filter:        key,
		Updated:       stamp,
		ID:            "doc_ver_cjk_page_1",
	})
	if err != nil {
		t.Fatalf("encodeCursor: %v", err)
	}
	if len(token) > 1024 {
		t.Fatalf("200-char CJK cursor length=%d exceeds 1024-byte limit", len(token))
	}

	input.Cursor = token
	nextKey, decoded, err := galleryPageCursor(input, GalleryOriginAll, cjkQuery)
	if err != nil || nextKey != key || decoded == nil || decoded.ID != "doc_ver_cjk_page_1" || !decoded.Updated.Equal(stamp) {
		t.Fatalf("round-trip decode failed: key=%q decoded=%+v err=%v", nextKey, decoded, err)
	}

	// Changing a single rune in the 200-char CJK query must fail cursor verification.
	alteredQuery := "\u753b" + strings.Repeat("\u56fe", MaxGalleryQueryRunes-1)
	if _, _, err := galleryPageCursor(input, GalleryOriginAll, alteredQuery); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("altered 200-char CJK query err=%v want ErrInvalidInput", err)
	}
}

func TestGalleryStateVersionsCoverEntireTargetSet(t *testing.T) {
	t.Parallel()

	// Swapping an older visible image for another older image while keeping
	// count (3) and newest item ("ver_newest") identical MUST change the version.
	clearA := GalleryClearStateVersion("acc_1", "ten_1", GalleryOriginAll, "", []string{"ver_newest", "ver_mid", "ver_old_a"})
	clearB := GalleryClearStateVersion("acc_1", "ten_1", GalleryOriginAll, "", []string{"ver_newest", "ver_mid", "ver_old_b"})
	if clearA == clearB {
		t.Fatalf("clear state version failed to detect older-item swap: %s", clearA)
	}
	// Deterministic regardless of slice order.
	clearAReordered := GalleryClearStateVersion("acc_1", "ten_1", GalleryOriginAll, "", []string{"ver_old_a", "ver_newest", "ver_mid"})
	if clearA != clearAReordered {
		t.Fatalf("clear state version not order-independent: %s vs %s", clearA, clearAReordered)
	}

	raA := GalleryRestoreAllStateVersion("acc_1", "ten_1", []string{"ver_newest", "ver_old_a"})
	raB := GalleryRestoreAllStateVersion("acc_1", "ten_1", []string{"ver_newest", "ver_old_b"})
	if raA == raB {
		t.Fatalf("restore-all state version failed to detect older-item swap: %s", raA)
	}
	raAReordered := GalleryRestoreAllStateVersion("acc_1", "ten_1", []string{"ver_old_a", "ver_newest"})
	if raA != raAReordered {
		t.Fatalf("restore-all state version not order-independent: %s vs %s", raA, raAReordered)
	}
}
