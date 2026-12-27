package unifiedgateway

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"math"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func buildValid1x1PNG(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 1, 1))
	img.Set(0, 0, color.RGBA{R: 255, G: 255, B: 255, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode 1x1 png: %v", err)
	}
	return buf.Bytes()
}

func buildValid1x1JPEG(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 1, 1))
	img.Set(0, 0, color.RGBA{R: 128, G: 128, B: 128, A: 255})
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 90}); err != nil {
		t.Fatalf("encode 1x1 jpeg: %v", err)
	}
	return buf.Bytes()
}

func buildValidWebPVP8L1x1() []byte {
	// Minimal RIFF/WEBP VP8L lossless 1x1 header:
	// "RIFF" + uint32(fileSize-8) + "WEBP" + "VP8L" + uint32(5) + 0x2f + packed(w-1=0, h-1=0)
	var b bytes.Buffer
	b.WriteString("RIFF")
	_ = binary.Write(&b, binary.LittleEndian, uint32(4+8+5))
	b.WriteString("WEBP")
	b.WriteString("VP8L")
	_ = binary.Write(&b, binary.LittleEndian, uint32(5))
	b.WriteByte(0x2f)
	_ = binary.Write(&b, binary.LittleEndian, uint32(0)) // width=1, height=1
	return b.Bytes()
}

func buildValidWebPVP8Lossy1x1() []byte {
	// Minimal RIFF/WEBP VP8 lossy keyframe header:
	// 3-byte frame tag (bit 0 = 0 for keyframe) + 0x9d 0x01 0x2a + uint16(w) + uint16(h)
	var b bytes.Buffer
	b.WriteString("RIFF")
	_ = binary.Write(&b, binary.LittleEndian, uint32(4+8+10))
	b.WriteString("WEBP")
	b.WriteString("VP8 ")
	_ = binary.Write(&b, binary.LittleEndian, uint32(10))
	b.Write([]byte{0x00, 0x00, 0x00})                    // keyframe tag
	b.Write([]byte{0x9d, 0x01, 0x2a})                    // VP8 start code
	_ = binary.Write(&b, binary.LittleEndian, uint16(1)) // width
	_ = binary.Write(&b, binary.LittleEndian, uint16(1)) // height
	return b.Bytes()
}

func buildValidWebPVP8X1x1() []byte {
	// Minimal RIFF/WEBP VP8X extended header (10-byte payload: 4 flags/reserved + 3B w-1 + 3B h-1).
	var b bytes.Buffer
	b.WriteString("RIFF")
	_ = binary.Write(&b, binary.LittleEndian, uint32(4+8+10))
	b.WriteString("WEBP")
	b.WriteString("VP8X")
	_ = binary.Write(&b, binary.LittleEndian, uint32(10))
	b.Write([]byte{0x00, 0x00, 0x00, 0x00}) // flags + reserved
	b.Write([]byte{0x00, 0x00, 0x00})       // width - 1 = 0 => 1
	b.Write([]byte{0x00, 0x00, 0x00})       // height - 1 = 0 => 1
	return b.Bytes()
}

func buildValidBMP1x1() []byte {
	// 14-byte BITMAPFILEHEADER + 40-byte BITMAPINFOHEADER + 4-byte padded pixel row.
	buf := make([]byte, 58)
	buf[0], buf[1] = 'B', 'M'
	binary.LittleEndian.PutUint32(buf[2:6], uint32(len(buf)))
	binary.LittleEndian.PutUint32(buf[10:14], 54) // pixel data offset
	binary.LittleEndian.PutUint32(buf[14:18], 40) // BITMAPINFOHEADER size
	binary.LittleEndian.PutUint32(buf[18:22], 1)  // width = 1
	binary.LittleEndian.PutUint32(buf[22:26], 1)  // height = 1
	binary.LittleEndian.PutUint16(buf[26:28], 1)  // planes = 1
	binary.LittleEndian.PutUint16(buf[28:30], 24) // bpp = 24
	return buf
}

func buildValidTIFF1x1(bigEndian bool) []byte {
	// 8-byte header + 2-byte entry count (2) + 2*12-byte IFD entries (ImageWidth=1, ImageLength=1) + 4-byte next IFD (0).
	buf := make([]byte, 8+2+24+4)
	var bo binary.ByteOrder = binary.LittleEndian
	if bigEndian {
		bo = binary.BigEndian
		buf[0], buf[1] = 'M', 'M'
	} else {
		buf[0], buf[1] = 'I', 'I'
	}
	bo.PutUint16(buf[2:4], 42)
	bo.PutUint32(buf[4:8], 8) // IFD offset
	bo.PutUint16(buf[8:10], 2)
	// Entry 0: ImageWidth (tag 256, type LONG=4, count=1, value=1)
	bo.PutUint16(buf[10:12], 256)
	bo.PutUint16(buf[12:14], 4)
	bo.PutUint32(buf[14:18], 1)
	bo.PutUint32(buf[18:22], 1)
	// Entry 1: ImageLength (tag 257, type SHORT=3, count=1, value=1)
	bo.PutUint16(buf[22:24], 257)
	bo.PutUint16(buf[24:26], 3)
	bo.PutUint32(buf[26:30], 1)
	bo.PutUint16(buf[30:32], 1)
	return buf
}

func TestIssue2616ASRVerboseJSONRejectsNonFiniteAndInvalidTimestamps(t *testing.T) {
	nan := math.NaN()
	posInf := math.Inf(1)
	negInf := math.Inf(-1)
	negDur := -1.5
	zeroDur := 0.0
	validDur := 4.0

	cases := []struct {
		name       string
		output     SpeechTranscribeOutput
		wantStatus int
	}{
		{
			name: "duration_nan",
			output: SpeechTranscribeOutput{
				Text:     "hello",
				Language: "en",
				Duration: &nan,
			},
			wantStatus: http.StatusBadGateway,
		},
		{
			name: "duration_pos_inf",
			output: SpeechTranscribeOutput{
				Text:     "hello",
				Language: "en",
				Duration: &posInf,
			},
			wantStatus: http.StatusBadGateway,
		},
		{
			name: "duration_neg_inf",
			output: SpeechTranscribeOutput{
				Text:     "hello",
				Language: "en",
				Duration: &negInf,
			},
			wantStatus: http.StatusBadGateway,
		},
		{
			name: "duration_negative",
			output: SpeechTranscribeOutput{
				Text:     "hello",
				Language: "en",
				Duration: &negDur,
			},
			wantStatus: http.StatusBadGateway,
		},
		{
			name: "segment_start_nan",
			output: SpeechTranscribeOutput{
				Text:     "hello",
				Language: "en",
				Segments: []SpeechTranscribeSegment{{Start: nan, End: 1.0, Text: "hello"}},
			},
			wantStatus: http.StatusBadGateway,
		},
		{
			name: "segment_end_inf",
			output: SpeechTranscribeOutput{
				Text:     "hello",
				Language: "en",
				Segments: []SpeechTranscribeSegment{{Start: 0.0, End: posInf, Text: "hello"}},
			},
			wantStatus: http.StatusBadGateway,
		},
		{
			name: "segment_negative_and_inverted",
			output: SpeechTranscribeOutput{
				Text:     "hello",
				Language: "en",
				Segments: []SpeechTranscribeSegment{{Start: -5.0, End: -10.0, Text: "hello"}},
			},
			wantStatus: http.StatusBadGateway,
		},
		{
			name: "segment_negative_start",
			output: SpeechTranscribeOutput{
				Text:     "hello",
				Language: "en",
				Segments: []SpeechTranscribeSegment{{Start: -0.5, End: 1.0, Text: "hello"}},
			},
			wantStatus: http.StatusBadGateway,
		},
		{
			name: "segment_inverted_start_gt_end",
			output: SpeechTranscribeOutput{
				Text:     "hello",
				Language: "en",
				Segments: []SpeechTranscribeSegment{{Start: 3.0, End: 1.0, Text: "hello"}},
			},
			wantStatus: http.StatusBadGateway,
		},
		{
			name: "segments_non_monotonic_start",
			output: SpeechTranscribeOutput{
				Text:     "hello world",
				Language: "en",
				Segments: []SpeechTranscribeSegment{
					{Start: 3.0, End: 4.0, Text: "world"},
					{Start: 1.0, End: 2.0, Text: "hello"},
				},
			},
			wantStatus: http.StatusBadGateway,
		},
		{
			name: "segments_regressive_end",
			output: SpeechTranscribeOutput{
				Text:     "hello world",
				Language: "en",
				Segments: []SpeechTranscribeSegment{
					{Start: 0.0, End: 10.0, Text: "hello"},
					{Start: 1.0, End: 5.0, Text: "world"},
				},
			},
			wantStatus: http.StatusBadGateway,
		},
		{
			name: "valid_zero_duration_and_segment",
			output: SpeechTranscribeOutput{
				Text:     "",
				Language: "en",
				Duration: &zeroDur,
				Segments: []SpeechTranscribeSegment{{Start: 0.0, End: 0.0, Text: ""}},
			},
			wantStatus: http.StatusOK,
		},
		{
			name: "valid_slightly_overlapping_monotonic_segments",
			output: SpeechTranscribeOutput{
				Text:     "hello world",
				Language: "en",
				Duration: &validDur,
				Segments: []SpeechTranscribeSegment{
					{Start: 0.0, End: 2.5, Text: "hello"},
					{Start: 2.4, End: 4.0, Text: "world"},
				},
			},
			wantStatus: http.StatusOK,
		},
	}

	var curOut SpeechTranscribeOutput
	speech := &fakeSpeechProvider{
		models: []ModelInfo{{
			ID:           "funasr-nano",
			Name:         "FunASR Nano",
			Kind:         ModelKindAudioTranscription,
			Capabilities: []string{CapabilityAudioTranscription},
			State:        "loaded",
			Engine:       "funasr-onnx",
			Installed:    true,
		}},
		transcribeFn: func(_ context.Context, req SpeechTranscribeInput) (SpeechTranscribeOutput, error) {
			out := curOut
			out.Model = req.ModelID
			return out, nil
		},
	}
	_, baseURL, apiKey, _, _ := newMultimodalTestService(t, &fakeCatalog{}, speech, nil)

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			curOut = tc.output
			var body bytes.Buffer
			mw := multipart.NewWriter(&body)
			_ = mw.WriteField("model", "funasr-nano")
			_ = mw.WriteField("response_format", "verbose_json")
			fw, _ := mw.CreateFormFile("file", "sample.wav")
			_, _ = fw.Write([]byte("RIFFfakewav"))
			_ = mw.Close()

			req, _ := http.NewRequest(http.MethodPost, baseURL+"/audio/transcriptions", &body)
			req.Header.Set("Authorization", "Bearer "+apiKey)
			req.Header.Set("Content-Type", mw.FormDataContentType())
			res, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("POST /v1/audio/transcriptions: %v", err)
			}
			raw, _ := io.ReadAll(res.Body)
			_ = res.Body.Close()

			if res.StatusCode != tc.wantStatus {
				t.Fatalf("status=%d, want %d (body=%q)", res.StatusCode, tc.wantStatus, string(raw))
			}
			if len(bytes.TrimSpace(raw)) == 0 {
				t.Fatalf("expected non-empty JSON body, got empty response")
			}
			var decoded map[string]any
			if err := json.Unmarshal(raw, &decoded); err != nil {
				t.Fatalf("response is not valid JSON: %v (body=%q)", err, string(raw))
			}
			if tc.wantStatus != http.StatusOK {
				errObj, ok := decoded["error"].(map[string]any)
				if !ok {
					t.Fatalf("expected structured error object in JSON body=%s", raw)
				}
				if gotCode, _ := errObj["code"].(string); gotCode != "invalid_transcription_response" {
					t.Fatalf("error.code=%q, want %q (body=%s)", gotCode, "invalid_transcription_response", raw)
				}
			}
		})
	}
}

func TestIssue2616OCRRejectsNonFiniteAndOutOfRangeConfidence(t *testing.T) {
	cases := []struct {
		name       string
		confidence float64
		wantStatus int
	}{
		{name: "nan", confidence: math.NaN(), wantStatus: http.StatusBadGateway},
		{name: "pos_inf", confidence: math.Inf(1), wantStatus: http.StatusBadGateway},
		{name: "neg_inf", confidence: math.Inf(-1), wantStatus: http.StatusBadGateway},
		{name: "negative", confidence: -0.01, wantStatus: http.StatusBadGateway},
		{name: "above_one", confidence: 1.01, wantStatus: http.StatusBadGateway},
		{name: "zero_valid", confidence: 0.0, wantStatus: http.StatusOK},
		{name: "one_valid", confidence: 1.0, wantStatus: http.StatusOK},
		{name: "normal_valid", confidence: 0.96, wantStatus: http.StatusOK},
	}

	var curConf float64
	ocr := &fakeOCRProvider{
		models: []ModelInfo{{
			ID:           "pp-ocrv6-medium",
			Name:         "PP-OCRv6 Medium",
			Kind:         ModelKindOCR,
			Capabilities: []string{CapabilityOCR},
			State:        "loaded",
			Engine:       "onnx-runtime",
			Installed:    true,
		}},
		recognizeFn: func(_ context.Context, req OCRRecognizeInput) (OCRRecognizeOutput, error) {
			return OCRRecognizeOutput{
				Text: "sample",
				Lines: []OCRLine{{
					Text:       "sample",
					Confidence: curConf,
					Box:        [][]int{{0, 0}, {10, 0}, {10, 10}, {0, 10}},
				}},
				LatencyMs: 12,
				Provider:  "CPUExecutionProvider",
				Model:     req.ModelID,
			}, nil
		},
	}
	_, baseURL, apiKey, _, _ := newOCRTestService(t, ocr, nil)
	validPNG := buildValid1x1PNG(t)

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			curConf = tc.confidence
			req, _ := http.NewRequest(http.MethodPost, baseURL+"/ocr", bytes.NewReader(validPNG))
			req.Header.Set("Authorization", "Bearer "+apiKey)
			req.Header.Set("Content-Type", "image/png")
			res, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("POST /v1/ocr: %v", err)
			}
			raw, _ := io.ReadAll(res.Body)
			_ = res.Body.Close()

			if res.StatusCode != tc.wantStatus {
				t.Fatalf("status=%d, want %d (body=%q)", res.StatusCode, tc.wantStatus, string(raw))
			}
			if len(bytes.TrimSpace(raw)) == 0 {
				t.Fatalf("expected non-empty JSON body, got empty response")
			}
			var decoded map[string]any
			if err := json.Unmarshal(raw, &decoded); err != nil {
				t.Fatalf("response is not valid JSON: %v (body=%q)", err, string(raw))
			}
			if tc.wantStatus != http.StatusOK {
				errObj, ok := decoded["error"].(map[string]any)
				if !ok {
					t.Fatalf("expected structured error object in JSON body=%s", raw)
				}
				if gotCode, _ := errObj["code"].(string); gotCode != "ocr_failed" {
					t.Fatalf("error.code=%q, want %q (body=%s)", gotCode, "ocr_failed", raw)
				}
			}
		})
	}
}

func TestIssue2616OCRRejectsTruncatedImageHeadersAndAcceptsValidFormats(t *testing.T) {
	var recognizeCalls atomic.Int32
	var lastMime atomic.Value
	ocr := &fakeOCRProvider{
		models: []ModelInfo{{
			ID:           "pp-ocrv6-medium",
			Name:         "PP-OCRv6 Medium",
			Kind:         ModelKindOCR,
			Capabilities: []string{CapabilityOCR},
			State:        "loaded",
			Engine:       "onnx-runtime",
			Installed:    true,
		}},
		recognizeFn: func(_ context.Context, req OCRRecognizeInput) (OCRRecognizeOutput, error) {
			recognizeCalls.Add(1)
			lastMime.Store(req.MimeType)
			return OCRRecognizeOutput{Text: "ok", Model: req.ModelID}, nil
		},
	}
	_, baseURL, apiKey, _, _ := newOCRTestService(t, ocr, nil)

	// 1. Truncated / header-only stubs MUST be rejected with 400 and NEVER reach backend.
	truncatedCases := []struct {
		name        string
		contentType string
		payload     []byte
	}{
		{
			name:        "png_8byte_magic_only",
			contentType: "image/png",
			payload:     []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a},
		},
		{
			name:        "png_12byte_without_ihdr",
			contentType: "image/png",
			payload:     []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d},
		},
		{
			name:        "jpeg_3byte_magic_only",
			contentType: "image/jpeg",
			payload:     []byte{0xff, 0xd8, 0xff},
		},
		{
			name:        "jpeg_6byte_without_sof",
			contentType: "image/jpeg",
			payload:     []byte{0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10},
		},
		{
			name:        "webp_12byte_magic_only",
			contentType: "image/webp",
			payload:     []byte("RIFF\x12\x00\x00\x00WEBP"),
		},
		{
			name:        "webp_16byte_without_frame",
			contentType: "image/webp",
			payload:     []byte("RIFF\x12\x00\x00\x00WEBPVP8 "),
		},
		{
			name:        "webp_vp8_truncated_riff_size",
			contentType: "image/webp",
			payload: func() []byte {
				p := buildValidWebPVP8Lossy1x1()
				binary.LittleEndian.PutUint32(p[4:8], 512)
				return p
			}(),
		},
		{
			name:        "webp_vp8l_truncated_chunk_size",
			contentType: "image/webp",
			payload: func() []byte {
				p := buildValidWebPVP8L1x1()
				binary.LittleEndian.PutUint32(p[16:20], 128)
				return p
			}(),
		},
		{
			name:        "webp_vp8x_truncated_riff_and_chunk_size",
			contentType: "image/webp",
			payload: func() []byte {
				p := buildValidWebPVP8X1x1()
				binary.LittleEndian.PutUint32(p[4:8], 64)
				binary.LittleEndian.PutUint32(p[16:20], 52)
				return p
			}(),
		},
		{
			name:        "bmp_2byte_magic_only",
			contentType: "image/bmp",
			payload:     []byte("BM"),
		},
		{
			name:        "tiff_4byte_magic_only",
			contentType: "image/tiff",
			payload:     []byte{'I', 'I', '*', 0x00},
		},
		{
			name:        "tiff_8byte_bad_ifd_offset",
			contentType: "image/tiff",
			payload:     []byte{'I', 'I', '*', 0x00, 0x08, 0x00, 0x00, 0x00},
		},
		{
			name:        "tiff_le_missing_next_ifd_terminator",
			contentType: "image/tiff",
			payload:     buildValidTIFF1x1(false)[:34],
		},
		{
			name:        "tiff_be_truncated_inside_next_ifd_terminator",
			contentType: "image/tiff",
			payload:     buildValidTIFF1x1(true)[:37],
		},
	}

	for _, tc := range truncatedCases {
		t.Run("reject_raw_"+tc.name, func(t *testing.T) {
			before := recognizeCalls.Load()
			req, _ := http.NewRequest(http.MethodPost, baseURL+"/ocr", bytes.NewReader(tc.payload))
			req.Header.Set("Authorization", "Bearer "+apiKey)
			req.Header.Set("Content-Type", tc.contentType)
			res, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("POST /v1/ocr raw %s: %v", tc.name, err)
			}
			raw, _ := io.ReadAll(res.Body)
			_ = res.Body.Close()
			if res.StatusCode != http.StatusBadRequest {
				t.Fatalf("%s: status=%d, want 400 (body=%s)", tc.name, res.StatusCode, raw)
			}
			if !strings.Contains(string(raw), `"invalid_image"`) {
				t.Fatalf("%s: expected invalid_image code, body=%s", tc.name, raw)
			}
			if recognizeCalls.Load() != before {
				t.Fatalf("%s: truncated image reached OCR backend!", tc.name)
			}
		})
	}

	// Also verify 8-byte PNG stub rejected across multipart and JSON base64 modes.
	png8 := []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a}
	{
		before := recognizeCalls.Load()
		var mp bytes.Buffer
		mw := multipart.NewWriter(&mp)
		fw, _ := mw.CreateFormFile("file", "stub.png")
		_, _ = fw.Write(png8)
		_ = mw.Close()
		req, _ := http.NewRequest(http.MethodPost, baseURL+"/ocr", &mp)
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", mw.FormDataContentType())
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST multipart 8-byte PNG: %v", err)
		}
		raw, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		if res.StatusCode != http.StatusBadRequest || recognizeCalls.Load() != before {
			t.Fatalf("multipart 8-byte PNG: status=%d callsDelta=%d body=%s, want 400/0", res.StatusCode, recognizeCalls.Load()-before, raw)
		}
	}
	{
		before := recognizeCalls.Load()
		payload, _ := json.Marshal(map[string]any{"image_base64": base64.StdEncoding.EncodeToString(png8)})
		req, _ := http.NewRequest(http.MethodPost, baseURL+"/ocr", bytes.NewReader(payload))
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", "application/json")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST json 8-byte PNG: %v", err)
		}
		raw, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		if res.StatusCode != http.StatusBadRequest || recognizeCalls.Load() != before {
			t.Fatalf("json 8-byte PNG: status=%d callsDelta=%d body=%s, want 400/0", res.StatusCode, recognizeCalls.Load()-before, raw)
		}
	}

	// 2. Valid headers with positive dimensions MUST pass for all 5 supported formats.
	validCases := []struct {
		name        string
		contentType string
		payload     []byte
		wantMime    string
	}{
		{name: "png_1x1", contentType: "image/png", payload: buildValid1x1PNG(t), wantMime: "image/png"},
		{name: "jpeg_1x1", contentType: "image/jpeg", payload: buildValid1x1JPEG(t), wantMime: "image/jpeg"},
		{name: "webp_vp8l_1x1", contentType: "image/webp", payload: buildValidWebPVP8L1x1(), wantMime: "image/webp"},
		{name: "webp_vp8_lossy_1x1", contentType: "image/webp", payload: buildValidWebPVP8Lossy1x1(), wantMime: "image/webp"},
		{name: "webp_vp8x_1x1", contentType: "image/webp", payload: buildValidWebPVP8X1x1(), wantMime: "image/webp"},
		{name: "bmp_1x1", contentType: "image/bmp", payload: buildValidBMP1x1(), wantMime: "image/bmp"},
		{name: "tiff_le_1x1", contentType: "image/tiff", payload: buildValidTIFF1x1(false), wantMime: "image/tiff"},
		{name: "tiff_be_1x1", contentType: "image/tiff", payload: buildValidTIFF1x1(true), wantMime: "image/tiff"},
	}

	for _, tc := range validCases {
		t.Run("accept_"+tc.name, func(t *testing.T) {
			req, _ := http.NewRequest(http.MethodPost, baseURL+"/ocr", bytes.NewReader(tc.payload))
			req.Header.Set("Authorization", "Bearer "+apiKey)
			req.Header.Set("Content-Type", tc.contentType)
			res, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("POST /v1/ocr %s: %v", tc.name, err)
			}
			raw, _ := io.ReadAll(res.Body)
			_ = res.Body.Close()
			if res.StatusCode != http.StatusOK {
				t.Fatalf("%s: status=%d, want 200 (body=%s)", tc.name, res.StatusCode, raw)
			}
			if gotMime, _ := lastMime.Load().(string); gotMime != tc.wantMime {
				t.Fatalf("%s: detected mime=%q, want %q", tc.name, gotMime, tc.wantMime)
			}
		})
	}
}

func TestIssue2616LifecycleUnknownModelReturns404WhenLocalMediaUnavailable(t *testing.T) {
	// 1. OCR provider wired but LocalMediaService disabled -> ListOCRModels returns 503 ocr_unavailable.
	unavailableOCR := &fakeOCRProvider{
		listFn: func(context.Context) ([]ModelInfo, error) {
			return nil, &GatewayError{
				Code:    "ocr_unavailable",
				Message: "Local OCR runtime is unavailable on this computer.",
				Status:  http.StatusServiceUnavailable,
			}
		},
	}
	svc, err := NewService(Options{
		StateDirectory: t.TempDir(),
		Catalog: &fakeCatalog{models: []ModelInfo{{
			ID: "qwen3-8b", State: "idle", Installed: true,
		}}},
		OCR:                unavailableOCR,
		DiscoverLANIPs:     func() []string { return nil },
		LANRefreshInterval: -1,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	// Unknown LLM model MUST return 404 MODEL_NOT_FOUND (not 503 ocr_unavailable).
	for _, tc := range []struct {
		name string
		fn   func(string) error
	}{
		{name: "LoadModel", fn: func(id string) error { return svc.LoadModel(context.Background(), id) }},
		{name: "UnloadModel", fn: func(id string) error { return svc.UnloadModel(context.Background(), id) }},
	} {
		err := tc.fn("nonexistent-llm-model")
		var gErr *GatewayError
		if !errors.As(err, &gErr) || gErr.Status != http.StatusNotFound || gErr.Code != "MODEL_NOT_FOUND" {
			t.Fatalf("%s(nonexistent-llm-model) = %v, want 404 MODEL_NOT_FOUND", tc.name, err)
		}

		// Real OCR model ID MUST return 503 ocr_unavailable.
		err = tc.fn("pp-ocrv6-medium")
		gErr = nil
		if !errors.As(err, &gErr) || gErr.Status != http.StatusServiceUnavailable || gErr.Code != "ocr_unavailable" {
			t.Fatalf("%s(pp-ocrv6-medium) = %v, want 503 ocr_unavailable", tc.name, err)
		}
	}

	// Verify ControlHTTPHandler status codes and JSON error codes match.
	ctrl := httptest.NewServer(svc.ControlHTTPHandler())
	defer ctrl.Close()
	for _, endpoint := range []string{"/v1/unified-gateway/models/load", "/v1/unified-gateway/models/unload"} {
		res, err := http.Post(ctrl.URL+endpoint, "application/json", strings.NewReader(`{"model_id":"nonexistent-llm-model"}`))
		if err != nil {
			t.Fatalf("POST %s nonexistent: %v", endpoint, err)
		}
		raw, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		if res.StatusCode != http.StatusNotFound || !strings.Contains(string(raw), `"MODEL_NOT_FOUND"`) {
			t.Fatalf("POST %s nonexistent: status=%d body=%s, want 404 MODEL_NOT_FOUND", endpoint, res.StatusCode, raw)
		}

		res, err = http.Post(ctrl.URL+endpoint, "application/json", strings.NewReader(`{"model_id":"pp-ocrv6-medium"}`))
		if err != nil {
			t.Fatalf("POST %s pp-ocrv6-medium: %v", endpoint, err)
		}
		raw, _ = io.ReadAll(res.Body)
		_ = res.Body.Close()
		if res.StatusCode != http.StatusServiceUnavailable || !strings.Contains(string(raw), `"ocr_unavailable"`) {
			t.Fatalf("POST %s pp-ocrv6-medium: status=%d body=%s, want 503 ocr_unavailable", endpoint, res.StatusCode, raw)
		}
	}

	// 2. OCR provider nil (disabled entirely): unknown -> 404, recognized OCR model -> 503.
	svcNilOCR, err := NewService(Options{
		StateDirectory:     t.TempDir(),
		Catalog:            &fakeCatalog{},
		OCR:                nil,
		DiscoverLANIPs:     func() []string { return nil },
		LANRefreshInterval: -1,
	})
	if err != nil {
		t.Fatalf("NewService nil OCR: %v", err)
	}
	defer svcNilOCR.Close(context.Background())

	for _, tc := range []struct {
		name string
		fn   func(string) error
	}{
		{name: "LoadModel", fn: func(id string) error { return svcNilOCR.LoadModel(context.Background(), id) }},
		{name: "UnloadModel", fn: func(id string) error { return svcNilOCR.UnloadModel(context.Background(), id) }},
	} {
		err := tc.fn("nonexistent-llm-model")
		var gErr *GatewayError
		if !errors.As(err, &gErr) || gErr.Status != http.StatusNotFound || gErr.Code != "MODEL_NOT_FOUND" {
			t.Fatalf("nil-OCR %s(nonexistent-llm-model) = %v, want 404 MODEL_NOT_FOUND", tc.name, err)
		}
		err = tc.fn("pp-ocrv6-medium")
		gErr = nil
		if !errors.As(err, &gErr) || gErr.Status != http.StatusServiceUnavailable || gErr.Code != "ocr_unavailable" {
			t.Fatalf("nil-OCR %s(pp-ocrv6-medium) = %v, want 503 ocr_unavailable", tc.name, err)
		}
	}

	// 3. Previously discovered custom OCR model stays recognized if LocalMediaService later fails.
	var customFail atomic.Bool
	customOCR := &fakeOCRProvider{
		listFn: func(context.Context) ([]ModelInfo, error) {
			if customFail.Load() {
				return nil, &GatewayError{
					Code:    "ocr_unavailable",
					Message: "Local OCR runtime is unavailable on this computer.",
					Status:  http.StatusServiceUnavailable,
				}
			}
			return []ModelInfo{{
				ID:           "custom-ocr-v2",
				Name:         "Custom OCR v2",
				Kind:         ModelKindOCR,
				Capabilities: []string{CapabilityOCR},
				State:        "idle",
				Installed:    true,
			}}, nil
		},
	}
	svcCustom, err := NewService(Options{
		StateDirectory:     t.TempDir(),
		Catalog:            &fakeCatalog{},
		OCR:                customOCR,
		DiscoverLANIPs:     func() []string { return nil },
		LANRefreshInterval: -1,
	})
	if err != nil {
		t.Fatalf("NewService custom OCR: %v", err)
	}
	defer svcCustom.Close(context.Background())

	// Populate discovered OCR model cache via Models().
	_ = svcCustom.Models(context.Background())
	customFail.Store(true)

	var gErr *GatewayError
	if err := svcCustom.LoadModel(context.Background(), "custom-ocr-v2"); !errors.As(err, &gErr) || gErr.Status != http.StatusServiceUnavailable || gErr.Code != "ocr_unavailable" {
		t.Fatalf("LoadModel(custom-ocr-v2) after outage = %v, want 503 ocr_unavailable", err)
	}
	gErr = nil
	if err := svcCustom.LoadModel(context.Background(), "nonexistent-llm-model"); !errors.As(err, &gErr) || gErr.Status != http.StatusNotFound || gErr.Code != "MODEL_NOT_FOUND" {
		t.Fatalf("LoadModel(nonexistent-llm-model) after outage = %v, want 404 MODEL_NOT_FOUND", err)
	}

	// 4. Probe timeout (504) surfaces for recognized OCR model, while unknown model still gets 404.
	timeoutOCR := &fakeOCRProvider{
		listFn: func(context.Context) ([]ModelInfo, error) {
			return nil, context.DeadlineExceeded
		},
	}
	svcTimeout, err := NewService(Options{
		StateDirectory:     t.TempDir(),
		Catalog:            &fakeCatalog{},
		OCR:                timeoutOCR,
		DiscoverLANIPs:     func() []string { return nil },
		LANRefreshInterval: -1,
	})
	if err != nil {
		t.Fatalf("NewService timeout OCR: %v", err)
	}
	defer svcTimeout.Close(context.Background())

	gErr = nil
	if err := svcTimeout.LoadModel(context.Background(), "pp-ocrv6-medium"); !errors.As(err, &gErr) || gErr.Status != http.StatusGatewayTimeout || gErr.Code != "ocr_probe_timeout" {
		t.Fatalf("LoadModel(pp-ocrv6-medium) on timeout = %v, want 504 ocr_probe_timeout", err)
	}
	gErr = nil
	if err := svcTimeout.LoadModel(context.Background(), "nonexistent-llm-model"); !errors.As(err, &gErr) || gErr.Status != http.StatusNotFound || gErr.Code != "MODEL_NOT_FOUND" {
		t.Fatalf("LoadModel(nonexistent-llm-model) on timeout = %v, want 404 MODEL_NOT_FOUND", err)
	}

	// 5. Context cancellation propagates even for unknown models.
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	cancelOCR := &fakeOCRProvider{
		listFn: func(ctx context.Context) ([]ModelInfo, error) {
			return nil, ctx.Err()
		},
	}
	svcCancel, err := NewService(Options{
		StateDirectory:     t.TempDir(),
		Catalog:            &fakeCatalog{},
		OCR:                cancelOCR,
		DiscoverLANIPs:     func() []string { return nil },
		LANRefreshInterval: -1,
	})
	if err != nil {
		t.Fatalf("NewService cancel OCR: %v", err)
	}
	defer svcCancel.Close(context.Background())
	if err := svcCancel.LoadModel(canceledCtx, "nonexistent-llm-model"); !errors.Is(err, context.Canceled) {
		t.Fatalf("LoadModel(canceled) = %v, want context.Canceled", err)
	}
}

func TestIssue2616ControlJSONMarshalsBeforeWriteHeader(t *testing.T) {
	rec := httptest.NewRecorder()
	writeControlOK(rec, map[string]any{"bad": math.NaN()})
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("writeControlOK(NaN) status=%d, want 500 (body=%q)", rec.Code, rec.Body.String())
	}
	var doc map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &doc); err != nil {
		t.Fatalf("writeControlOK(NaN) invalid JSON: %v (body=%q)", err, rec.Body.String())
	}
	if okVal, _ := doc["ok"].(bool); okVal {
		t.Fatalf("writeControlOK(NaN) expected ok=false, got %+v", doc)
	}
	errObj, ok := doc["error"].(map[string]any)
	if !ok {
		t.Fatalf("writeControlOK(NaN) expected error object, got %+v", doc)
	}
	if gotCode, _ := errObj["code"].(string); gotCode != "encode_failed" {
		t.Fatalf("writeControlOK(NaN) error.code=%q, want %q (doc=%+v)", gotCode, "encode_failed", doc)
	}
}
