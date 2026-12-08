package library

import (
	"math"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

// drawTicketPerforation draws a subtle scalloped receipt perforation band along
// the top or bottom edge of a monthly Life Alchemy ticket stub.
func drawTicketPerforation(c *ui.Context, pal theme.AlchemyPalette, top bool) {
	ui.Box(c).FillWidth().Height(9).Draw(func(p *ui.Painter, r ui.Rect) {
		if r.W <= 0 || r.H <= 0 {
			return
		}
		p.Clip(r, 0, func() {
			p.Fill(r, pal.Paper, 0)
			// Outer top/bottom paper edge line, then punch semicircular bites into it.
			edgeY := r.Y
			if !top {
				edgeY = r.Y + r.H - 1
			}
			p.Fill(ui.Rect{X: r.X, Y: edgeY, W: r.W, H: 1}, pal.PaperEdge, 0)
			// Crisp hairlines on left/right edges joining the paper body seamlessly.
			p.Fill(ui.Rect{X: r.X, Y: r.Y, W: 1, H: r.H}, pal.PaperEdge, 0)
			p.Fill(ui.Rect{X: r.X + r.W - 1, Y: r.Y, W: 1, H: r.H}, pal.PaperEdge, 0)

			pitch := float32(15)
			rad := float32(4.4)
			count := int(r.W / pitch)
			if count < 4 {
				count = 4
			}
			step := (r.W - 16) / float32(count)
			cy := r.Y
			if !top {
				cy = r.Y + r.H
			}
			for i := 0; i <= count; i++ {
				cx := r.X + 8 + float32(i)*step
				notch := ui.Rect{X: cx - rad, Y: cy - rad, W: rad * 2, H: rad * 2}
				p.Fill(notch, pal.Backdrop, rad)
				p.Stroke(notch, pal.PaperEdge, rad, 1)
			}
		})
	})
}

// drawTicketTearLine draws the classic receipt dashed tear line flanked by
// twin clipped semicircular side punches.
func drawTicketTearLine(c *ui.Context, pal theme.AlchemyPalette) {
	ui.Box(c).FillWidth().Height(16).Draw(func(p *ui.Painter, r ui.Rect) {
		if r.W <= 0 || r.H <= 0 {
			return
		}
		p.Clip(r, 0, func() {
			midY := r.Y + r.H/2
			// Dashed horizontal perforation dashes.
			dashW := float32(5.5)
			gapW := float32(4.5)
			for x := r.X + 13; x < r.X+r.W-13; x += dashW + gapW {
				w := dashW
				if x+w > r.X+r.W-13 {
					w = r.X + r.W - 13 - x
				}
				p.Fill(ui.Rect{X: x, Y: midY - 0.5, W: w, H: 1}, pal.Rule, 0.5)
			}
			// Side semicircular ticket punches matching backdrop.
			punchR := float32(6.5)
			leftPunch := ui.Rect{X: r.X - punchR, Y: midY - punchR, W: punchR * 2, H: punchR * 2}
			rightPunch := ui.Rect{X: r.X + r.W - punchR, Y: midY - punchR, W: punchR * 2, H: punchR * 2}
			p.Fill(leftPunch, pal.Backdrop, punchR)
			p.Stroke(leftPunch, pal.PaperEdge, punchR, 1)
			p.Fill(rightPunch, pal.Backdrop, punchR)
			p.Stroke(rightPunch, pal.PaperEdge, punchR, 1)
		})
	})
}

// drawAlchemyStampEmblem draws a minimal woodcut-style circular postmark stamp
// matching Web's StampEmblem component across all 6 LifeTicketStampKind enums.
func drawAlchemyStampEmblem(c *ui.Context, pal theme.AlchemyPalette, kind api.LifeTicketStampKind, size float32) {
	ink := pal.StampColor(string(kind))
	tint := ink.Alpha(0.08)
	ui.Box(c).Size(size, size).Radius(size / 2).Shrink(0).Draw(func(p *ui.Painter, r ui.Rect) {
		cx := r.X + r.W/2
		cy := r.Y + r.H/2
		outerR := r.W * 0.47
		innerR := r.W * 0.38

		// Soft woodcut ink wash + crisp double postmark ring.
		p.Fill(ui.Rect{X: cx - outerR, Y: cy - outerR, W: outerR * 2, H: outerR * 2}, tint, outerR)
		p.Stroke(ui.Rect{X: cx - innerR, Y: cy - innerR, W: innerR * 2, H: innerR * 2}, ink, innerR, 1.05)

		// Dotted/dashed outer postmark ring rendered deterministically with micro dots.
		dots := 22
		dotR := size * 0.021
		if dotR < 0.85 {
			dotR = 0.85
		}
		for i := 0; i < dots; i++ {
			ang := float64(i) * (2 * math.Pi / float64(dots))
			dx := cx + outerR*float32(math.Cos(ang))
			dy := cy + outerR*float32(math.Sin(ang))
			p.Fill(ui.Rect{X: dx - dotR, Y: dy - dotR, W: dotR * 2, H: dotR * 2}, ink, dotR)
		}

		// Centered geometric glyph scaled to size.
		sc := size / 56.0
		sw := float32(1.6) * sc
		if sw < 1.1 {
			sw = 1.1
		}
		paintStampGlyph(p, kind, cx, cy, sc, sw, ink)
	})
}

func paintStampGlyph(p *ui.Painter, kind api.LifeTicketStampKind, cx, cy, sc, sw float32, ink ui.Color) {
	switch api.NormalizeLifeTicketStampKind(kind) {
	case api.LifeTicketStampCompass:
		rad := 9.2 * sc
		p.Stroke(ui.Rect{X: cx - rad, Y: cy - rad, W: rad * 2, H: rad * 2}, ink, rad, sw)
		var diamond ui.Path
		diamond.MoveTo(cx, cy-6.8*sc)
		diamond.LineTo(cx+3.2*sc, cy)
		diamond.LineTo(cx, cy+6.8*sc)
		diamond.LineTo(cx-3.2*sc, cy)
		diamond.Close()
		p.FillPath(&diamond, ink.Alpha(0.26))
		p.StrokePath(&diamond, sw*0.9, ink)
		p.Fill(ui.Rect{X: cx - 1.4*sc, Y: cy - 1.4*sc, W: 2.8 * sc, H: 2.8 * sc}, ink, 1.4*sc)

	case api.LifeTicketStampLantern:
		// Top & bottom cap bars + rounded lantern globe + center rib + side glow ticks.
		p.Fill(ui.Rect{X: cx - 4.4*sc, Y: cy - 9.2*sc, W: 8.8 * sc, H: sw}, ink, sw/2)
		globe := ui.Rect{X: cx - 5.6*sc, Y: cy - 6.8*sc, W: 11.2 * sc, H: 13.6 * sc}
		p.Fill(globe, ink.Alpha(0.18), 4.6*sc)
		p.Stroke(globe, ink, 4.6*sc, sw)
		p.Fill(ui.Rect{X: cx - sw/2, Y: cy - 6.8*sc, W: sw, H: 13.6 * sc}, ink, 0)
		p.Fill(ui.Rect{X: cx - 3.8*sc, Y: cy + 8.0*sc, W: 7.6 * sc, H: sw}, ink, sw/2)
		p.Fill(ui.Rect{X: cx - 10.2*sc, Y: cy - sw/2, W: 2.4 * sc, H: sw}, ink, sw/2)
		p.Fill(ui.Rect{X: cx + 7.8*sc, Y: cy - sw/2, W: 2.4 * sc, H: sw}, ink, sw/2)

	case api.LifeTicketStampSprout:
		// Stem, ground line, and two opposing leaf polygons.
		p.Fill(ui.Rect{X: cx - sw/2, Y: cy - 3.5*sc, W: sw, H: 11.5 * sc}, ink, sw/2)
		p.Fill(ui.Rect{X: cx - 6.2*sc, Y: cy + 7.4*sc, W: 12.4 * sc, H: sw}, ink, sw/2)
		var leftLeaf ui.Path
		leftLeaf.MoveTo(cx, cy+1.0*sc)
		leftLeaf.LineTo(cx-6.5*sc, cy-1.5*sc)
		leftLeaf.LineTo(cx-8.0*sc, cy-6.2*sc)
		leftLeaf.LineTo(cx-2.5*sc, cy-5.2*sc)
		leftLeaf.Close()
		p.FillPath(&leftLeaf, ink.Alpha(0.24))
		p.StrokePath(&leftLeaf, sw*0.9, ink)
		var rightLeaf ui.Path
		rightLeaf.MoveTo(cx, cy-1.4*sc)
		rightLeaf.LineTo(cx+2.4*sc, cy-6.4*sc)
		rightLeaf.LineTo(cx+7.8*sc, cy-7.8*sc)
		rightLeaf.LineTo(cx+6.2*sc, cy-2.6*sc)
		rightLeaf.Close()
		p.FillPath(&rightLeaf, ink.Alpha(0.24))
		p.StrokePath(&rightLeaf, sw*0.9, ink)

	case api.LifeTicketStampArchive:
		// Archival storage box with lid and center label pull.
		lid := ui.Rect{X: cx - 8.8*sc, Y: cy - 7.8*sc, W: 17.6 * sc, H: 4.5 * sc}
		body := ui.Rect{X: cx - 7.4*sc, Y: cy - 3.3*sc, W: 14.8 * sc, H: 11.2 * sc}
		p.Fill(lid, ink.Alpha(0.2), 1.4*sc)
		p.Stroke(lid, ink, 1.4*sc, sw)
		p.Stroke(body, ink, 1.8*sc, sw)
		p.Fill(ui.Rect{X: cx - 3.0*sc, Y: cy + 1.0*sc, W: 6.0 * sc, H: sw}, ink, sw/2)

	case api.LifeTicketStampSpark:
		// Crisp 4-point woodcut star + satellite glint dot.
		var star ui.Path
		star.MoveTo(cx, cy-9.8*sc)
		star.LineTo(cx+2.4*sc, cy-2.4*sc)
		star.LineTo(cx+9.8*sc, cy)
		star.LineTo(cx+2.4*sc, cy+2.4*sc)
		star.LineTo(cx, cy+9.8*sc)
		star.LineTo(cx-2.4*sc, cy+2.4*sc)
		star.LineTo(cx-9.8*sc, cy)
		star.LineTo(cx-2.4*sc, cy-2.4*sc)
		star.Close()
		p.FillPath(&star, ink.Alpha(0.26))
		p.StrokePath(&star, sw*0.95, ink)
		p.Fill(ui.Rect{X: cx + 6.4*sc, Y: cy - 8.2*sc, W: 2.3 * sc, H: 2.3 * sc}, ink, 1.15*sc)

	default: // paper
		var page ui.Path
		page.MoveTo(cx-6.6*sc, cy-8.6*sc)
		page.LineTo(cx+2.8*sc, cy-8.6*sc)
		page.LineTo(cx+6.8*sc, cy-4.6*sc)
		page.LineTo(cx+6.8*sc, cy+8.6*sc)
		page.LineTo(cx-6.6*sc, cy+8.6*sc)
		page.Close()
		p.FillPath(&page, ink.Alpha(0.16))
		p.StrokePath(&page, sw, ink)
		p.Fill(ui.Rect{X: cx - 3.6*sc, Y: cy - 0.8*sc, W: 7.4 * sc, H: sw * 0.9}, ink, sw/2)
		p.Fill(ui.Rect{X: cx - 3.6*sc, Y: cy + 3.0*sc, W: 5.4 * sc, H: sw * 0.9}, ink, sw/2)
	}
}
