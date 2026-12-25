package skill

import (
	"regexp"
	"strings"
)

// Match credential basenames and key extensions so reference titles like
// auth-and-config.md remain valid. Keep in sync with Web's package-files.ts.
var credentialName = regexp.MustCompile(`(?i)^(id_(rsa|ed25519|ecdsa|dsa)|credentials?|secrets?|passwords?|tokens?|private[-_ ]?key|api[-_ ]?key|client[-_ ]?secret|netrc|npmrc)(\.|$)`)
var keyExtension = regexp.MustCompile(`(?i)\.(key|pem|p12|pfx|jks|keystore|kdbx|ppk)(\.|$)`)

// The package format permits numeric directory labels such as "1:/notes.md".
var numericDirectory = regexp.MustCompile(`^[0-9]+:$`)

// SafeSkillFilePath applies the ZIP admission policy to historical file reads and restores.
func SafeSkillFilePath(name string) bool {
	return ValidatePackageFilePath(name) && safePackageName(name, false)
}

func safePackageName(name string, directory bool) bool {
	if strings.Contains(name, "..") {
		return false
	}
	parts := strings.Split(name, "/")
	for i, part := range parts {
		isDir := directory || i < len(parts)-1
		if strings.Contains(part, ":") && !(isDir && numericDirectory.MatchString(part)) {
			return false
		}
		if strings.HasPrefix(part, ".") || strings.TrimSpace(part) != part || strings.HasSuffix(part, ".") {
			return false
		}
	}
	base := parts[len(parts)-1]
	return directory || (!credentialName.MatchString(base) && !keyExtension.MatchString(base))
}
