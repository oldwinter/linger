package agentpackage

import (
	"bytes"
	"path"
	"strings"
)

// allowedBinaryExtensions lists static asset extensions permitted as binary
// entries inside assets/avatar.* and skills/<name>/*. SVG is intentionally
// omitted because it is UTF-8 XML text and must remain subject to text
// validation and secret scanning.
var allowedBinaryExtensions = map[string]string{
	".png":   "image/png",
	".jpg":   "image/jpeg",
	".jpeg":  "image/jpeg",
	".webp":  "image/webp",
	".gif":   "image/gif",
	".pdf":   "application/pdf",
	".woff2": "font/woff2",
	".woff":  "font/woff",
	".ttf":   "font/ttf",
	".otf":   "font/otf",
	".ico":   "image/x-icon",
}

var allowedAvatarExtensions = map[string]string{
	".png":  "image/png",
	".jpg":  "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
}

func isAvatarAssetPath(normPath string) bool {
	rel := stripBundleAgentPrefix(normPath)
	if !strings.HasPrefix(rel, "assets/avatar.") || strings.Count(rel, "/") != 1 {
		return false
	}
	ext := strings.ToLower(path.Ext(rel))
	_, ok := allowedAvatarExtensions[ext]
	return ok
}

func isAllowedBinaryAssetPath(normPath string) bool {
	rel := stripBundleAgentPrefix(normPath)
	if isAvatarAssetPath(rel) {
		return true
	}
	if !strings.HasPrefix(rel, "skills/") {
		return false
	}
	ext := strings.ToLower(path.Ext(rel))
	_, ok := allowedBinaryExtensions[ext]
	return ok
}

func stripBundleAgentPrefix(normPath string) string {
	if !strings.HasPrefix(normPath, "agents/") {
		return normPath
	}
	rest := strings.TrimPrefix(normPath, "agents/")
	_, sub, ok := strings.Cut(rest, "/")
	if !ok {
		return normPath
	}
	return sub
}

func avatarMediaTypeForPath(normPath string) (string, bool) {
	ext := strings.ToLower(path.Ext(normPath))
	mt, ok := allowedAvatarExtensions[ext]
	return mt, ok
}

func avatarPathForMediaType(mediaType string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(mediaType)) {
	case "image/png":
		return "assets/avatar.png", true
	case "image/jpeg", "image/jpg":
		return "assets/avatar.jpg", true
	case "image/webp":
		return "assets/avatar.webp", true
	default:
		return "", false
	}
}

// isValidAllowedBinaryContent verifies that content starts with the exact magic
// signature required by filePath's extension so arbitrary executables or spoofed
// binary payloads cannot hide behind an allowed extension.
func isValidAllowedBinaryContent(filePath string, content []byte) bool {
	if len(content) == 0 {
		return false
	}
	ext := strings.ToLower(path.Ext(filePath))
	switch ext {
	case ".png":
		return len(content) >= 8 && bytes.Equal(content[:8], []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'})
	case ".jpg", ".jpeg":
		return len(content) >= 3 && content[0] == 0xff && content[1] == 0xd8 && content[2] == 0xff
	case ".webp":
		return len(content) >= 12 && bytes.Equal(content[:4], []byte("RIFF")) && bytes.Equal(content[8:12], []byte("WEBP"))
	case ".gif":
		return len(content) >= 6 && (bytes.Equal(content[:6], []byte("GIF87a")) || bytes.Equal(content[:6], []byte("GIF89a")))
	case ".pdf":
		return len(content) >= 5 && bytes.Equal(content[:5], []byte("%PDF-"))
	case ".woff2":
		return len(content) >= 4 && bytes.Equal(content[:4], []byte("wOF2"))
	case ".woff":
		return len(content) >= 4 && bytes.Equal(content[:4], []byte("wOFF"))
	case ".ttf":
		return len(content) >= 4 && (bytes.Equal(content[:4], []byte{0x00, 0x01, 0x00, 0x00}) || bytes.Equal(content[:4], []byte("true")))
	case ".otf":
		return len(content) >= 4 && bytes.Equal(content[:4], []byte("OTTO"))
	case ".ico":
		return len(content) >= 4 && bytes.Equal(content[:4], []byte{0x00, 0x00, 0x01, 0x00})
	default:
		return false
	}
}
