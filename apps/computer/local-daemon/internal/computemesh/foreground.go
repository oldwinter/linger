package computemesh

import "strings"

// heavyGPUAppTokens lists lowercase process/app name substrings associated with
// games, 3D engines, and heavy GPU creative suites that warrant faster Game-Mode
// yielding on shared unified-memory hosts.
var heavyGPUAppTokens = []string{
	"blender",
	"cinema 4d",
	"crossover",
	"cyberpunk",
	"davinci resolve",
	"dota",
	"elden ring",
	"epic games",
	"final cut",
	"game porting",
	"genshin",
	"houdini",
	"league of legends",
	"maya",
	"minecraft",
	"no man's sky",
	"obs studio",
	"resident evil",
	"roblox",
	"steam",
	"unity",
	"unreal",
	"valorant",
	"whisky",
	"world of warcraft",
	"baldur",
}

// heavyGPUBundlePrefixes lists bundle ID prefixes for known GPU-intensive apps.
var heavyGPUBundlePrefixes = []string{
	"com.valvesoftware.steam",
	"com.epicgames.",
	"org.blenderfoundation.blender",
	"com.blackmagic-design.davinciresolve",
	"com.apple.finalcut",
	"com.unity3d.",
	"com.blizzard.",
	"com.riotgames.",
	"com.codeweavers.crossover",
	"com.isaacmarovitz.whisky",
}

// ParseLSAppInfoFront extracts the display name and bundle identifier from the
// output of `/usr/bin/lsappinfo info -only name -only bundleID <asn>`.
func ParseLSAppInfoFront(raw string) (appName, bundleID string) {
	for _, rawLine := range strings.Split(raw, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		if appName == "" && strings.HasPrefix(line, `"`) {
			if end := strings.Index(line[1:], `"`); end > 0 {
				appName = strings.TrimSpace(line[1 : 1+end])
			}
		}
		if bundleID == "" {
			if idx := strings.Index(line, `bundleID="`); idx >= 0 {
				rest := line[idx+len(`bundleID="`):]
				if end := strings.IndexByte(rest, '"'); end > 0 {
					bundleID = strings.TrimSpace(rest[:end])
				}
			}
		}
	}
	return appName, bundleID
}

// IsHeavyGPUWorkloadApp reports whether a foreground application name or bundle
// identifier matches a known game, 3D rendering, or heavy GPU creative tool.
func IsHeavyGPUWorkloadApp(appName, bundleID string) bool {
	lowerBundle := strings.ToLower(strings.TrimSpace(bundleID))
	for _, prefix := range heavyGPUBundlePrefixes {
		if strings.HasPrefix(lowerBundle, prefix) {
			return true
		}
	}
	lowerName := strings.ToLower(strings.TrimSpace(appName))
	if lowerName == "" {
		return false
	}
	for _, token := range heavyGPUAppTokens {
		if strings.Contains(lowerName, token) {
			return true
		}
	}
	return false
}
