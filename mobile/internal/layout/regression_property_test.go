package layout

import (
	"testing"

	"pgregory.net/rapid"
)

// Covers commit: 135ec3ba9
// Bug class:
// - foldable-layout-breakpoint-and-master-width-clamping

func drawDimension(t *rapid.T, name string) float32 {
	return rapid.OneOf(
		rapid.SampledFrom([]float32{-100, -1, 0, 320, 390, 466, 599.5, 600, 639.5, 640, 669, 720, 800, 839.5, 840, 951, 1024, 2560}),
		rapid.Float32Range(-50, 2000),
	).Draw(t, name)
}

func drawInset(t *rapid.T, name string) float32 {
	return rapid.OneOf(
		rapid.SampledFrom([]float32{-10, 0, 16, 44, 59, 80, 120, 400}),
		rapid.Float32Range(0, 160),
	).Draw(t, name)
}

func TestProperty_FoldableLayoutBreakpointsAndMasterWidthClamping_135ec3ba9(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		w1 := drawDimension(t, "w1")
		w2 := drawDimension(t, "w2")
		if w1 > w2 {
			w1, w2 = w2, w1
		}
		h := drawDimension(t, "h")
		safeTop := drawInset(t, "safeTop")
		safeRight := drawInset(t, "safeRight")
		safeBottom := drawInset(t, "safeBottom")
		safeLeft := drawInset(t, "safeLeft")

		m1 := Compute(w1, h, safeTop, safeRight, safeBottom, safeLeft)
		m2 := Compute(w2, h, safeTop, safeRight, safeBottom, safeLeft)

		// Monotonicity in width across breakpoints 600, 640, 840.
		if m1.Class > m2.Class {
			t.Fatalf("WindowClass not monotonic in width: w1=%v->%v w2=%v->%v", w1, m1.Class, w2, m2.Class)
		}
		if m1.UseNavRail && !m2.UseNavRail {
			t.Fatalf("UseNavRail not monotonic in width: w1=%v w2=%v", w1, w2)
		}
		if m1.UseSplitPane && !m2.UseSplitPane {
			t.Fatalf("UseSplitPane not monotonic in width: w1=%v w2=%v", w1, w2)
		}

		for _, m := range []Metrics{m1, m2} {
			// Exact breakpoint classification.
			switch {
			case m.Width >= ExpandedMinWidth:
				if m.Class != ClassExpanded || !m.UseNavRail || !m.UseSplitPane {
					t.Fatalf("expected Expanded+NavRail+SplitPane for w=%v, got %+v", m.Width, m)
				}
			case m.Width >= MediumMinWidth:
				wantSplit := m.Width >= SplitPaneMinWidth
				if m.Class != ClassMedium || !m.UseNavRail || m.UseSplitPane != wantSplit {
					t.Fatalf("expected Medium+NavRail+SplitPane(%v) for w=%v, got %+v", wantSplit, m.Width, m)
				}
			default:
				if m.Class != ClassCompact || m.UseNavRail || m.UseSplitPane {
					t.Fatalf("expected Compact without NavRail/SplitPane for w=%v, got %+v", m.Width, m)
				}
			}

			// GridColumns is always 1 or 2.
			if m.GridColumns != 1 && m.GridColumns != 2 {
				t.Fatalf("GridColumns=%d out of {1,2} for w=%v", m.GridColumns, m.Width)
			}

			// MasterWidth clamping and detail-pane starvation protection when UseSplitPane is true.
			if m.UseSplitPane {
				usable := m.Width - m.SafeLeft - m.SafeRight - m.RailWidth
				if m.MasterWidth > 324 {
					t.Fatalf("MasterWidth=%v exceeded 324 for %+v", m.MasterWidth, m)
				}
				if usable-300 < 220 {
					if m.MasterWidth < 240 {
						t.Fatalf("MasterWidth=%v < 240 when usable-300 (%v) < 220", m.MasterWidth, usable-300)
					}
				} else if m.MasterWidth < 220 {
					t.Fatalf("MasterWidth=%v < 220 for %+v", m.MasterWidth, m)
				}
				if usable >= 540 {
					detail := usable - m.MasterWidth
					if detail < 300-1e-3 {
						t.Fatalf("detail pane starved: usable=%v master=%v detail=%v (<300)", usable, m.MasterWidth, detail)
					}
				}
			} else if m.MasterWidth != 0 {
				t.Fatalf("MasterWidth=%v should be 0 when UseSplitPane is false", m.MasterWidth)
			}
		}
	})
}
