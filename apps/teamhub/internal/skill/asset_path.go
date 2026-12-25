package skill

import (
	"regexp"
	"strings"
)

var sensitiveFile = regexp.MustCompile(`(?i)(^|[._ -])(env|key|pem|p12|pfx|jks|keystore|kdbx|ppk|id_(rsa|ed25519|ecdsa|dsa)|credentials?|secrets?|passwords?|tokens?|private[-_ ]?key|api[-_ ]?key|auth|netrc|npmrc|ssh|aws)([._ -]|$)`)

// SafeSkillFilePath is the boundary for publishing assets and reading or
// restoring historical files. Only exact index entries can be read.
func SafeSkillFilePath(name string) bool {
	if !ValidatePackageFilePath(name) || strings.Contains(name, ":") || strings.Contains(name, "..") {
		return false
	}
	for _, part := range strings.Split(name, "/") {
		if strings.HasPrefix(part, ".") || strings.TrimSpace(part) != part || strings.HasSuffix(part, ".") || sensitiveFile.MatchString(part) {
			return false
		}
	}
	return true
}
