package api

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

// MaxAttachmentDownloadBytes matches TeamHub's 512 MiB document limit.
const MaxAttachmentDownloadBytes = 512 << 20

// MaxAttachmentFilenameBytes bounds attachment filenames to POSIX NAME_MAX.
const MaxAttachmentFilenameBytes = 255

var (
	ErrInvalidAttachment   = errors.New("INVALID_ATTACHMENT")
	ErrAttachmentRange     = errors.New("RANGE_NOT_SATISFIABLE")
	ErrAttachmentIntegrity = errors.New("INTEGRITY_MISMATCH")
	ErrAttachmentForbidden = errors.New("FORBIDDEN")
	ErrAttachmentNotFound  = errors.New("NOT_FOUND")
	ErrAttachmentDownload  = errors.New("DOWNLOAD_FAILED")
)

// ValidateDownload checks the immutable identity before any cache or HTTP access.
func (a MessageAttachment) ValidateDownload() error {
	id, err := validatePathSegmentID("document_version_id", a.DocumentVersionID)
	if err != nil || id != a.DocumentVersionID || a.SizeBytes < 0 || a.SizeBytes > MaxAttachmentDownloadBytes || !a.Available ||
		len(a.SHA256) != 64 || strings.ToLower(a.SHA256) != a.SHA256 {
		return ErrInvalidAttachment
	}
	if _, err := hex.DecodeString(a.SHA256); err != nil {
		return ErrInvalidAttachment
	}
	if len(a.Filename) > MaxAttachmentFilenameBytes ||
		a.Filename == "." || a.Filename == ".." || strings.ContainsAny(a.Filename, "/\\") ||
		strings.IndexFunc(a.Filename, isUnsafeAttachmentFilenameRune) >= 0 {
		return ErrInvalidAttachment
	}
	return nil
}

func isUnsafeAttachmentFilenameRune(r rune) bool {
	return unicode.IsControl(r) || unicode.Is(unicode.Cf, r)
}

func isAttachmentFilenameTrimRune(r rune) bool {
	return unicode.IsSpace(r) || r == '.'
}

// SanitizeAttachmentFilename strips path separators, control characters, and
// Unicode Format/Bidi override characters (category Cf), and bounds the result
// to MaxAttachmentFilenameBytes UTF-8 bytes while preserving the extension.
func SanitizeAttachmentFilename(raw string) string {
	base := strings.ReplaceAll(raw, "\\", "/")
	if idx := strings.LastIndexByte(base, '/'); idx >= 0 {
		base = base[idx+1:]
	}
	var b strings.Builder
	b.Grow(min(len(base), MaxAttachmentFilenameBytes))
	for _, r := range base {
		if isUnsafeAttachmentFilenameRune(r) {
			continue
		}
		if strings.ContainsRune(`<>:"/|?*`, r) {
			b.WriteByte('_')
			continue
		}
		b.WriteRune(r)
	}
	cleaned := strings.TrimFunc(b.String(), isAttachmentFilenameTrimRune)
	if cleaned == "" {
		return "attachment"
	}
	if len(cleaned) <= MaxAttachmentFilenameBytes {
		return cleaned
	}
	ext := ""
	stem := cleaned
	if dot := strings.LastIndexByte(cleaned, '.'); dot > 0 {
		candidate := cleaned[dot:]
		if len(candidate) >= 2 && len(candidate) <= 32 && len(candidate) < MaxAttachmentFilenameBytes {
			ext = candidate
			stem = cleaned[:dot]
		}
	}
	maxStem := MaxAttachmentFilenameBytes - len(ext)
	var out strings.Builder
	out.Grow(MaxAttachmentFilenameBytes)
	for _, r := range stem {
		rLen := utf8.RuneLen(r)
		if rLen < 0 || out.Len()+rLen > maxStem {
			break
		}
		out.WriteRune(r)
	}
	trimmedStem := strings.TrimRightFunc(out.String(), isAttachmentFilenameTrimRune)
	var res string
	if trimmedStem != "" {
		res = trimmedStem + ext
	} else {
		res = strings.TrimFunc(ext, isAttachmentFilenameTrimRune)
	}
	if res == "" || res == "." || res == ".." {
		return "attachment"
	}
	return res
}

// OpenAttachment returns the authenticated stream and its actual start offset.
// A full response to If-Range replaces the partial file. The caller closes the body.
func (c *Client) OpenAttachment(ctx context.Context, a MessageAttachment, offset int64) (io.ReadCloser, int64, error) {
	if a.ValidateDownload() != nil || offset < 0 || (offset > 0 && offset >= a.SizeBytes) {
		return nil, 0, ErrInvalidAttachment
	}
	path := "/v0/document-versions/" + url.PathEscape(a.DocumentVersionID) + "/content"
	endpoint, err := c.resolveRequestURL(path)
	if err != nil {
		return nil, 0, ErrInvalidAttachment
	}
	headers := map[string]string{"Accept": "*/*", "Accept-Encoding": "identity"}
	etag := `"` + a.SHA256 + `"`
	if offset > 0 {
		headers["Range"] = fmt.Sprintf("bytes=%d-", offset)
		headers["If-Range"] = etag
	}
	req, err := c.buildRequest(ctx, http.MethodGet, endpoint, nil, headers)
	if err != nil {
		return nil, 0, ErrInvalidAttachment
	}
	// Share the pinned streaming transport and redirect policy without the JSON timeout.
	resp, err := c.sseHTTP.Do(req)
	if relaytransport.IsPhoneRevokedError(err) {
		return nil, 0, fmt.Errorf("%w: %w", ErrUnauthorized, err)
	}
	if err != nil {
		return nil, 0, ErrAttachmentDownload
	}
	start, err := attachmentResponseStart(resp, offset, a.SizeBytes, etag)
	if err != nil {
		resp.Body.Close()
		return nil, 0, err
	}
	return resp.Body, start, nil
}

func attachmentResponseStart(resp *http.Response, offset, size int64, etag string) (int64, error) {
	h := resp.Header
	switch resp.StatusCode {
	case http.StatusUnauthorized:
		return 0, ErrUnauthorized
	case http.StatusForbidden:
		return 0, ErrAttachmentForbidden
	case http.StatusNotFound:
		// TeamHub also uses 404 when the caller lost access to the document.
		return 0, ErrAttachmentNotFound
	case http.StatusRequestedRangeNotSatisfiable:
		return 0, ErrAttachmentRange
	case http.StatusOK:
		offset = 0
		if len(h.Values("Content-Range")) != 0 {
			return 0, ErrAttachmentIntegrity
		}
	case http.StatusPartialContent:
		// The only request shape is an open-ended range through the last byte.
		want := fmt.Sprintf("bytes %d-%d/%d", offset, size-1, size)
		if offset == 0 || len(h.Values("Content-Range")) != 1 || h.Get("Content-Range") != want ||
			len(h.Values("Content-Length")) != 1 || len(h.Values("ETag")) > 1 ||
			(len(h.Values("ETag")) == 1 && h.Get("ETag") != etag) {
			return 0, ErrAttachmentIntegrity
		}
	default:
		return 0, ErrAttachmentDownload
	}
	// Relay carries the wire header but sets Response.ContentLength to -1.
	lengths := h.Values("Content-Length")
	if len(lengths) > 1 || len(lengths) == 1 && lengths[0] != strconv.FormatInt(size-offset, 10) ||
		resp.ContentLength >= 0 && resp.ContentLength != size-offset ||
		resp.Uncompressed || len(h.Values("Content-Encoding")) > 1 ||
		(h.Get("Content-Encoding") != "" && h.Get("Content-Encoding") != "identity") {
		return 0, ErrAttachmentIntegrity
	}
	return offset, nil
}
