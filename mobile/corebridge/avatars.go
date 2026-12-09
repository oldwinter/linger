package corebridge

import (
	"regexp"
	"strings"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// CanonicalAgentAvatarKeys mirrors the 24 curated Town mascot characters in
// canonical gallery order from apps/web/src/features/rooms/members/agent-avatar.ts
// and apps/teamhub/internal/studio/projection.go so fallback avatars match across
// Web, Desktop, TeamHub, Android, and iOS.
var CanonicalAgentAvatarKeys = []string{
	"figure:panther:3B6969",
	"figure:pelican:3D618B",
	"figure:chameleon:AC5E4F",
	"figure:dandelion:5A7D7B",
	"figure:hermit_crab:BA8C3E",
	"figure:polar_bear:BA4734",
	"figure:giraffe:4E6488",
	"figure:fox:356B70",
	"figure:stingray:35558A",
	"figure:kiwi:415E4A",
	"figure:lavender:576C88",
	"figure:moose:3C5C44",
	"figure:axolotl:4B6188",
	"figure:crane:744C3B",
	"figure:narwhal:317277",
	"figure:cotton_boll:69898C",
	"figure:octopus:7C4B56",
	"figure:pitcher_plant:8B4543",
	"figure:zebra:D2A356",
	"figure:whale:216A7A",
	"figure:broccoli:A6483D",
	"figure:meerkat:4D747B",
	"figure:starfish:3A629A",
	"figure:frog:4A644E",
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
	Drawable string `json:"drawable"` // Android res/drawable-nodpi resource stem ("avatar_<figure>")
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
// using the unsigned 32-bit hash*31 loop shared with agent-avatar.ts and TeamHub.
func AvatarKeyFromSeed(seed string) string {
	var hash uint32
	for _, r := range seed {
		hash = hash*31 + uint32(r)
	}
	return CanonicalAgentAvatarKeys[int(hash%uint32(len(CanonicalAgentAvatarKeys)))]
}

// ResolveAgentAvatar returns the resolved appearance for an agent actor, preferring
// a valid configuredKey before hashing actorID (or displayName / "agent").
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
		key = AvatarKeyFromSeed(seed)
	}
	return parseResolvedAvatar(key, strings.TrimSpace(imageURL), seed)
}

func parseResolvedAvatar(key, imageURL, fallbackSeed string) ResolvedAvatar {
	parts := strings.Split(key, ":")
	if len(parts) == 2 && parts[0] == "image" && hexColorRegexp.MatchString(parts[1]) {
		fallbackFigure := "panther"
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
