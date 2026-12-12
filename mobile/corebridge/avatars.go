package corebridge

import (
	"regexp"
	"strings"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// CanonicalAgentAvatarKeys mirrors the 81 curated music characters (note, beat,
// band x 27, interleaved) in canonical gallery order from
// apps/web/src/features/rooms/members/agent-avatar.ts so fallback avatars match
// across Web, Desktop, TeamHub, Android, and iOS.
var CanonicalAgentAvatarKeys = []string{
	"figure:note_01:DA785A", "figure:beat_01:DA785A", "figure:band_01:DA785A",
	"figure:note_02:C5AFDC", "figure:beat_02:C5AFDC", "figure:band_02:C5AFDC",
	"figure:note_03:2B476F", "figure:beat_03:2B476F", "figure:band_03:5673B0",
	"figure:note_04:698470", "figure:beat_04:698470", "figure:band_04:698470",
	"figure:note_05:FAEAD7", "figure:beat_05:FAEAD7", "figure:band_05:FAEAD7",
	"figure:note_06:97A593", "figure:beat_06:6C86AF", "figure:band_06:6C86AF",
	"figure:note_07:5673B0", "figure:beat_07:5673B0", "figure:band_07:5673B0",
	"figure:note_08:393A45", "figure:beat_08:393A45", "figure:band_08:393A45",
	"figure:note_09:F8BA4F", "figure:beat_09:F8BA4F", "figure:band_09:F8BA4F",
	"figure:note_10:6C86AF", "figure:beat_10:6C86AF", "figure:band_10:FAEAD7",
	"figure:note_11:DA775A", "figure:beat_11:DA785A", "figure:band_11:DA785A",
	"figure:note_12:C5AFDC", "figure:beat_12:C5AFDC", "figure:band_12:C5AFDC",
	"figure:note_13:FAD183", "figure:beat_13:F8BA4F", "figure:band_13:F8BA4F",
	"figure:note_14:393A44", "figure:beat_14:5673B0", "figure:band_14:2B476F",
	"figure:note_15:C4AEDB", "figure:beat_15:C5AFDC", "figure:band_15:C5AFDC",
	"figure:note_16:6B8572", "figure:beat_16:97A593", "figure:band_16:97A593",
	"figure:note_17:6E89B1", "figure:beat_17:6C86AF", "figure:band_17:6C86AF",
	"figure:note_18:DC785B", "figure:beat_18:DA785A", "figure:band_18:DA785A",
	"figure:note_19:C4AEDB", "figure:beat_19:C5AFDC", "figure:band_19:C5AFDC",
	"figure:note_20:2C4870", "figure:beat_20:2B476F", "figure:band_20:5673B0",
	"figure:note_21:6A8571", "figure:beat_21:698470", "figure:band_21:698470",
	"figure:note_22:FBEBD7", "figure:beat_22:FAEAD7", "figure:band_22:FAEAD7",
	"figure:note_23:96A492", "figure:beat_23:97A593", "figure:band_23:DA785A",
	"figure:note_24:5573B1", "figure:beat_24:5673B0", "figure:band_24:6C86AF",
	"figure:note_25:C6AFDD", "figure:beat_25:2B476F", "figure:band_25:698470",
	"figure:note_26:373943", "figure:beat_26:DA785A", "figure:band_26:DA785A",
	"figure:note_27:F7BA50", "figure:beat_27:698470", "figure:band_27:5673B0",
}

// starterFigures mirrors STARTER_FIGURES in apps/web/src/features/rooms/members/agent-avatar.ts
// so derived avatars never duplicate the workspace starter agents.
var starterFigures = map[string]struct{}{
	"beat_27": {},
	"note_14": {},
}

// legacyAnimalAvatarMap upgrades retired 24 animal avatar figures on read using
// the exact CIELAB-matched music character and drawn background from
// apps/teamhub/migrations/00970_migrate_agent_avatars_to_music.sql.
var legacyAnimalAvatarMap = map[string]string{
	"panther":       "figure:band_04:698470",
	"pelican":       "figure:note_03:2B476F",
	"chameleon":     "figure:note_11:DA775A",
	"dandelion":     "figure:note_16:6B8572",
	"hermit_crab":   "figure:note_27:F7BA50",
	"polar_bear":    "figure:note_18:DC785B",
	"giraffe":       "figure:band_14:2B476F",
	"fox":           "figure:beat_27:698470",
	"stingray":      "figure:note_20:2C4870",
	"kiwi":          "figure:beat_04:698470",
	"lavender":      "figure:beat_06:6C86AF",
	"moose":         "figure:beat_21:698470",
	"axolotl":       "figure:beat_03:2B476F",
	"crane":         "figure:note_14:393A44",
	"narwhal":       "figure:band_25:698470",
	"cotton_boll":   "figure:note_21:6A8571",
	"octopus":       "figure:note_08:393A45",
	"pitcher_plant": "figure:beat_01:DA785A",
	"zebra":         "figure:note_13:FAD183",
	"whale":         "figure:band_06:6C86AF",
	"broccoli":      "figure:note_01:DA785A",
	"meerkat":       "figure:band_21:698470",
	"starfish":      "figure:band_03:5673B0",
	"frog":          "figure:note_04:698470",
}

var (
	knownFigures   map[string]string
	hexColorRegexp = regexp.MustCompile(`^[0-9a-fA-F]{6}$`)
)

func init() {
	knownFigures = make(map[string]string, len(CanonicalAgentAvatarKeys))
	for _, entry := range CanonicalAgentAvatarKeys {
		parts := strings.Split(entry, ":")
		if len(parts) == 3 {
			knownFigures[parts[1]] = strings.ToUpper(parts[2])
		}
	}
}

// ResolvedAvatar describes the concrete rendered avatar for an actor.
type ResolvedAvatar struct {
	Key      string `json:"key"`
	Kind     string `json:"kind"` // "figure" | "image"
	Figure   string `json:"figure"`
	Drawable string `json:"drawable"` // Android res/drawable resource stem ("avatar_<figure>")
	BgHex    string `json:"bg_hex"`   // "#RRGGBB"
	ImageURL string `json:"image_url,omitempty"`
}

// IsValidAgentAvatarKey reports whether key matches figure:<known>:RRGGBB or image:RRGGBB.
func IsValidAgentAvatarKey(key string) bool {
	trimmed := strings.TrimSpace(key)
	parts := strings.Split(trimmed, ":")
	switch len(parts) {
	case 2:
		return parts[0] == "image" && hexColorRegexp.MatchString(parts[1])
	case 3:
		if parts[0] != "figure" {
			return false
		}
		_, ok := knownFigures[parts[1]]
		return ok && hexColorRegexp.MatchString(parts[2])
	default:
		return false
	}
}

// AvatarKeyFromSeed maps an arbitrary seed string onto CanonicalAgentAvatarKeys
// using the unsigned 32-bit hash*31 loop shared with agent-avatar.ts, skipping
// starter figures so derived avatars never duplicate workspace starter agents.
func AvatarKeyFromSeed(seed string) string {
	var hash uint32
	for _, r := range seed {
		hash = hash*31 + uint32(r)
	}
	idx := int(hash % uint32(len(CanonicalAgentAvatarKeys)))
	for range CanonicalAgentAvatarKeys {
		entry := CanonicalAgentAvatarKeys[idx]
		if parts := strings.Split(entry, ":"); len(parts) == 3 {
			if _, isStarter := starterFigures[parts[1]]; !isStarter {
				return entry
			}
		}
		idx = (idx + 1) % len(CanonicalAgentAvatarKeys)
	}
	return CanonicalAgentAvatarKeys[0]
}

// upgradeLegacyAvatarKey maps retired animal avatar keys (figure:<animal>:<hex>
// or avatar_<animal>) onto their migrated music character and drawn background.
func upgradeLegacyAvatarKey(key string) (string, bool) {
	trimmed := strings.TrimSpace(key)
	if trimmed == "" {
		return "", false
	}
	parts := strings.Split(trimmed, ":")
	if len(parts) == 3 && parts[0] == "figure" && hexColorRegexp.MatchString(parts[2]) {
		if migrated, ok := legacyAnimalAvatarMap[parts[1]]; ok {
			return migrated, true
		}
	}
	if strings.HasPrefix(trimmed, "avatar_") {
		if migrated, ok := legacyAnimalAvatarMap[strings.TrimPrefix(trimmed, "avatar_")]; ok {
			return migrated, true
		}
	}
	return "", false
}

// ResolveAgentAvatar returns the resolved appearance for an agent actor, preferring
// a valid configuredKey (or read-time upgraded legacy animal key) before hashing
// actorID (or displayName / "agent").
func ResolveAgentAvatar(configuredKey, imageURL, actorID, displayName string) ResolvedAvatar {
	seed := strings.TrimSpace(actorID)
	if seed == "" {
		seed = strings.TrimSpace(displayName)
	}
	if seed == "" {
		seed = "agent"
	}
	key := strings.TrimSpace(configuredKey)
	if !IsValidAgentAvatarKey(key) {
		if migrated, ok := upgradeLegacyAvatarKey(key); ok {
			key = migrated
		} else {
			key = AvatarKeyFromSeed(seed)
		}
	}
	return parseResolvedAvatar(key, strings.TrimSpace(imageURL), seed)
}

func parseResolvedAvatar(key, imageURL, fallbackSeed string) ResolvedAvatar {
	parts := strings.Split(key, ":")
	if len(parts) == 2 && parts[0] == "image" && hexColorRegexp.MatchString(parts[1]) {
		fallbackFigure := "note_01"
		if seeded := strings.Split(AvatarKeyFromSeed(fallbackSeed), ":"); len(seeded) == 3 {
			if _, ok := knownFigures[seeded[1]]; ok {
				fallbackFigure = seeded[1]
			}
		}
		return ResolvedAvatar{
			Key:      "image:" + strings.ToUpper(parts[1]),
			Kind:     "image",
			Figure:   fallbackFigure,
			Drawable: "avatar_" + fallbackFigure,
			BgHex:    "#" + strings.ToUpper(parts[1]),
			ImageURL: imageURL,
		}
	}
	if len(parts) == 3 && parts[0] == "figure" {
		if _, ok := knownFigures[parts[1]]; ok && hexColorRegexp.MatchString(parts[2]) {
			upper := strings.ToUpper(parts[2])
			return ResolvedAvatar{
				Key:      "figure:" + parts[1] + ":" + upper,
				Kind:     "figure",
				Figure:   parts[1],
				Drawable: "avatar_" + parts[1],
				BgHex:    "#" + upper,
				ImageURL: imageURL,
			}
		}
	}
	fallback := AvatarKeyFromSeed(key)
	return parseResolvedAvatar(fallback, imageURL, fallbackSeed)
}

// BuildActorAvatarMap builds an actor_id -> ResolvedAvatar index by joining
// TenantAgent.AvatarKey / AvatarImageURL onto Actor IDs and computing deterministic
// hash*31 fallbacks for every agent Actor or ActorRef seen in rooms/messages.
func BuildActorAvatarMap(
	agents []api.TenantAgent,
	actors []api.Actor,
	rooms []api.RoomListItem,
	messages []api.Message,
) map[string]ResolvedAvatar {
	out := make(map[string]ResolvedAvatar, len(agents)+8)
	for _, ag := range agents {
		id := strings.TrimSpace(ag.Actor.ID)
		if id == "" {
			continue
		}
		cfgKey := ""
		if ag.AvatarKey != nil {
			cfgKey = *ag.AvatarKey
		}
		imgURL := ""
		if ag.AvatarImageURL != nil {
			imgURL = *ag.AvatarImageURL
		}
		out[id] = ResolveAgentAvatar(cfgKey, imgURL, id, ag.Actor.DisplayName)
	}
	ensureAgent := func(id, kind, name string) {
		id = strings.TrimSpace(id)
		if id == "" || strings.ToLower(strings.TrimSpace(kind)) != "agent" {
			return
		}
		if _, exists := out[id]; !exists {
			out[id] = ResolveAgentAvatar("", "", id, name)
		}
	}
	for _, a := range actors {
		ensureAgent(a.ID, a.Kind, a.DisplayName)
	}
	for _, r := range rooms {
		ensureAgent(r.CreatedBy.ID, r.CreatedBy.Kind, r.CreatedBy.DisplayName)
		if r.DirectPeer != nil {
			ensureAgent(r.DirectPeer.ID, r.DirectPeer.Kind, r.DirectPeer.DisplayName)
		}
		for _, m := range r.MemberPreview {
			ensureAgent(m.ID, m.Kind, m.DisplayName)
		}
	}
	for _, m := range messages {
		ensureAgent(m.Author.ID, m.Author.Kind, m.Author.DisplayName)
		for _, seg := range m.Segments {
			if seg.Actor != nil {
				ensureAgent(seg.Actor.ID, seg.Actor.Kind, seg.Actor.DisplayName)
			} else if strings.EqualFold(strings.TrimSpace(seg.TargetType), "agent") && strings.TrimSpace(seg.Target) != "" {
				ensureAgent(seg.Target, "agent", seg.Content)
			}
		}
	}
	return out
}
