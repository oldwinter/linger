package app

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
)

type immutableContentMetadata struct {
	Filename, MediaType string
}

type immutableObjectContent struct {
	filename  string
	mediaType string
	objectKey string
	sha256    string
	sizeBytes int64
}

func (a *App) writeImmutableObjectContent(c *gin.Context, content immutableObjectContent) {
	// The Version service has already authorized this request, including HEAD.
	if matchesIfNoneMatch(c.Request.Header.Values("If-None-Match"), content.etag()) {
		a.writeImmutableObjectContentHeaders(c, content)
		c.Writer.Header().Del("Content-Length")
		c.Status(http.StatusNotModified)
		return
	}
	if err := a.streamImmutableContent(c, content, a.writeImmutableObjectContentHeaders); err != nil {
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, artifactstore.ErrNotFound) {
			a.writeUnifiedDocumentError(c, "open Document Version", document.ErrNotFound)
			return
		}
		a.writeUnifiedDocumentError(c, "open Document Version", document.ErrObjectStoreUnavailable)
	}
}

func (a *App) writeLatestObjectContent(c *gin.Context, content immutableObjectContent) {
	a.writeImmutableObjectContentWithHeaders(c, content, a.writeLatestObjectContentHeaders)
}

func (a *App) writeImmutableObjectContentWithHeaders(
	c *gin.Context,
	content immutableObjectContent,
	writeHeaders func(*gin.Context, immutableObjectContent),
) {
	err := a.streamImmutableContent(c, content, writeHeaders)
	a.writeArtifactOpenError(c, "open immutable object content", err)
}

// Only failures before committing response headers can be mapped to an HTTP error.
func (a *App) streamImmutableContent(
	c *gin.Context,
	content immutableObjectContent,
	writeHeaders func(*gin.Context, immutableObjectContent),
) error {
	if content.sizeBytes < 0 {
		return document.ErrObjectStoreUnavailable
	}
	interval, err := requestedArtifactRange(c.Request, content)
	if err != nil {
		writeHeaders(c, content)
		c.Header("Content-Range", fmt.Sprintf("bytes */%d", content.sizeBytes))
		c.Header("Content-Length", "0")
		c.Status(http.StatusRequestedRangeNotSatisfiable)
		return nil
	}
	ctx := c.Request.Context()
	file, err := a.openImmutableContent(ctx, content, interval)
	if err != nil {
		return err
	}
	defer file.Close()
	writeHeaders(c, content)
	status, length := http.StatusOK, content.sizeBytes
	if interval != nil {
		status = http.StatusPartialContent
		length = interval.end - interval.start + 1
		c.Header("Content-Range", fmt.Sprintf("bytes %d-%d/%d", interval.start, interval.end, content.sizeBytes))
	}
	c.Header("Content-Length", strconv.FormatInt(length, 10))
	c.Status(status)
	if c.Request.Method == http.MethodHead {
		return nil
	}
	if _, err := io.CopyN(c.Writer, file, length); err != nil && !errors.Is(err, context.Canceled) {
		a.log().Error("document.stream_failed", "status", status)
	}
	return nil
}

func (a *App) openImmutableContent(ctx context.Context, content immutableObjectContent, interval *artifactByteRange) (io.ReadCloser, error) {
	if a.artifacts == nil {
		return nil, document.ErrObjectStoreUnavailable
	}
	ranged, native := a.artifacts.(artifactstore.RangeObjectStore)
	var file io.ReadCloser
	var err error
	if interval != nil && native {
		file, err = ranged.OpenRange(ctx, content.objectKey, interval.start, interval.end-interval.start+1)
	} else {
		file, err = a.artifacts.Open(ctx, content.objectKey)
	}
	if err != nil {
		return nil, err
	}
	if err := a.checkImmutableObjectSize(ctx, file, content); err != nil {
		_ = file.Close()
		return nil, err
	}
	if interval != nil && !native && interval.start > 0 {
		if seeker, ok := file.(io.Seeker); ok {
			_, err = seeker.Seek(interval.start, io.SeekStart)
		} else {
			_, err = io.CopyN(io.Discard, file, interval.start)
		}
		if err != nil {
			_ = file.Close()
			return nil, err
		}
	}
	return file, nil
}

func (a *App) checkImmutableObjectSize(ctx context.Context, file io.ReadCloser, content immutableObjectContent) error {
	// Local Head computes a digest over every byte. Stat the same descriptor
	// that will serve the response, including when it is a bounded range.
	if local, ok := file.(fs.File); ok {
		info, err := local.Stat()
		if err != nil || info.Size() != content.sizeBytes {
			return document.ErrObjectStoreUnavailable
		}
		return nil
	}
	object, err := a.artifacts.Head(ctx, content.objectKey)
	if err != nil || object.Size != content.sizeBytes {
		return document.ErrObjectStoreUnavailable
	}
	return nil
}

func (a *App) writeArtifactOpenError(c *gin.Context, operation string, err error) bool {
	if errors.Is(err, io.EOF) || errors.Is(err, os.ErrNotExist) || errors.Is(err, artifactstore.ErrNotFound) || errors.Is(err, artifactstore.ErrInvalidObjectKey) || errors.Is(err, context.Canceled) {
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "document content was not found")
		return true
	}
	if err != nil {
		a.internalError(c, operation, document.ErrObjectStoreUnavailable)
		return true
	}
	return false
}

func (a *App) writeArtifactStorageError(c *gin.Context, err error) {
	if errors.Is(err, artifactstore.ErrTooLarge) {
		a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "document content exceeds the configured limit")
		return
	}
	a.internalError(c, "store document content", err)
}

func (a *App) writeImmutableObjectContentHeaders(c *gin.Context, content immutableObjectContent) {
	sendAsStored(c)
	c.Header("Accept-Ranges", "bytes")
	// Revalidate every use so logout or revoked access cannot be served from a shared browser cache.
	c.Header("Cache-Control", "private, no-cache")
	c.Header("ETag", content.etag())
	c.Header("Content-Type", content.mediaType)
	c.Header("Content-Disposition", immutableContentDisposition(immutableContentMetadata{
		Filename: content.filename, MediaType: content.mediaType,
	}))
	c.Header("Content-Security-Policy", "sandbox; default-src 'none'")
	c.Header("Content-Length", strconv.FormatInt(content.sizeBytes, 10))
	c.Header("X-Content-Type-Options", "nosniff")
}

func (a *App) writeLatestObjectContentHeaders(c *gin.Context, content immutableObjectContent) {
	a.writeImmutableObjectContentHeaders(c, content)
	c.Header("X-Content-SHA256", content.sha256)
	c.Header("Cache-Control", "private, no-store")
}

var inlineImmutableMediaTypes = map[string]map[string]struct{}{
	".aac":  {"audio/aac": {}},
	".flac": {"audio/flac": {}, "audio/x-flac": {}},
	".m4a":  {"audio/mp4": {}, "audio/x-m4a": {}},
	".m4v":  {"video/mp4": {}},
	".mov":  {"video/quicktime": {}},
	".mp3":  {"audio/mpeg": {}},
	".mp4":  {"video/mp4": {}},
	".oga":  {"audio/ogg": {}},
	".ogg":  {"audio/ogg": {}, "video/ogg": {}},
	".ogv":  {"video/ogg": {}},
	".opus": {"audio/ogg": {}},
	".wav":  {"audio/wav": {}, "audio/x-wav": {}},
	".webm": {"audio/webm": {}, "video/webm": {}},
}

func immutableContentDisposition(record immutableContentMetadata) string {
	disposition := "attachment"
	extension := strings.ToLower(path.Ext(record.Filename))
	mediaType, _, err := mime.ParseMediaType(record.MediaType)
	if err == nil {
		if allowed, ok := inlineImmutableMediaTypes[extension]; ok {
			if _, ok := allowed[strings.ToLower(mediaType)]; ok {
				disposition = "inline"
			}
		}
	}
	return formatContentDisposition(disposition, record.Filename)
}

func formatContentDisposition(disposition, filename string) string {
	formatted := mime.FormatMediaType(disposition, map[string]string{"filename": filename})
	if formatted == "" {
		return disposition
	}
	if extParam, ok := strings.CutPrefix(formatted, disposition+"; "); ok && strings.HasPrefix(extParam, "filename*=") {
		return fmt.Sprintf(`%s; filename=%q; %s`, disposition, asciiDispositionFallback(filename), extParam)
	}
	return formatted
}

func isPurePrintableASCII(value string) bool {
	for index := 0; index < len(value); index++ {
		if value[index] < 0x20 || value[index] > 0x7e {
			return false
		}
	}
	return true
}

func asciiDispositionFallback(filename string) string {
	ext := path.Ext(filename)
	if ext == "." || !isPurePrintableASCII(ext) || strings.ContainsAny(ext, `"/\; `) {
		ext = ""
	}
	stem := strings.TrimSuffix(filename, ext)
	var builder strings.Builder
	for index := 0; index < len(stem); index++ {
		b := stem[index]
		if b < 0x20 || b > 0x7e {
			continue
		}
		if b == '"' || b == '\\' || b == '/' || b == ';' {
			builder.WriteByte(' ')
			continue
		}
		builder.WriteByte(b)
	}
	cleanStem := strings.Trim(strings.Join(strings.Fields(builder.String()), " "), ". ")
	if cleanStem == "" {
		cleanStem = "document"
	}
	return cleanStem + ext
}
