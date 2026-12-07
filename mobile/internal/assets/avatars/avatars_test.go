package avatars_test

import (
	"errors"
	"math"
	"sync"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/assets/avatars"
)

func TestAll24CanonicalFiguresEmbedAndDecode(t *testing.T) {
	all := avatars.AllFigures()
	if got := avatars.Count(); got != 24 {
		t.Fatalf("Count() = %d, want 24", got)
	}
	if len(all) != 24 {
		t.Fatalf("len(AllFigures()) = %d, want 24", len(all))
	}

	wantOrder := []struct {
		figure string
		hex    string
		motion avatars.MotionFamily
	}{
		{"panther", "#3B6969", avatars.MotionProwl},
		{"pelican", "#3D618B", avatars.MotionBob},
		{"chameleon", "#AC5E4F", avatars.MotionSway},
		{"dandelion", "#5A7D7B", avatars.MotionSway},
		{"hermit_crab", "#BA8C3E", avatars.MotionStep},
		{"polar_bear", "#BA4734", avatars.MotionBreathe},
		{"giraffe", "#4E6488", avatars.MotionBob},
		{"fox", "#356B70", avatars.MotionProwl},
		{"stingray", "#35558A", avatars.MotionGlide},
		{"kiwi", "#415E4A", avatars.MotionBob},
		{"lavender", "#576C88", avatars.MotionSway},
		{"moose", "#3C5C44", avatars.MotionProwl},
		{"axolotl", "#4B6188", avatars.MotionFloat},
		{"crane", "#744C3B", avatars.MotionSway},
		{"narwhal", "#317277", avatars.MotionGlide},
		{"cotton_boll", "#69898C", avatars.MotionSway},
		{"octopus", "#7C4B56", avatars.MotionFloat},
		{"pitcher_plant", "#8B4543", avatars.MotionSway},
		{"zebra", "#D2A356", avatars.MotionBob},
		{"whale", "#216A7A", avatars.MotionGlide},
		{"broccoli", "#A6483D", avatars.MotionSway},
		{"meerkat", "#4D747B", avatars.MotionBob},
		{"starfish", "#3A629A", avatars.MotionPulse},
		{"frog", "#4A644E", avatars.MotionHop},
	}

	for i, w := range wantOrder {
		got := all[i]
		if got.Figure != w.figure || got.ColorHex != w.hex || got.Motion != w.motion || got.Kind != avatars.KindFigure {
			t.Fatalf("figure[%d] = %+v, want %+v", i, got, w)
		}
		if !avatars.IsFigure(w.figure) {
			t.Fatalf("IsFigure(%q) = false, want true", w.figure)
		}
		bmp, err := avatars.Bitmap(w.figure)
		if err != nil {
			t.Fatalf("Bitmap(%q) error: %v", w.figure, err)
		}
		if bmp == nil {
			t.Fatalf("Bitmap(%q) returned nil bitmap", w.figure)
		}
		bw, bh := bmp.Size()
		if bw != avatars.AvatarBitmapSize || bh != avatars.AvatarBitmapSize {
			t.Fatalf("Bitmap(%q) size = %dx%d, want %dx%d", w.figure, bw, bh, avatars.AvatarBitmapSize, avatars.AvatarBitmapSize)
		}
		// Lazy sync.Once decode must return the exact same cached *ui.Bitmap pointer.
		bmp2, err := avatars.Bitmap(w.figure)
		if err != nil || bmp2 != bmp {
			t.Fatalf("Bitmap(%q) second call did not return cached bitmap (err=%v)", w.figure, err)
		}
	}
}

func TestBitmapConcurrentDecodeSafe(t *testing.T) {
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			all := avatars.AllFigures()
			fig := all[idx%len(all)].Figure
			bmp, err := avatars.Bitmap(fig)
			if err != nil || bmp == nil {
				t.Errorf("concurrent Bitmap(%q) failed: %v", fig, err)
			}
		}(i)
	}
	wg.Wait()
}

func TestParseKeyValidImageAndDeterministicFallback(t *testing.T) {
	// 1. Valid canonical figure key (case-insensitive hex normalized to uppercase).
	sp := avatars.ParseKey("figure:fox:356b70", "act_agent_1")
	if sp.Kind != avatars.KindFigure || sp.Figure != "fox" || sp.ColorHex != "#356B70" || sp.Motion != avatars.MotionProwl {
		t.Fatalf("ParseKey valid figure = %+v", sp)
	}

	// 2. Valid custom image key preserves ColorHex & KindImage while resolving a real animal fallback figure.
	imgSpec := avatars.ParseKey("image:a1b2c3", "act_agent_42")
	if imgSpec.Kind != avatars.KindImage || imgSpec.ColorHex != "#A1B2C3" || !avatars.IsFigure(imgSpec.Figure) {
		t.Fatalf("ParseKey valid image = %+v", imgSpec)
	}
	imgSpec2 := avatars.ParseKey("image:a1b2c3", "act_agent_42")
	if imgSpec != imgSpec2 {
		t.Fatalf("ParseKey image not deterministic: %+v vs %+v", imgSpec, imgSpec2)
	}

	// 3. Empty key falls back deterministically by seed to one of the 24 real figures.
	f1 := avatars.ParseKey("", "actor_scout")
	f2 := avatars.ParseKey("", "actor_scout")
	if f1 != f2 || !avatars.IsFigure(f1.Figure) || f1.Kind != avatars.KindFigure {
		t.Fatalf("ParseKey empty key fallback invalid: %+v vs %+v", f1, f2)
	}

	// 4. DefaultKeyForFigure round-trips cleanly.
	key := avatars.DefaultKeyForFigure("axolotl")
	if key != "figure:axolotl:4B6188" {
		t.Fatalf("DefaultKeyForFigure(axolotl) = %q", key)
	}
	if bad := avatars.DefaultKeyForFigure("../secret"); bad != "" {
		t.Fatalf("DefaultKeyForFigure traversal = %q, want empty", bad)
	}

	// 5. PhaseOffset is deterministic and within [0, 2*pi).
	p1 := avatars.PhaseOffset("act_agent_1")
	p2 := avatars.PhaseOffset("act_agent_1")
	if p1 != p2 || p1 < 0 || p1 >= 2*math.Pi {
		t.Fatalf("PhaseOffset invalid: %v vs %v", p1, p2)
	}
}

func TestClosed24FigureAllowlistRejectsTraversalAndArbitraryKeys(t *testing.T) {
	malicious := []string{
		"",
		"../secret",
		"fox/../../x",
		"../../etc/passwd",
		"webp/fox.webp",
		"fox.webp",
		"fox?v=1",
		"fox#hash",
		"fox\\bar",
		"FOX",
		"dragon",
		"figure:../secret:112233",
		"figure:fox/../../x:112233",
		"figure:fox?q=1:112233",
		"figure:fox#frag:112233",
		"figure:unknown:112233",
		"figure:fox:ZZZZZZ",
		"figure:fox:12345",
		"figure:fox:112233:extra",
		"image:12345",
		"image:../112233",
		"arbitrary string with spaces",
	}

	for _, bad := range malicious {
		if avatars.IsFigure(bad) {
			t.Errorf("IsFigure(%q) = true, want false", bad)
		}
		bmp, err := avatars.Bitmap(bad)
		if !errors.Is(err, avatars.ErrUnknownFigure) || bmp != nil {
			t.Errorf("Bitmap(%q) = (%v, %v), want (nil, ErrUnknownFigure)", bad, bmp, err)
		}
		spec := avatars.ParseKey(bad, "seed_actor_1")
		if !avatars.IsFigure(spec.Figure) {
			t.Errorf("ParseKey(%q) returned non-allowlisted figure %q", bad, spec.Figure)
		}
		if _, err := avatars.Bitmap(spec.Figure); err != nil {
			t.Errorf("Bitmap(ParseKey(%q).Figure=%q) failed: %v", bad, spec.Figure, err)
		}
	}
}
