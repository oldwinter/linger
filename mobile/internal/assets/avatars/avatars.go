// Package avatars embeds all 24 curated LingerX animal character avatars
// (.webp) and mirrors apps/web/src/features/rooms/members/agent-avatar.ts 1:1
// for native MyGo ui.Painter rendering without network fetches or single-letter
// fallback squares.
package avatars

import (
	"embed"
	"errors"
	"fmt"
	"hash/fnv"
	"math"
	"strings"
	"sync"

	"github.com/egoist/mygo/ui"
)

//go:embed webp/*.webp
var webpFS embed.FS

// ErrUnknownFigure is returned when Bitmap is called with a figure name that
// is not in the closed 24-figure canonical allowlist.
var ErrUnknownFigure = errors.New("avatars: unknown figure outside closed allowlist")

// Kind indicates whether an avatar key describes a built-in figure or a custom image.
type Kind string

const (
	KindFigure Kind = "figure"
	KindImage  Kind = "image"
)

// MotionFamily mirrors AgentAvatarMotion in apps/web/src/features/rooms/members/agent-avatar.ts.
type MotionFamily string

const (
	MotionBob     MotionFamily = "bob"
	MotionBreathe MotionFamily = "breathe"
	MotionFloat   MotionFamily = "float"
	MotionGlide   MotionFamily = "glide"
	MotionHop     MotionFamily = "hop"
	MotionProwl   MotionFamily = "prowl"
	MotionPulse   MotionFamily = "pulse"
	MotionStep    MotionFamily = "step"
	MotionSway    MotionFamily = "sway"
)

// Spec describes the resolved canonical visual specification of an agent avatar.
type Spec struct {
	Figure   string
	ColorHex string
	Color    ui.Color
	Motion   MotionFamily
	Kind     Kind
}

type figureDef struct {
	name      string
	hex       string // 6 uppercase hex digits without leading '#'
	motion    MotionFamily
	embedPath string // static literal path inside webpFS; never constructed from user input
}

type bitmapCacheEntry struct {
	once sync.Once
	bmp  *ui.Bitmap
	err  error
}

// canonicalFigures matches AGENT_FIGURES in apps/web/src/features/rooms/members/agent-avatar.ts
// in exact gallery order.
var canonicalFigures = []figureDef{
	{name: "panther", hex: "3B6969", motion: MotionProwl, embedPath: "webp/panther.webp"},
	{name: "pelican", hex: "3D618B", motion: MotionBob, embedPath: "webp/pelican.webp"},
	{name: "chameleon", hex: "AC5E4F", motion: MotionSway, embedPath: "webp/chameleon.webp"},
	{name: "dandelion", hex: "5A7D7B", motion: MotionSway, embedPath: "webp/dandelion.webp"},
	{name: "hermit_crab", hex: "BA8C3E", motion: MotionStep, embedPath: "webp/hermit_crab.webp"},
	{name: "polar_bear", hex: "BA4734", motion: MotionBreathe, embedPath: "webp/polar_bear.webp"},
	{name: "giraffe", hex: "4E6488", motion: MotionBob, embedPath: "webp/giraffe.webp"},
	{name: "fox", hex: "356B70", motion: MotionProwl, embedPath: "webp/fox.webp"},
	{name: "stingray", hex: "35558A", motion: MotionGlide, embedPath: "webp/stingray.webp"},
	{name: "kiwi", hex: "415E4A", motion: MotionBob, embedPath: "webp/kiwi.webp"},
	{name: "lavender", hex: "576C88", motion: MotionSway, embedPath: "webp/lavender.webp"},
	{name: "moose", hex: "3C5C44", motion: MotionProwl, embedPath: "webp/moose.webp"},
	{name: "axolotl", hex: "4B6188", motion: MotionFloat, embedPath: "webp/axolotl.webp"},
	{name: "crane", hex: "744C3B", motion: MotionSway, embedPath: "webp/crane.webp"},
	{name: "narwhal", hex: "317277", motion: MotionGlide, embedPath: "webp/narwhal.webp"},
	{name: "cotton_boll", hex: "69898C", motion: MotionSway, embedPath: "webp/cotton_boll.webp"},
	{name: "octopus", hex: "7C4B56", motion: MotionFloat, embedPath: "webp/octopus.webp"},
	{name: "pitcher_plant", hex: "8B4543", motion: MotionSway, embedPath: "webp/pitcher_plant.webp"},
	{name: "zebra", hex: "D2A356", motion: MotionBob, embedPath: "webp/zebra.webp"},
	{name: "whale", hex: "216A7A", motion: MotionGlide, embedPath: "webp/whale.webp"},
	{name: "broccoli", hex: "A6483D", motion: MotionSway, embedPath: "webp/broccoli.webp"},
	{name: "meerkat", hex: "4D747B", motion: MotionBob, embedPath: "webp/meerkat.webp"},
	{name: "starfish", hex: "3A629A", motion: MotionPulse, embedPath: "webp/starfish.webp"},
	{name: "frog", hex: "4A644E", motion: MotionHop, embedPath: "webp/frog.webp"},
}

var (
	figureAllowlist map[string]figureDef
	bitmapCache     map[string]*bitmapCacheEntry
)

func init() {
	figureAllowlist = make(map[string]figureDef, len(canonicalFigures))
	bitmapCache = make(map[string]*bitmapCacheEntry, len(canonicalFigures))
	for _, f := range canonicalFigures {
		figureAllowlist[f.name] = f
		bitmapCache[f.name] = &bitmapCacheEntry{}
	}
}

// Count returns the exact number of canonical embedded animal figures (24).
func Count() int {
	return len(canonicalFigures)
}

// IsFigure reports whether name is strictly inside the closed 24-figure allowlist.
func IsFigure(name string) bool {
	_, ok := figureAllowlist[name]
	return ok
}

// AllFigures returns a copy of all 24 canonical figure specifications in gallery order.
func AllFigures() []Spec {
	out := make([]Spec, len(canonicalFigures))
	for i, f := range canonicalFigures {
		hex := "#" + f.hex
		out[i] = Spec{
			Figure:   f.name,
			ColorHex: hex,
			Color:    ui.Hex(hex),
			Motion:   f.motion,
			Kind:     KindFigure,
		}
	}
	return out
}

// DefaultKeyForFigure returns the canonical `figure:<name>:RRGGBB` avatar key for figure,
// or an empty string if figure is not in the closed 24-figure allowlist.
func DefaultKeyForFigure(figure string) string {
	def, ok := figureAllowlist[figure]
	if !ok {
		return ""
	}
	return fmt.Sprintf("figure:%s:%s", def.name, def.hex)
}

// ParseKey resolves an Agent's avatar_key (`figure:<name>:RRGGBB` or `image:RRGGBB`)
// into a guaranteed canonical Spec from the closed 24-figure allowlist.
// Unknown, empty, or unsafe keys (including path traversal attempts) fall back
// deterministically via FNV-1a hash of seed so avatars never degrade to single-letter squares.
func ParseKey(avatarKey, seed string) Spec {
	trimmed := strings.TrimSpace(avatarKey)
	if trimmed != "" {
		parts := strings.Split(trimmed, ":")
		switch {
		case len(parts) == 3 && parts[0] == "figure":
			if def, ok := figureAllowlist[parts[1]]; ok && isHex6(parts[2]) {
				hex := "#" + strings.ToUpper(parts[2])
				return Spec{
					Figure:   def.name,
					ColorHex: hex,
					Color:    ui.Hex(hex),
					Motion:   def.motion,
					Kind:     KindFigure,
				}
			}
		case len(parts) == 2 && parts[0] == "image":
			if isHex6(parts[1]) {
				fallbackDef := pickFigureBySeed(seed, trimmed)
				hex := "#" + strings.ToUpper(parts[1])
				return Spec{
					Figure:   fallbackDef.name,
					ColorHex: hex,
					Color:    ui.Hex(hex),
					Motion:   fallbackDef.motion,
					Kind:     KindImage,
				}
			}
		}
	}
	def := pickFigureBySeed(seed, trimmed)
	hex := "#" + def.hex
	return Spec{
		Figure:   def.name,
		ColorHex: hex,
		Color:    ui.Hex(hex),
		Motion:   def.motion,
		Kind:     KindFigure,
	}
}

// Bitmap lazily decodes and caches the embedded WebP bitmap for a canonical figure.
// Any figure name outside the closed 24-figure allowlist is rejected with ErrUnknownFigure
// without ever reading or interpolating the input string into a file path.
func Bitmap(figure string) (*ui.Bitmap, error) {
	def, ok := figureAllowlist[figure]
	if !ok {
		return nil, fmt.Errorf("%w: %q", ErrUnknownFigure, figure)
	}
	entry := bitmapCache[def.name]
	entry.once.Do(func() {
		raw, err := webpFS.ReadFile(def.embedPath)
		if err != nil {
			entry.err = fmt.Errorf("avatars: read embedded %s: %w", def.name, err)
			return
		}
		bmp, err := ui.DecodeBitmap(raw)
		if err != nil {
			entry.err = fmt.Errorf("avatars: decode webp %s: %w", def.name, err)
			return
		}
		entry.bmp = bmp
	})
	return entry.bmp, entry.err
}

// PhaseOffset returns a deterministic animation phase in [0, 2*pi) derived from
// actorID so neighboring studio characters breathe and bob asynchronously.
func PhaseOffset(actorID string) float64 {
	h := fnv.New32a()
	_, _ = h.Write([]byte(strings.TrimSpace(actorID)))
	frac := float64(h.Sum32()%3600) / 3600.0
	return frac * 2 * math.Pi
}

func pickFigureBySeed(seed, fallback string) figureDef {
	key := strings.TrimSpace(seed)
	if key == "" {
		key = strings.TrimSpace(fallback)
	}
	if key == "" {
		key = "agent"
	}
	h := fnv.New32a()
	_, _ = h.Write([]byte(key))
	idx := int(h.Sum32() % uint32(len(canonicalFigures)))
	return canonicalFigures[idx]
}

func isHex6(s string) bool {
	if len(s) != 6 {
		return false
	}
	for i := 0; i < 6; i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}
