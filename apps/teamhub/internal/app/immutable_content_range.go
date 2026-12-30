package app

import (
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"strconv"
	"strings"

	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
)

func (content immutableObjectContent) etag() string {
	if len(content.sha256) != sha256.Size*2 {
		return ""
	}
	if _, err := hex.DecodeString(content.sha256); err != nil {
		return ""
	}
	return `"` + strings.ToLower(content.sha256) + `"`
}

// If-None-Match uses weak comparison. Commas inside opaque tags are data.
func matchesIfNoneMatch(values []string, etag string) bool {
	for _, value := range values {
		quoted := false
		start := 0
		for i := 0; i <= len(value); i++ {
			if i < len(value) {
				if value[i] == '"' {
					quoted = !quoted
				}
				if value[i] != ',' || quoted {
					continue
				}
			}
			candidate := strings.Trim(value[start:i], " \t")
			if candidate == "*" || (etag != "" && strings.TrimPrefix(candidate, "W/") == etag) {
				return true
			}
			start = i + 1
		}
	}
	return false
}

type artifactByteRange struct {
	start int64
	end   int64
}

// A nil interval selects the full representation. Only a single bytes range
// is supported, so repeated fields and multipart requests never fan out.
func requestedArtifactRange(request *http.Request, content immutableObjectContent) (*artifactByteRange, error) {
	ranges := request.Header.Values("Range")
	if request.Method != http.MethodGet || len(ranges) != 1 {
		return nil, nil
	}
	// Versions have no Last-Modified validator. Only the exact strong tag can
	// authorize a resume, even when the range itself would be unsatisfiable.
	if values := request.Header.Values("If-Range"); len(values) > 0 {
		tag := content.etag()
		if len(values) != 1 || tag == "" || strings.Trim(values[0], " \t") != tag {
			return nil, nil
		}
	}
	return parseArtifactByteRange(strings.Trim(ranges[0], " \t"), content.sizeBytes)
}

func parseArtifactByteRange(header string, size int64) (*artifactByteRange, error) {
	unit, value, found := strings.Cut(header, "=")
	if !found || !strings.EqualFold(unit, "bytes") || strings.Contains(value, ",") {
		return nil, nil
	}
	first, last, found := strings.Cut(value, "-")
	if !found || size <= 0 {
		return nil, artifactstore.ErrInvalidRange
	}
	if first == "" {
		suffix, err := strconv.ParseUint(last, 10, 63)
		if err != nil || suffix == 0 {
			return nil, artifactstore.ErrInvalidRange
		}
		return &artifactByteRange{start: max(0, size-int64(suffix)), end: size - 1}, nil
	}
	start, err := strconv.ParseUint(first, 10, 63)
	if err != nil || int64(start) >= size {
		return nil, artifactstore.ErrInvalidRange
	}
	end := size - 1
	if last != "" {
		parsed, err := strconv.ParseUint(last, 10, 63)
		if err != nil || parsed < start {
			return nil, artifactstore.ErrInvalidRange
		}
		end = min(int64(parsed), end)
	}
	return &artifactByteRange{start: int64(start), end: end}, nil
}
