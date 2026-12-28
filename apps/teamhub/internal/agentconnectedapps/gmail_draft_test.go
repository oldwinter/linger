package agentconnectedapps

import (
	"bytes"
	"encoding/base64"
	"errors"
	stdimage "image"
	"image/jpeg"
	"image/png"
	"io"
	"math/rand/v2"
	"mime"
	"mime/multipart"
	"net/mail"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
)

func TestBuildGmailDraftRawEmbedsImagesInline(t *testing.T) {
	png := []byte("\x89PNG\r\n\x1a\nimage-bytes")
	raw, err := BuildGmailDraftRaw(GmailDraftMessage{
		To: []string{"lisa@acme.example"}, Cc: []string{"Sam <sam@acme.example>"},
		Subject: "Café chez nous la semaine prochaine", HTML: `<p>Hi</p><img src="cid:card.1@linger">`,
		Images: []InlineImage{{ContentID: "card.1@linger", Filename: "card.png", MediaType: "image/png", Bytes: png}},
	})
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := base64.URLEncoding.DecodeString(raw)
	if err != nil {
		t.Fatal(err)
	}
	message, err := mail.ReadMessage(bytes.NewReader(decoded))
	if err != nil {
		t.Fatal(err)
	}
	if message.Header.Get("To") != "<lisa@acme.example>" || message.Header.Get("Cc") != `"Sam" <sam@acme.example>` {
		t.Fatalf("recipients To=%q Cc=%q", message.Header.Get("To"), message.Header.Get("Cc"))
	}
	if subject, _ := new(mime.WordDecoder).DecodeHeader(message.Header.Get("Subject")); subject != "Café chez nous la semaine prochaine" {
		t.Fatalf("subject=%q", subject)
	}
	mediaType, params, err := mime.ParseMediaType(message.Header.Get("Content-Type"))
	if err != nil || mediaType != "multipart/related" {
		t.Fatalf("content type %q: %v", mediaType, err)
	}
	reader := multipart.NewReader(message.Body, params["boundary"])
	html, err := reader.NextPart()
	if err != nil {
		t.Fatal(err)
	}
	htmlBody, _ := io.ReadAll(base64.NewDecoder(base64.StdEncoding, stripLines(html)))
	if !strings.HasPrefix(html.Header.Get("Content-Type"), "text/html") ||
		!strings.Contains(string(htmlBody), `src="cid:card.1@linger"`) {
		t.Fatalf("html part %q: %s", html.Header.Get("Content-Type"), htmlBody)
	}
	image, err := reader.NextPart()
	if err != nil {
		t.Fatal(err)
	}
	imageBody, _ := io.ReadAll(base64.NewDecoder(base64.StdEncoding, stripLines(image)))
	if image.Header.Get("Content-ID") != "<card.1@linger>" ||
		!strings.HasPrefix(image.Header.Get("Content-Disposition"), "inline") ||
		!bytes.Equal(imageBody, png) {
		t.Fatalf("image part headers=%v body=%q", image.Header, imageBody)
	}
	if _, err := reader.NextPart(); err != io.EOF {
		t.Fatalf("unexpected extra part: %v", err)
	}
}

func TestBuildGmailDraftRawRejectsInvalidMessages(t *testing.T) {
	valid := GmailDraftMessage{To: []string{"lisa@acme.example"}, Subject: "Hi", HTML: "<p>Hi</p>"}
	for name, change := range map[string]func(*GmailDraftMessage){
		"bad address":       func(m *GmailDraftMessage) { m.To = []string{"not an address"} },
		"multiline subject": func(m *GmailDraftMessage) { m.Subject = "a\nBcc: x@y.example" },
		"empty body":        func(m *GmailDraftMessage) { m.HTML = " " },
		"header injection": func(m *GmailDraftMessage) {
			m.Images = []InlineImage{{ContentID: "a>\r\nX: y", MediaType: "image/png"}}
		},
		"too large": func(m *GmailDraftMessage) {
			m.Images = []InlineImage{{ContentID: "big", MediaType: "image/png", Bytes: make([]byte, MaxInlineImageBytes+1)}}
		},
	} {
		message := valid
		change(&message)
		if _, err := BuildGmailDraftRaw(message); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: err=%v", name, err)
		}
	}
	if _, err := BuildGmailDraftRaw(valid); err != nil {
		t.Fatalf("valid message rejected: %v", err)
	}
	// A draft may have no recipients yet.
	valid.To = nil
	raw, err := BuildGmailDraftRaw(valid)
	if err != nil {
		t.Fatalf("draft without recipients rejected: %v", err)
	}
	decoded, _ := base64.URLEncoding.DecodeString(raw)
	if message, err := mail.ReadMessage(bytes.NewReader(decoded)); err != nil || message.Header.Get("To") != "" {
		t.Fatalf("draft without recipients has To=%q err=%v", message.Header.Get("To"), err)
	}
}

func stripLines(reader io.Reader) io.Reader {
	content, _ := io.ReadAll(reader)
	return strings.NewReader(strings.NewReplacer("\r", "", "\n", "").Replace(string(content)))
}

func TestCompactInlineImageShrinksLargeImagesOnly(t *testing.T) {
	// Noise does not compress, so the PNG is well above the threshold.
	source := stdimage.NewNRGBA(stdimage.Rect(0, 0, 600, 400))
	random := rand.New(rand.NewPCG(1, 2))
	for i := range source.Pix {
		source.Pix[i] = byte(random.UintN(256))
	}
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, source); err != nil {
		t.Fatal(err)
	}
	large := InlineImage{ContentID: "card.1@linger", Filename: "card.png", MediaType: "image/png", Bytes: encoded.Bytes()}
	compact := CompactInlineImage(large)
	if compact.MediaType != "image/jpeg" || compact.Filename != "card.jpg" || len(compact.Bytes) >= len(large.Bytes) {
		t.Fatalf("compact=%s %s %d bytes from %d", compact.MediaType, compact.Filename, len(compact.Bytes), len(large.Bytes))
	}
	if _, err := jpeg.Decode(bytes.NewReader(compact.Bytes)); err != nil {
		t.Fatalf("compact image is not a JPEG: %v", err)
	}
	small := InlineImage{MediaType: "image/png", Bytes: []byte("\x89PNG\r\n\x1a\nsmall")}
	if got := CompactInlineImage(small); !bytes.Equal(got.Bytes, small.Bytes) || got.MediaType != "image/png" {
		t.Fatal("a small image was re-encoded")
	}
	gif := InlineImage{MediaType: "image/gif", Bytes: bytes.Repeat([]byte{1}, compactImageThreshold+1)}
	if got := CompactInlineImage(gif); got.MediaType != "image/gif" {
		t.Fatal("a GIF, which may be animated, was re-encoded")
	}
}

func TestBuildGmailDraftRawAttachesFilesBesideTheBody(t *testing.T) {
	png := []byte("\x89PNG\r\n\x1a\nimage-bytes")
	pdf := []byte("%PDF-1.7 plan")
	raw, err := BuildGmailDraftRaw(GmailDraftMessage{
		To: []string{"lisa@acme.example"}, Subject: "Plan", HTML: `<p>Hi</p><img src="cid:card.1@linger">`,
		Images:      []InlineImage{{ContentID: "card.1@linger", Filename: "card.png", MediaType: "image/png", Bytes: png}},
		Attachments: []MailAttachment{{Filename: "プラン v2.pdf", MediaType: "application/pdf", Bytes: pdf}},
	})
	if err != nil {
		t.Fatal(err)
	}
	decoded, _ := base64.URLEncoding.DecodeString(raw)
	message, err := mail.ReadMessage(bytes.NewReader(decoded))
	if err != nil {
		t.Fatal(err)
	}
	mediaType, params, _ := mime.ParseMediaType(message.Header.Get("Content-Type"))
	if mediaType != "multipart/mixed" {
		t.Fatalf("content type %q", mediaType)
	}
	mixed := multipart.NewReader(message.Body, params["boundary"])
	body, err := mixed.NextPart()
	if err != nil {
		t.Fatal(err)
	}
	relatedType, relatedParams, _ := mime.ParseMediaType(body.Header.Get("Content-Type"))
	if relatedType != "multipart/related" {
		t.Fatalf("body part %q", relatedType)
	}
	related := multipart.NewReader(body, relatedParams["boundary"])
	for _, want := range []string{"text/html", "image/png"} {
		part, err := related.NextPart()
		if err != nil || !strings.HasPrefix(part.Header.Get("Content-Type"), want) {
			t.Fatalf("related part %v want %s: %v", part, want, err)
		}
	}
	attachment, err := mixed.NextPart()
	if err != nil {
		t.Fatal(err)
	}
	disposition, dispositionParams, _ := mime.ParseMediaType(attachment.Header.Get("Content-Disposition"))
	content, _ := io.ReadAll(base64.NewDecoder(base64.StdEncoding, stripLines(attachment)))
	if disposition != "attachment" || dispositionParams["filename"] != "プラン v2.pdf" ||
		!strings.HasPrefix(attachment.Header.Get("Content-Type"), "application/pdf") || !bytes.Equal(content, pdf) {
		t.Fatalf("attachment headers=%v body=%q", attachment.Header, content)
	}
	if _, err := mixed.NextPart(); err != io.EOF {
		t.Fatalf("unexpected extra part: %v", err)
	}
}

func TestBuildGmailDraftRawNamesWhatIsWrong(t *testing.T) {
	valid := GmailDraftMessage{To: []string{"lisa@acme.example"}, Subject: "Hi", HTML: "<p>Hi</p>"}
	bad := valid
	bad.To = []string{"lisa@acme.example; sam@acme.example"}
	if _, err := BuildGmailDraftRaw(bad); !errors.Is(err, ErrMailRecipients) {
		t.Fatalf("recipients err=%v", err)
	}
	large := valid
	large.Attachments = []MailAttachment{{Filename: "big.zip", MediaType: "application/zip", Bytes: make([]byte, MaxMailAttachmentBytes+1)}}
	if _, err := BuildGmailDraftRaw(large); !errors.Is(err, ErrMailTooLarge) || errors.Is(err, ErrMailRecipients) {
		t.Fatalf("too large err=%v", err)
	}
	injected := valid
	injected.Attachments = []MailAttachment{{Filename: "a.pdf\r\nBcc: x@y.example", MediaType: "application/pdf", Bytes: []byte("x")}}
	if _, err := BuildGmailDraftRaw(injected); !errors.Is(err, ErrInvalid) {
		t.Fatalf("header injection err=%v", err)
	}
}

func TestCanDirectlySaveMailDraftEnforcesExternalNonOwnerAndAlwaysAsk(t *testing.T) {
	connAuto := externalsource.AgentToolConnection{ID: "conn_1", WritePolicy: externalsource.WritePolicyAuto}
	connAllow := externalsource.AgentToolConnection{ID: "conn_2", WritePolicy: externalsource.WritePolicyAlwaysAllow}
	connAsk := externalsource.AgentToolConnection{ID: "conn_3", WritePolicy: externalsource.WritePolicyAlwaysAsk}

	if err := canDirectlySaveMailDraft(connAuto, ExternalAttribution{}); err != nil {
		t.Fatalf("owner auto draft save should succeed, got %v", err)
	}
	if err := canDirectlySaveMailDraft(connAllow, ExternalAttribution{}); err != nil {
		t.Fatalf("owner always_allow draft save should succeed, got %v", err)
	}
	if err := canDirectlySaveMailDraft(connAsk, ExternalAttribution{}); !errors.Is(err, agentauth.ErrForbidden) {
		t.Fatalf("always_ask connection must block direct canvas draft save, got %v", err)
	}
	if err := canDirectlySaveMailDraft(connAllow, ExternalAttribution{ExternalNonOwner: true, AskerDisplayName: "Mallory"}); !errors.Is(err, agentauth.ErrForbidden) {
		t.Fatalf("external non-owner must block direct canvas draft save even on always_allow, got %v", err)
	}
}

func TestBuildGmailDraftRawPreservesParameterizedAttachmentMediaTypes(t *testing.T) {
	cases := []struct {
		name         string
		filename     string
		mediaType    string
		wantType     string
		wantCharset  string
		wantFilename string
	}{
		{
			name:         "csv with charset",
			filename:     "report.csv",
			mediaType:    "text/csv; charset=utf-8",
			wantType:     "text/csv",
			wantCharset:  "utf-8",
			wantFilename: "report.csv",
		},
		{
			name:         "json with uppercase charset",
			filename:     "data.json",
			mediaType:    "application/json; charset=UTF-8",
			wantType:     "application/json",
			wantCharset:  "UTF-8",
			wantFilename: "data.json",
		},
		{
			name:         "replaces existing name parameter while keeping charset",
			filename:     "report.csv",
			mediaType:    "text/csv; charset=utf-8; name=spoofed.exe",
			wantType:     "text/csv",
			wantCharset:  "utf-8",
			wantFilename: "report.csv",
		},
		{
			name:         "replaces uppercase NAME parameter while keeping charset",
			filename:     "report.csv",
			mediaType:    "text/csv; NAME=spoofed.exe; CHARSET=utf-8",
			wantType:     "text/csv",
			wantCharset:  "utf-8",
			wantFilename: "report.csv",
		},
		{
			name:         "non-ascii filename with parameterized media type",
			filename:     "caf\u00e9 report.csv",
			mediaType:    "text/csv; charset=utf-8",
			wantType:     "text/csv",
			wantCharset:  "utf-8",
			wantFilename: "caf\u00e9 report.csv",
		},
	}

	payload := []byte("a,b\n1,2\n")
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw, err := BuildGmailDraftRaw(GmailDraftMessage{
				To:      []string{"lisa@acme.example"},
				Subject: "Report",
				HTML:    "<p>Attached</p>",
				Attachments: []MailAttachment{{
					Filename:  tc.filename,
					MediaType: tc.mediaType,
					Bytes:     payload,
				}},
			})
			if err != nil {
				t.Fatalf("BuildGmailDraftRaw(%q) failed: %v", tc.mediaType, err)
			}
			decoded, err := base64.URLEncoding.DecodeString(raw)
			if err != nil {
				t.Fatal(err)
			}
			if bytes.Contains(decoded, []byte("Content-Type: \r\n")) || bytes.Contains(decoded, []byte("Content-Disposition: \r\n")) {
				t.Fatalf("raw message contains empty MIME header:\n%s", decoded)
			}
			message, err := mail.ReadMessage(bytes.NewReader(decoded))
			if err != nil {
				t.Fatal(err)
			}
			outerType, outerParams, err := mime.ParseMediaType(message.Header.Get("Content-Type"))
			if err != nil || outerType != "multipart/mixed" {
				t.Fatalf("outer Content-Type=%q err=%v", message.Header.Get("Content-Type"), err)
			}
			mixed := multipart.NewReader(message.Body, outerParams["boundary"])
			if _, err := mixed.NextPart(); err != nil {
				t.Fatalf("related part: %v", err)
			}
			attachmentPart, err := mixed.NextPart()
			if err != nil {
				t.Fatalf("attachment part: %v", err)
			}
			gotHeader := attachmentPart.Header.Get("Content-Type")
			if gotHeader == "" {
				t.Fatal("attachment Content-Type header is empty")
			}
			gotType, gotParams, err := mime.ParseMediaType(gotHeader)
			if err != nil {
				t.Fatalf("ParseMediaType(%q): %v", gotHeader, err)
			}
			if gotType != tc.wantType || gotParams["charset"] != tc.wantCharset || gotParams["name"] != tc.wantFilename {
				t.Fatalf("attachment Content-Type=%q parsed=(%q, %v), want type=%q charset=%q name=%q",
					gotHeader, gotType, gotParams, tc.wantType, tc.wantCharset, tc.wantFilename)
			}
			disp, dispParams, err := mime.ParseMediaType(attachmentPart.Header.Get("Content-Disposition"))
			if err != nil || disp != "attachment" || dispParams["filename"] != tc.wantFilename {
				t.Fatalf("Content-Disposition=%q parsed=(%q, %v) err=%v",
					attachmentPart.Header.Get("Content-Disposition"), disp, dispParams, err)
			}
			body, err := io.ReadAll(base64.NewDecoder(base64.StdEncoding, stripLines(attachmentPart)))
			if err != nil || !bytes.Equal(body, payload) {
				t.Fatalf("attachment body=%q err=%v", body, err)
			}
			if _, err := mixed.NextPart(); !errors.Is(err, io.EOF) {
				t.Fatalf("unexpected extra part: %v", err)
			}
		})
	}
}

func TestBuildGmailDraftRawFormatsValidImageMediaTypes(t *testing.T) {
	cases := []struct {
		name        string
		filename    string
		contentID   string
		mediaType   string
		wantType    string
		wantCharset string
		wantName    string
	}{
		{
			name:      "plain png",
			filename:  "card.png",
			contentID: "card.1@linger",
			mediaType: "image/png",
			wantType:  "image/png",
			wantName:  "card.png",
		},
		{
			name:      "plain png fallback filename to content id",
			filename:  "",
			contentID: "card.2@linger",
			mediaType: "image/png",
			wantType:  "image/png",
			wantName:  "card.2@linger",
		},
		{
			name:        "parameterized png",
			filename:    "card.png",
			contentID:   "card.3@linger",
			mediaType:   "image/png; charset=binary",
			wantType:    "image/png",
			wantCharset: "binary",
			wantName:    "card.png",
		},
		{
			name:        "parameterized svg",
			filename:    "diagram.svg",
			contentID:   "card.4@linger",
			mediaType:   "image/svg+xml; charset=utf-8",
			wantType:    "image/svg+xml",
			wantCharset: "utf-8",
			wantName:    "diagram.svg",
		},
		{
			name:        "replaces existing name parameter on image",
			filename:    "card.png",
			contentID:   "card.5@linger",
			mediaType:   "image/png; charset=binary; name=other.png",
			wantType:    "image/png",
			wantCharset: "binary",
			wantName:    "card.png",
		},
		{
			name:      "uppercase media type normalized",
			filename:  "card.png",
			contentID: "card.6@linger",
			mediaType: "IMAGE/PNG",
			wantType:  "image/png",
			wantName:  "card.png",
		},
	}

	imgBytes := []byte("\x89PNG\r\n\x1a\nimage-bytes")
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw, err := BuildGmailDraftRaw(GmailDraftMessage{
				To:      []string{"lisa@acme.example"},
				Subject: "Inline image",
				HTML:    `<p>Hi</p><img src="cid:` + tc.contentID + `">`,
				Images: []InlineImage{{
					ContentID: tc.contentID,
					Filename:  tc.filename,
					MediaType: tc.mediaType,
					Bytes:     imgBytes,
				}},
			})
			if err != nil {
				t.Fatalf("BuildGmailDraftRaw(%q) failed: %v", tc.mediaType, err)
			}
			decoded, err := base64.URLEncoding.DecodeString(raw)
			if err != nil {
				t.Fatal(err)
			}
			if bytes.Contains(decoded, []byte("Content-Type: \r\n")) || bytes.Contains(decoded, []byte("Content-Disposition: \r\n")) {
				t.Fatalf("raw message contains empty MIME header:\n%s", decoded)
			}
			message, err := mail.ReadMessage(bytes.NewReader(decoded))
			if err != nil {
				t.Fatal(err)
			}
			relatedType, relatedParams, err := mime.ParseMediaType(message.Header.Get("Content-Type"))
			if err != nil || relatedType != "multipart/related" {
				t.Fatalf("Content-Type=%q err=%v", message.Header.Get("Content-Type"), err)
			}
			related := multipart.NewReader(message.Body, relatedParams["boundary"])
			if _, err := related.NextPart(); err != nil {
				t.Fatalf("html part: %v", err)
			}
			imagePart, err := related.NextPart()
			if err != nil {
				t.Fatalf("image part: %v", err)
			}
			gotHeader := imagePart.Header.Get("Content-Type")
			if gotHeader == "" {
				t.Fatal("image Content-Type header is empty")
			}
			gotType, gotParams, err := mime.ParseMediaType(gotHeader)
			if err != nil {
				t.Fatalf("ParseMediaType(%q): %v", gotHeader, err)
			}
			if gotType != tc.wantType || gotParams["charset"] != tc.wantCharset || gotParams["name"] != tc.wantName {
				t.Fatalf("image Content-Type=%q parsed=(%q, %v), want type=%q charset=%q name=%q",
					gotHeader, gotType, gotParams, tc.wantType, tc.wantCharset, tc.wantName)
			}
			disp, dispParams, err := mime.ParseMediaType(imagePart.Header.Get("Content-Disposition"))
			if err != nil || disp != "inline" || dispParams["filename"] != tc.wantName {
				t.Fatalf("Content-Disposition=%q parsed=(%q, %v) err=%v",
					imagePart.Header.Get("Content-Disposition"), disp, dispParams, err)
			}
			if imagePart.Header.Get("Content-ID") != "<"+tc.contentID+">" {
				t.Fatalf("Content-ID=%q want <%s>", imagePart.Header.Get("Content-ID"), tc.contentID)
			}
		})
	}
}

func TestBuildGmailDraftRawRejectsMalformedAndInjectedMediaTypesAndHeaders(t *testing.T) {
	base := GmailDraftMessage{
		To:      []string{"lisa@acme.example"},
		Subject: "Hi",
		HTML:    "<p>Hi</p>",
	}

	rejectedImageMediaTypes := []struct {
		name              string
		mediaType         string
		mustParseByStdlib bool
		mustBeRawASCII    bool
	}{
		{name: "crlf injection", mediaType: "image/png\r\nX-Injected: yes"},
		{name: "lf injection", mediaType: "image/png\nX-Injected: yes"},
		{name: "cr injection", mediaType: "image/png\rX-Injected: yes"},
		{name: "nul byte", mediaType: "image/png\x00"},
		{name: "soh control byte", mediaType: "image/png; charset=\"bin\x01\""},
		{name: "esc control byte", mediaType: "image/png; charset=\"bin\x1b\""},
		{name: "del control byte", mediaType: "image/png; charset=\"bin\x7f\""},
		{name: "tab control byte", mediaType: "image/png;\tcharset=binary"},
		{name: "empty subtype", mediaType: "image/"},
		{name: "missing slash", mediaType: "image"},
		{name: "crlf in parameter name", mediaType: "image/png; bad\r\n=1"},
		{name: "rfc2231 crlf in parameter value", mediaType: "image/png; charset*=utf-8''bin%0d%0aX-Injected%3A%20yes", mustParseByStdlib: true, mustBeRawASCII: true},
		{name: "rfc2231 nul in parameter value", mediaType: "image/png; charset*=utf-8''bin%00", mustParseByStdlib: true, mustBeRawASCII: true},
		{name: "rfc2231 soh in parameter value", mediaType: "image/png; charset*=utf-8''bin%01", mustParseByStdlib: true, mustBeRawASCII: true},
		{name: "rfc2231 esc in parameter value", mediaType: "image/png; charset*=utf-8''bin%1b", mustParseByStdlib: true, mustBeRawASCII: true},
		{name: "rfc2231 del in parameter value", mediaType: "image/png; charset*=utf-8''bin%7f", mustParseByStdlib: true, mustBeRawASCII: true},
		{name: "rfc2231 tab in parameter value", mediaType: "image/png; charset*=utf-8''bin%09", mustParseByStdlib: true, mustBeRawASCII: true},
		{name: "non-image media type", mediaType: "text/plain"},
		{name: "empty media type", mediaType: ""},
		{name: "format empty key continuation", mediaType: "image/png; *0=abc", mustParseByStdlib: true, mustBeRawASCII: true},
		{name: "format empty key rfc2231", mediaType: "image/png; *=utf-8''abc", mustParseByStdlib: true, mustBeRawASCII: true},
	}
	for _, tc := range rejectedImageMediaTypes {
		t.Run("image/"+tc.name, func(t *testing.T) {
			if tc.mustBeRawASCII && containsASCIIControl(tc.mediaType) {
				t.Fatalf("fixture %q unexpectedly contains raw ASCII control byte", tc.mediaType)
			}
			if tc.mustParseByStdlib {
				if _, _, parseErr := mime.ParseMediaType(tc.mediaType); parseErr != nil {
					t.Fatalf("expected stdlib mime.ParseMediaType(%q) to succeed, got err=%v", tc.mediaType, parseErr)
				}
			}
			msg := base
			msg.Images = []InlineImage{{
				ContentID: "card.1@linger",
				Filename:  "card.png",
				MediaType: tc.mediaType,
				Bytes:     []byte("img"),
			}}
			if _, err := BuildGmailDraftRaw(msg); !errors.Is(err, ErrInvalid) {
				t.Fatalf("image MediaType %q: got err=%v, want ErrInvalid", tc.mediaType, err)
			}
		})
	}

	rejectedAttachmentMediaTypes := []struct {
		name              string
		mediaType         string
		mustParseByStdlib bool
		mustBeRawASCII    bool
	}{
		{name: "crlf injection", mediaType: "text/csv\r\nX-Injected: yes"},
		{name: "lf injection", mediaType: "text/csv\nX-Injected: yes"},
		{name: "cr injection", mediaType: "text/csv\rX-Injected: yes"},
		{name: "nul byte", mediaType: "text/csv\x00"},
		{name: "soh control byte", mediaType: "text/csv; charset=\"utf-8\x01\""},
		{name: "esc control byte", mediaType: "text/csv; charset=\"utf-8\x1b\""},
		{name: "del control byte", mediaType: "text/csv; charset=\"utf-8\x7f\""},
		{name: "tab control byte", mediaType: "text/csv;\tcharset=utf-8"},
		{name: "missing subtype token", mediaType: "not-a-type"},
		{name: "empty subtype", mediaType: "text/"},
		{name: "empty media type", mediaType: ""},
		{name: "malformed parameter", mediaType: "text/csv; bad"},
		{name: "crlf in parameter", mediaType: "text/csv; charset=utf-8\r\nX-Injected: yes"},
		{name: "rfc2231 crlf in charset", mediaType: "text/csv; charset*=utf-8''utf-8%0d%0aX-Injected%3A%20yes", mustParseByStdlib: true, mustBeRawASCII: true},
		{name: "rfc2231 crlf in name", mediaType: "text/csv; name*=utf-8''evil%0d%0aX-Injected%3A%20yes", mustParseByStdlib: true, mustBeRawASCII: true},
		{name: "rfc2231 nul in charset", mediaType: "text/csv; charset*=utf-8''utf-8%00", mustParseByStdlib: true, mustBeRawASCII: true},
		{name: "rfc2231 soh in charset", mediaType: "text/csv; charset*=utf-8''utf-8%01", mustParseByStdlib: true, mustBeRawASCII: true},
		{name: "rfc2231 esc in charset", mediaType: "text/csv; charset*=utf-8''utf-8%1b", mustParseByStdlib: true, mustBeRawASCII: true},
		{name: "rfc2231 del in charset", mediaType: "text/csv; charset*=utf-8''utf-8%7f", mustParseByStdlib: true, mustBeRawASCII: true},
		{name: "rfc2231 tab in charset", mediaType: "text/csv; charset*=utf-8''utf-8%09", mustParseByStdlib: true, mustBeRawASCII: true},
		{name: "format empty key continuation", mediaType: "text/csv; *0=abc", mustParseByStdlib: true, mustBeRawASCII: true},
		{name: "format empty key rfc2231", mediaType: "text/csv; *=utf-8''abc", mustParseByStdlib: true, mustBeRawASCII: true},
	}
	for _, tc := range rejectedAttachmentMediaTypes {
		t.Run("attachment/"+tc.name, func(t *testing.T) {
			if tc.mustBeRawASCII && containsASCIIControl(tc.mediaType) {
				t.Fatalf("fixture %q unexpectedly contains raw ASCII control byte", tc.mediaType)
			}
			if tc.mustParseByStdlib {
				if _, _, parseErr := mime.ParseMediaType(tc.mediaType); parseErr != nil {
					t.Fatalf("expected stdlib mime.ParseMediaType(%q) to succeed, got err=%v", tc.mediaType, parseErr)
				}
			}
			msg := base
			msg.Attachments = []MailAttachment{{
				Filename:  "report.csv",
				MediaType: tc.mediaType,
				Bytes:     []byte("a,b\n"),
			}}
			if _, err := BuildGmailDraftRaw(msg); !errors.Is(err, ErrInvalid) {
				t.Fatalf("attachment MediaType %q: got err=%v, want ErrInvalid", tc.mediaType, err)
			}
		})
	}

	headerControlCases := []struct {
		name   string
		mutate func(*GmailDraftMessage)
	}{
		{"image filename crlf", func(m *GmailDraftMessage) {
			m.Images = []InlineImage{{ContentID: "card.1@linger", Filename: "card.png\r\nX-Injected: yes", MediaType: "image/png", Bytes: []byte("img")}}
		}},
		{"image filename lf", func(m *GmailDraftMessage) {
			m.Images = []InlineImage{{ContentID: "card.1@linger", Filename: "card.png\nX-Injected: yes", MediaType: "image/png", Bytes: []byte("img")}}
		}},
		{"image filename nul", func(m *GmailDraftMessage) {
			m.Images = []InlineImage{{ContentID: "card.1@linger", Filename: "card.png\x00", MediaType: "image/png", Bytes: []byte("img")}}
		}},
		{"image filename soh", func(m *GmailDraftMessage) {
			m.Images = []InlineImage{{ContentID: "card.1@linger", Filename: "card\x01.png", MediaType: "image/png", Bytes: []byte("img")}}
		}},
		{"image filename esc", func(m *GmailDraftMessage) {
			m.Images = []InlineImage{{ContentID: "card.1@linger", Filename: "card\x1b.png", MediaType: "image/png", Bytes: []byte("img")}}
		}},
		{"image filename del", func(m *GmailDraftMessage) {
			m.Images = []InlineImage{{ContentID: "card.1@linger", Filename: "card\x7f.png", MediaType: "image/png", Bytes: []byte("img")}}
		}},
		{"image filename tab", func(m *GmailDraftMessage) {
			m.Images = []InlineImage{{ContentID: "card.1@linger", Filename: "card\t.png", MediaType: "image/png", Bytes: []byte("img")}}
		}},
		{"image content id nul", func(m *GmailDraftMessage) {
			m.Images = []InlineImage{{ContentID: "card.1\x00@linger", Filename: "card.png", MediaType: "image/png", Bytes: []byte("img")}}
		}},
		{"image content id tab", func(m *GmailDraftMessage) {
			m.Images = []InlineImage{{ContentID: "card.1\t@linger", Filename: "card.png", MediaType: "image/png", Bytes: []byte("img")}}
		}},
		{"image content id soh", func(m *GmailDraftMessage) {
			m.Images = []InlineImage{{ContentID: "card.1\x01@linger", Filename: "card.png", MediaType: "image/png", Bytes: []byte("img")}}
		}},
		{"image content id esc", func(m *GmailDraftMessage) {
			m.Images = []InlineImage{{ContentID: "card.1\x1b@linger", Filename: "card.png", MediaType: "image/png", Bytes: []byte("img")}}
		}},
		{"image content id del", func(m *GmailDraftMessage) {
			m.Images = []InlineImage{{ContentID: "card.1\x7f@linger", Filename: "card.png", MediaType: "image/png", Bytes: []byte("img")}}
		}},
		{"attachment filename nul", func(m *GmailDraftMessage) {
			m.Attachments = []MailAttachment{{Filename: "report.csv\x00", MediaType: "text/csv", Bytes: []byte("a")}}
		}},
		{"attachment filename soh", func(m *GmailDraftMessage) {
			m.Attachments = []MailAttachment{{Filename: "report\x01.csv", MediaType: "text/csv", Bytes: []byte("a")}}
		}},
		{"attachment filename esc", func(m *GmailDraftMessage) {
			m.Attachments = []MailAttachment{{Filename: "report\x1b.csv", MediaType: "text/csv", Bytes: []byte("a")}}
		}},
		{"attachment filename del", func(m *GmailDraftMessage) {
			m.Attachments = []MailAttachment{{Filename: "report\x7f.csv", MediaType: "text/csv", Bytes: []byte("a")}}
		}},
		{"attachment filename tab", func(m *GmailDraftMessage) {
			m.Attachments = []MailAttachment{{Filename: "report\t.csv", MediaType: "text/csv", Bytes: []byte("a")}}
		}},
		{"subject nul", func(m *GmailDraftMessage) {
			m.Subject = "Hi\x00"
		}},
		{"subject esc", func(m *GmailDraftMessage) {
			m.Subject = "Hi\x1b"
		}},
		{"subject del", func(m *GmailDraftMessage) {
			m.Subject = "Hi\x7f"
		}},
		{"subject trailing crlf", func(m *GmailDraftMessage) {
			m.Subject = "Hi\r\n"
		}},
		{"recipient crlf", func(m *GmailDraftMessage) {
			m.To = []string{"lisa@acme.example\r\nBcc: evil@acme.example"}
		}},
		{"recipient nul", func(m *GmailDraftMessage) {
			m.To = []string{"lisa@acme.example\x00"}
		}},
		{"recipient esc", func(m *GmailDraftMessage) {
			m.To = []string{"lisa@acme.example\x1b"}
		}},
	}
	for _, tc := range headerControlCases {
		t.Run("header/"+tc.name, func(t *testing.T) {
			msg := base
			tc.mutate(&msg)
			if _, err := BuildGmailDraftRaw(msg); !errors.Is(err, ErrInvalid) {
				t.Fatalf("%s: got err=%v, want ErrInvalid", tc.name, err)
			}
		})
	}
}

func TestFormatPartHeadersFailClosedOnEmptyFormatMediaType(t *testing.T) {
	// Prove that Go's mime.ParseMediaType accepts an empty continuation key
	// whose formatting returns "", and that BuildGmailDraftRaw fails closed.
	parsedType, parsedParams, err := mime.ParseMediaType("text/csv; *0=abc")
	if err != nil {
		t.Fatalf("expected stdlib ParseMediaType to accept continuation key fixture, got err=%v", err)
	}
	if got := mime.FormatMediaType(parsedType, parsedParams); got != "" {
		t.Fatalf("expected stdlib FormatMediaType to return empty string for empty param key, got %q", got)
	}
	if _, err := formatPartMediaType("text/csv; *0=abc", "report.csv", false); !errors.Is(err, ErrInvalid) {
		t.Fatalf("formatPartMediaType attachment empty-format case: got err=%v, want ErrInvalid", err)
	}
	if _, err := formatPartMediaType("image/png; *0=abc", "card.png", true); !errors.Is(err, ErrInvalid) {
		t.Fatalf("formatPartMediaType image empty-format case: got err=%v, want ErrInvalid", err)
	}
	if _, err := formatPartDisposition("bad;disposition", "report.csv"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("formatPartDisposition invalid token: got err=%v, want ErrInvalid", err)
	}
	if _, err := formatPartDisposition("", "report.csv"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("formatPartDisposition empty disposition: got err=%v, want ErrInvalid", err)
	}
}
