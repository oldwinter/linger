package theme

import "github.com/egoist/mygo/ui"

// IconFunc draws a crisp 24x24-proportioned vector icon inside rect r using color.
type IconFunc func(p *ui.Painter, r ui.Rect, color ui.Color)

func iconStrokeWidth(r ui.Rect) float32 {
	w := r.W * 0.068
	if w < 1.3 {
		return 1.3
	}
	if w > 1.85 {
		return 1.85
	}
	return w
}

// IconBrandMark draws the flat matte LingerX carbon squircle, ceramic curve, and precision dot.
func IconBrandMark(p *ui.Painter, r ui.Rect, _ ui.Color) {
	rad := r.W * 0.26
	p.Fill(r, ui.Hex("#161618"), rad)
	p.Stroke(r, ui.RGBA(255, 255, 255, 0.12), rad, 1)

	// Sculpted porcelain L-curve matching mobile/resources/icon.png.
	var curve ui.Path
	x0 := r.X + r.W*0.23
	y0 := r.Y + r.H*0.23
	x1 := r.X + r.W*0.77
	y1 := r.Y + r.H*0.77
	topW := r.W * 0.14
	botH := r.H * 0.14
	cr := r.W * 0.06
	curve.MoveTo(x0, y0+cr).
		QuadTo(x0, y0, x0+cr, y0).
		LineTo(x0+topW, y0).
		QuadTo(x0+topW+r.W*0.04, y1-botH-r.H*0.04, x1, y1-botH).
		LineTo(x1, y1-cr).
		QuadTo(x1, y1, x1-cr, y1).
		LineTo(x0+cr, y1).
		QuadTo(x0, y1, x0, y1-cr).
		Close()
	p.FillPath(&curve, ui.Hex("#F2F2F4"))

	// Flat brushed-ceramic precision dot (no glossy gradient).
	orbD := r.W * 0.23
	orbX := r.X + r.W*0.58 - orbD/2
	orbY := r.Y + r.H*0.42 - orbD/2
	p.Fill(ui.Rect{X: orbX, Y: orbY, W: orbD, H: orbD}, ui.Hex("#A1A1AA"), orbD/2)
}

// IconRooms draws an editorial rounded chat bubble icon for the Rooms tab.
func IconRooms(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	box := ui.Rect{X: r.X + r.W*0.13, Y: r.Y + r.H*0.16, W: r.W * 0.74, H: r.H * 0.56}
	p.Stroke(box, color, r.W*0.20, sw)
	var tail ui.Path
	tail.Cap(ui.RoundCap).Join(ui.RoundJoin)
	tail.MoveTo(r.X+r.W*0.28, r.Y+r.H*0.72).
		LineTo(r.X+r.W*0.20, r.Y+r.H*0.86).
		LineTo(r.X+r.W*0.43, r.Y+r.H*0.72)
	p.StrokePath(&tail, sw, color)
}

// IconRoomsActive draws a duotone filled chat bubble icon for the active Rooms tab.
func IconRoomsActive(p *ui.Painter, r ui.Rect, color ui.Color) {
	box := ui.Rect{X: r.X + r.W*0.13, Y: r.Y + r.H*0.16, W: r.W * 0.74, H: r.H * 0.56}
	p.Fill(box, color.Alpha(0.16), r.W*0.20)
	IconRooms(p, r, color)
	sw := iconStrokeWidth(r)
	p.Line(r.X+r.W*0.30, r.Y+r.H*0.38, r.X+r.W*0.70, r.Y+r.H*0.38, sw*0.9, color)
	p.Line(r.X+r.W*0.30, r.Y+r.H*0.52, r.X+r.W*0.54, r.Y+r.H*0.52, sw*0.9, color)
}

// IconLive draws an activity pulse waveform icon for the Live tab.
func IconLive(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	var path ui.Path
	path.Cap(ui.RoundCap).Join(ui.RoundJoin)
	path.MoveTo(r.X+r.W*0.10, r.Y+r.H*0.52).
		LineTo(r.X+r.W*0.28, r.Y+r.H*0.52).
		LineTo(r.X+r.W*0.41, r.Y+r.H*0.20).
		LineTo(r.X+r.W*0.57, r.Y+r.H*0.80).
		LineTo(r.X+r.W*0.70, r.Y+r.H*0.44).
		LineTo(r.X+r.W*0.90, r.Y+r.H*0.44)
	p.StrokePath(&path, sw, color)
}

// IconLiveActive draws a highlighted pulse waveform with a crisp active beacon dot for the Live tab.
func IconLiveActive(p *ui.Painter, r ui.Rect, color ui.Color) {
	IconLive(p, r, color)
	dot := r.W * 0.18
	p.Fill(ui.Rect{X: r.X + r.W*0.82 - dot/2, Y: r.Y + r.H*0.24 - dot/2, W: dot, H: dot}, color, dot/2)
}

// IconWork draws a refined rounded checklist card icon for the Work tab.
func IconWork(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	frame := ui.Rect{X: r.X + r.W*0.16, Y: r.Y + r.H*0.14, W: r.W * 0.68, H: r.H * 0.72}
	p.Stroke(frame, color, r.W*0.16, sw)
	p.Line(r.X+r.W*0.32, r.Y+r.H*0.38, r.X+r.W*0.68, r.Y+r.H*0.38, sw, color)
	p.Line(r.X+r.W*0.32, r.Y+r.H*0.54, r.X+r.W*0.68, r.Y+r.H*0.54, sw, color)
	p.Line(r.X+r.W*0.32, r.Y+r.H*0.69, r.X+r.W*0.52, r.Y+r.H*0.69, sw, color)
}

// IconWorkActive draws a duotone filled checklist icon for the active Work tab.
func IconWorkActive(p *ui.Painter, r ui.Rect, color ui.Color) {
	frame := ui.Rect{X: r.X + r.W*0.16, Y: r.Y + r.H*0.14, W: r.W * 0.68, H: r.H * 0.72}
	p.Fill(frame, color.Alpha(0.16), r.W*0.16)
	IconWork(p, r, color)
}

// IconLibrary draws a layered book/folio icon for the Library tab.
func IconLibrary(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	p.Stroke(ui.Rect{X: r.X + r.W*0.16, Y: r.Y + r.H*0.16, W: r.W * 0.52, H: r.H * 0.68}, color, r.W*0.12, sw)
	var spine ui.Path
	spine.Cap(ui.RoundCap).Join(ui.RoundJoin)
	spine.MoveTo(r.X+r.W*0.76, r.Y+r.H*0.26).
		LineTo(r.X+r.W*0.84, r.Y+r.H*0.26).
		LineTo(r.X+r.W*0.84, r.Y+r.H*0.84).
		LineTo(r.X+r.W*0.32, r.Y+r.H*0.84)
	p.StrokePath(&spine, sw, color)
}

// IconLibraryActive draws a duotone filled folio icon for the active Library tab.
func IconLibraryActive(p *ui.Painter, r ui.Rect, color ui.Color) {
	p.Fill(ui.Rect{X: r.X + r.W*0.16, Y: r.Y + r.H*0.16, W: r.W * 0.52, H: r.H * 0.68}, color.Alpha(0.16), r.W*0.12)
	IconLibrary(p, r, color)
}

// IconMore draws a four-squircle control grid icon for the More & Connect tab.
func IconMore(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	s := r.W * 0.28
	gap := r.W * 0.14
	x0 := r.X + (r.W-2*s-gap)/2
	y0 := r.Y + (r.H-2*s-gap)/2
	rad := s * 0.34
	p.Stroke(ui.Rect{X: x0, Y: y0, W: s, H: s}, color, rad, sw)
	p.Stroke(ui.Rect{X: x0 + s + gap, Y: y0, W: s, H: s}, color, rad, sw)
	p.Stroke(ui.Rect{X: x0, Y: y0 + s + gap, W: s, H: s}, color, rad, sw)
	p.Stroke(ui.Rect{X: x0 + s + gap, Y: y0 + s + gap, W: s, H: s}, color, rad, sw)
}

// IconMoreActive draws a duotone four-squircle icon for the active More tab.
func IconMoreActive(p *ui.Painter, r ui.Rect, color ui.Color) {
	s := r.W * 0.28
	gap := r.W * 0.14
	x0 := r.X + (r.W-2*s-gap)/2
	y0 := r.Y + (r.H-2*s-gap)/2
	rad := s * 0.36
	p.Fill(ui.Rect{X: x0, Y: y0, W: s, H: s}, color.Alpha(0.22), rad)
	p.Fill(ui.Rect{X: x0, Y: y0 + s + gap, W: s, H: s}, color.Alpha(0.22), rad)
	p.Fill(ui.Rect{X: x0 + s + gap, Y: y0 + s + gap, W: s, H: s}, color.Alpha(0.22), rad)
	IconMore(p, r, color)
	p.Fill(ui.Rect{X: x0 + s + gap, Y: y0, W: s, H: s}, color, rad)
}

// IconIssueOpen draws Linear's crisp hollow todo status ring.
func IconIssueOpen(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	inset := r.W * 0.14
	ring := ui.Rect{X: r.X + inset, Y: r.Y + inset, W: r.W - 2*inset, H: r.H - 2*inset}
	p.Stroke(ring, color, ring.W/2, sw)
}

// IconIssueInProgress draws Linear's signature half-filled progress status ring.
func IconIssueInProgress(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	inset := r.W * 0.14
	ring := ui.Rect{X: r.X + inset, Y: r.Y + inset, W: r.W - 2*inset, H: r.H - 2*inset}
	p.Stroke(ring, color, ring.W/2, sw)
	inner := ring.W * 0.56
	cx := r.X + r.W/2
	cy := r.Y + r.H/2
	p.Fill(ui.Rect{X: cx - inner/2, Y: cy - inner/2, W: inner, H: inner}, color.Alpha(0.28), inner/2)
	p.Fill(ui.Rect{X: cx, Y: cy - inner/2, W: inner / 2, H: inner}, color, inner/4)
}

// IconIssueWaiting draws a crisp status ring with centered pause bars for waiting work items.
func IconIssueWaiting(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	inset := r.W * 0.14
	ring := ui.Rect{X: r.X + inset, Y: r.Y + inset, W: r.W - 2*inset, H: r.H - 2*inset}
	p.Stroke(ring, color, ring.W/2, sw)
	cx := r.X + r.W/2
	cy := r.Y + r.H/2
	barW := max(float32(1.3), ring.W*0.14)
	barH := ring.H * 0.42
	gap := ring.W * 0.14
	p.Fill(ui.Rect{X: cx - gap - barW/2, Y: cy - barH/2, W: barW, H: barH}, color, barW/2)
	p.Fill(ui.Rect{X: cx + gap - barW/2, Y: cy - barH/2, W: barW, H: barH}, color, barW/2)
}

func contrastGlyphColor(bg ui.Color) ui.Color {
	luma := 0.299*float64(bg.R) + 0.587*float64(bg.G) + 0.114*float64(bg.B)
	if luma > 165 {
		return ui.Hex("#0B0B0C")
	}
	return ui.Hex("#FFFFFF")
}

// IconIssueDone draws Linear's crisp filled check circle.
func IconIssueDone(p *ui.Painter, r ui.Rect, color ui.Color) {
	inset := r.W * 0.12
	circle := ui.Rect{X: r.X + inset, Y: r.Y + inset, W: r.W - 2*inset, H: r.H - 2*inset}
	p.Fill(circle, color, circle.W/2)
	sw := iconStrokeWidth(r) * 1.05
	var check ui.Path
	check.Cap(ui.RoundCap).Join(ui.RoundJoin)
	check.MoveTo(r.X+r.W*0.32, r.Y+r.H*0.52).
		LineTo(r.X+r.W*0.45, r.Y+r.H*0.65).
		LineTo(r.X+r.W*0.70, r.Y+r.H*0.37)
	p.StrokePath(&check, sw, contrastGlyphColor(color))
}

// IconIssueArchived draws Linear's muted canceled/archived slash ring.
func IconIssueArchived(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	inset := r.W * 0.14
	ring := ui.Rect{X: r.X + inset, Y: r.Y + inset, W: r.W - 2*inset, H: r.H - 2*inset}
	p.Stroke(ring, color, ring.W/2, sw)
	p.Line(r.X+r.W*0.33, r.Y+r.H*0.67, r.X+r.W*0.67, r.Y+r.H*0.33, sw, color)
}

// IconPriorityUrgent draws Linear's crisp rounded-square exclamation glyph.
func IconPriorityUrgent(p *ui.Painter, r ui.Rect, color ui.Color) {
	inset := r.W * 0.12
	box := ui.Rect{X: r.X + inset, Y: r.Y + inset, W: r.W - 2*inset, H: r.H - 2*inset}
	p.Fill(box, color, r.W*0.22)
	sw := iconStrokeWidth(r) * 1.15
	cx := r.X + r.W/2
	glyphCol := contrastGlyphColor(color)
	p.Line(cx, r.Y+r.H*0.30, cx, r.Y+r.H*0.54, sw, glyphCol)
	dot := sw * 1.05
	p.Fill(ui.Rect{X: cx - dot/2, Y: r.Y + r.H*0.65 - dot/2, W: dot, H: dot}, glyphCol, dot/2)
}

// IconPriorityBars draws Linear's iconic 3-bar signal strength priority glyph (level 1=low, 2=medium, 3=high).
func IconPriorityBars(level int) IconFunc {
	return func(p *ui.Painter, r ui.Rect, color ui.Color) {
		bw := r.W * 0.16
		gap := r.W * 0.11
		startX := r.X + (r.W-3*bw-2*gap)/2
		baseY := r.Y + r.H*0.82
		heights := [3]float32{r.H * 0.24, r.H * 0.44, r.H * 0.64}
		for i := range 3 {
			col := color.Alpha(0.25)
			if i < level {
				col = color
			}
			h := heights[i]
			p.Fill(ui.Rect{X: startX + float32(i)*(bw+gap), Y: baseY - h, W: bw, H: h}, col, bw*0.38)
		}
	}
}

// IconShield draws a TLS security shield icon.
func IconShield(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	var path ui.Path
	path.Cap(ui.RoundCap).Join(ui.RoundJoin)
	path.MoveTo(r.X+r.W*0.50, r.Y+r.H*0.10).
		LineTo(r.X+r.W*0.84, r.Y+r.H*0.24).
		LineTo(r.X+r.W*0.80, r.Y+r.H*0.58).
		LineTo(r.X+r.W*0.50, r.Y+r.H*0.90).
		LineTo(r.X+r.W*0.20, r.Y+r.H*0.58).
		LineTo(r.X+r.W*0.16, r.Y+r.H*0.24).
		Close()
	p.StrokePath(&path, sw, color)
}

// IconLock draws a padlock icon for biometric lock and TLS badges.
func IconLock(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	body := ui.Rect{X: r.X + r.W*0.20, Y: r.Y + r.H*0.46, W: r.W * 0.60, H: r.H * 0.42}
	p.Stroke(body, color, r.W*0.12, sw)
	var shackle ui.Path
	shackle.Cap(ui.RoundCap)
	shackle.MoveTo(r.X+r.W*0.32, r.Y+r.H*0.46).
		LineTo(r.X+r.W*0.32, r.Y+r.H*0.30).
		QuadTo(r.X+r.W*0.50, r.Y+r.H*0.12, r.X+r.W*0.68, r.Y+r.H*0.30).
		LineTo(r.X+r.W*0.68, r.Y+r.H*0.46)
	p.StrokePath(&shackle, sw, color)
}

// IconHost draws a desktop display + stand icon for Linger Desktop hosts.
func IconHost(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	p.Stroke(ui.Rect{X: r.X + r.W*0.12, Y: r.Y + r.H*0.18, W: r.W * 0.76, H: r.H * 0.50}, color, r.W*0.10, sw)
	p.Line(r.X+r.W*0.50, r.Y+r.H*0.68, r.X+r.W*0.50, r.Y+r.H*0.84, sw, color)
	p.Line(r.X+r.W*0.30, r.Y+r.H*0.84, r.X+r.W*0.70, r.Y+r.H*0.84, sw, color)
}

// IconRadar draws concentric wireless discovery arcs for LAN mDNS radar.
func IconRadar(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	cx := r.X + r.W*0.50
	cy := r.Y + r.H*0.50
	var c1, c2 ui.Path
	c1.Circle(cx, cy, r.W*0.38)
	c2.Circle(cx, cy, r.W*0.21)
	p.StrokePath(&c1, sw, color.Alpha(0.55))
	p.StrokePath(&c2, sw, color)
	dot := r.W * 0.14
	p.Fill(ui.Rect{X: cx - dot/2, Y: cy - dot/2, W: dot, H: dot}, color, dot/2)
}

// IconQR draws a stylized QR corner-finder icon.
func IconQR(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	s := r.W * 0.30
	p.Stroke(ui.Rect{X: r.X + r.W*0.14, Y: r.Y + r.H*0.14, W: s, H: s}, color, 2.5, sw)
	p.Stroke(ui.Rect{X: r.X + r.W*0.56, Y: r.Y + r.H*0.14, W: s, H: s}, color, 2.5, sw)
	p.Stroke(ui.Rect{X: r.X + r.W*0.14, Y: r.Y + r.H*0.56, W: s, H: s}, color, 2.5, sw)
	p.Fill(ui.Rect{X: r.X + r.W*0.58, Y: r.Y + r.H*0.58, W: r.W * 0.12, H: r.H * 0.12}, color, 1.5)
	p.Fill(ui.Rect{X: r.X + r.W*0.74, Y: r.Y + r.H*0.74, W: r.W * 0.12, H: r.H * 0.12}, color, 1.5)
}

// IconAlert draws an exclamation triangle icon.
func IconAlert(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	var tri ui.Path
	tri.Cap(ui.RoundCap).Join(ui.RoundJoin)
	tri.MoveTo(r.X+r.W*0.50, r.Y+r.H*0.14).
		LineTo(r.X+r.W*0.88, r.Y+r.H*0.84).
		LineTo(r.X+r.W*0.12, r.Y+r.H*0.84).
		Close()
	p.StrokePath(&tri, sw, color)
	p.Line(r.X+r.W*0.50, r.Y+r.H*0.40, r.X+r.W*0.50, r.Y+r.H*0.62, sw, color)
	d := r.W * 0.10
	p.Fill(ui.Rect{X: r.X + r.W*0.50 - d/2, Y: r.Y + r.H*0.70, W: d, H: d}, color, d/2)
}

// IconCheck draws a crisp checkmark.
func IconCheck(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	var path ui.Path
	path.Cap(ui.RoundCap).Join(ui.RoundJoin)
	path.MoveTo(r.X+r.W*0.18, r.Y+r.H*0.52).
		LineTo(r.X+r.W*0.42, r.Y+r.H*0.76).
		LineTo(r.X+r.W*0.84, r.Y+r.H*0.26)
	p.StrokePath(&path, sw, color)
}

// IconRefresh draws a circular reload icon.
func IconRefresh(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	var c ui.Path
	c.Circle(r.X+r.W*0.50, r.Y+r.H*0.50, r.W*0.33)
	p.StrokePath(&c, sw, color)
	var arrow ui.Path
	arrow.Cap(ui.RoundCap).Join(ui.RoundJoin)
	arrow.MoveTo(r.X+r.W*0.72, r.Y+r.H*0.18).
		LineTo(r.X+r.W*0.86, r.Y+r.H*0.33).
		LineTo(r.X+r.W*0.66, r.Y+r.H*0.39)
	p.StrokePath(&arrow, sw, color)
}

// IconBack draws a left-pointing chevron for top-bar back navigation.
func IconBack(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	var path ui.Path
	path.Cap(ui.RoundCap).Join(ui.RoundJoin)
	path.MoveTo(r.X+r.W*0.62, r.Y+r.H*0.20).
		LineTo(r.X+r.W*0.32, r.Y+r.H*0.50).
		LineTo(r.X+r.W*0.62, r.Y+r.H*0.80)
	p.StrokePath(&path, sw, color)
}

// IconChevronRight draws a subtle right disclosure chevron.
func IconChevronRight(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	var path ui.Path
	path.Cap(ui.RoundCap).Join(ui.RoundJoin)
	path.MoveTo(r.X+r.W*0.38, r.Y+r.H*0.24).
		LineTo(r.X+r.W*0.64, r.Y+r.H*0.50).
		LineTo(r.X+r.W*0.38, r.Y+r.H*0.76)
	p.StrokePath(&path, sw, color)
}

// IconPlus draws a crisp geometric plus mark.
func IconPlus(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	p.Line(r.X+r.W*0.50, r.Y+r.H*0.22, r.X+r.W*0.50, r.Y+r.H*0.78, sw, color)
	p.Line(r.X+r.W*0.22, r.Y+r.H*0.50, r.X+r.W*0.78, r.Y+r.H*0.50, sw, color)
}

// IconSparkle draws a refined four-point editorial sparkle for Catch-Up and AI highlights.
func IconSparkle(p *ui.Painter, r ui.Rect, color ui.Color) {
	cx := r.X + r.W*0.50
	cy := r.Y + r.H*0.50
	var star ui.Path
	star.MoveTo(cx, r.Y+r.H*0.14).
		QuadTo(cx, cy, r.X+r.W*0.86, cy).
		QuadTo(cx, cy, cx, r.Y+r.H*0.86).
		QuadTo(cx, cy, r.X+r.W*0.14, cy).
		QuadTo(cx, cy, cx, r.Y+r.H*0.14).
		Close()
	p.FillPath(&star, color)
}

// IconSend draws an upward arrow icon for the chat composer send action.
func IconSend(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	var arrow ui.Path
	arrow.Cap(ui.RoundCap).Join(ui.RoundJoin)
	arrow.MoveTo(r.X+r.W*0.26, r.Y+r.H*0.46).
		LineTo(r.X+r.W*0.50, r.Y+r.H*0.22).
		LineTo(r.X+r.W*0.74, r.Y+r.H*0.46)
	p.StrokePath(&arrow, sw, color)
	p.Line(r.X+r.W*0.50, r.Y+r.H*0.24, r.X+r.W*0.50, r.Y+r.H*0.78, sw, color)
}

// IconSliders draws a minimal 2-rail sliders icon for Room Inspector & Preferences.
func IconSliders(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	y1 := r.Y + r.H*0.34
	y2 := r.Y + r.H*0.66
	p.Line(r.X+r.W*0.16, y1, r.X+r.W*0.84, y1, sw, color)
	p.Line(r.X+r.W*0.16, y2, r.X+r.W*0.84, y2, sw, color)
	d := r.W * 0.18
	p.Fill(ui.Rect{X: r.X + r.W*0.36 - d/2, Y: y1 - d/2, W: d, H: d}, color, d/2)
	p.Fill(ui.Rect{X: r.X + r.W*0.64 - d/2, Y: y2 - d/2, W: d, H: d}, color, d/2)
}

// IconPin draws a subtle angled pin icon for pinned rooms.
func IconPin(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	var head ui.Path
	head.Circle(r.X+r.W*0.56, r.Y+r.H*0.38, r.W*0.20)
	p.FillPath(&head, color)
	p.Line(r.X+r.W*0.42, r.Y+r.H*0.52, r.X+r.W*0.20, r.Y+r.H*0.82, sw, color)
}

// IconRule draws a subtle compass/diamond rule icon.
func IconRule(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	var d ui.Path
	d.Cap(ui.RoundCap).Join(ui.RoundJoin)
	d.MoveTo(r.X+r.W*0.50, r.Y+r.H*0.14).
		LineTo(r.X+r.W*0.86, r.Y+r.H*0.50).
		LineTo(r.X+r.W*0.50, r.Y+r.H*0.86).
		LineTo(r.X+r.W*0.14, r.Y+r.H*0.50).
		Close()
	p.StrokePath(&d, sw, color)
	dot := r.W * 0.16
	p.Fill(ui.Rect{X: r.X + r.W*0.50 - dot/2, Y: r.Y + r.H*0.50 - dot/2, W: dot, H: dot}, color, dot/2)
}

// IconUser draws a minimal user silhouette icon for Profile.
func IconUser(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	var head ui.Path
	head.Circle(r.X+r.W*0.50, r.Y+r.H*0.33, r.W*0.18)
	p.StrokePath(&head, sw, color)
	var body ui.Path
	body.Cap(ui.RoundCap)
	body.MoveTo(r.X+r.W*0.20, r.Y+r.H*0.82).
		QuadTo(r.X+r.W*0.50, r.Y+r.H*0.54, r.X+r.W*0.80, r.Y+r.H*0.82)
	p.StrokePath(&body, sw, color)
}

// IconPlug draws a minimal connector link icon for Integrations.
func IconPlug(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	p.Stroke(ui.Rect{X: r.X + r.W*0.16, Y: r.Y + r.H*0.32, W: r.W * 0.42, H: r.H * 0.36}, color, r.W*0.18, sw)
	p.Stroke(ui.Rect{X: r.X + r.W*0.42, Y: r.Y + r.H*0.32, W: r.W * 0.42, H: r.H * 0.36}, color, r.W*0.18, sw)
}

// IconTerminal draws a crisp rounded command-prompt (>_) icon for herdr-core Terminals.
func IconTerminal(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	frame := ui.Rect{X: r.X + r.W*0.12, Y: r.Y + r.H*0.18, W: r.W * 0.76, H: r.H * 0.64}
	p.Stroke(frame, color, r.W*0.16, sw)
	var prompt ui.Path
	prompt.Cap(ui.RoundCap).Join(ui.RoundJoin)
	prompt.MoveTo(r.X+r.W*0.28, r.Y+r.H*0.38).
		LineTo(r.X+r.W*0.44, r.Y+r.H*0.50).
		LineTo(r.X+r.W*0.28, r.Y+r.H*0.62)
	p.StrokePath(&prompt, sw, color)
	p.Line(r.X+r.W*0.52, r.Y+r.H*0.62, r.X+r.W*0.72, r.Y+r.H*0.62, sw, color)
}

// IconMic draws a crisp condenser microphone icon for live voice capture and streaming.
func IconMic(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	capW := r.W * 0.30
	capH := r.H * 0.44
	capsule := ui.Rect{X: r.X + (r.W-capW)/2, Y: r.Y + r.H*0.12, W: capW, H: capH}
	p.Stroke(capsule, color, capW/2, sw)
	var cradle ui.Path
	cradle.Cap(ui.RoundCap)
	cradle.MoveTo(r.X+r.W*0.24, r.Y+r.H*0.48).
		QuadTo(r.X+r.W*0.24, r.Y+r.H*0.72, r.X+r.W*0.50, r.Y+r.H*0.72).
		QuadTo(r.X+r.W*0.76, r.Y+r.H*0.72, r.X+r.W*0.76, r.Y+r.H*0.48)
	p.StrokePath(&cradle, sw, color)
	p.Line(r.X+r.W*0.50, r.Y+r.H*0.72, r.X+r.W*0.50, r.Y+r.H*0.86, sw, color)
	p.Line(r.X+r.W*0.34, r.Y+r.H*0.86, r.X+r.W*0.66, r.Y+r.H*0.86, sw, color)
}

// IconMicOff draws a muted microphone icon with a diagonal slash.
func IconMicOff(p *ui.Painter, r ui.Rect, color ui.Color) {
	IconMic(p, r, color.Alpha(0.65))
	sw := iconStrokeWidth(r)
	p.Line(r.X+r.W*0.18, r.Y+r.H*0.18, r.X+r.W*0.82, r.Y+r.H*0.82, sw*1.1, color)
}

// IconSpeaker draws a speaker cone with sound waves for remote voice playback.
func IconSpeaker(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	var cone ui.Path
	cone.Cap(ui.RoundCap).Join(ui.RoundJoin)
	cone.MoveTo(r.X+r.W*0.16, r.Y+r.H*0.40).
		LineTo(r.X+r.W*0.32, r.Y+r.H*0.40).
		LineTo(r.X+r.W*0.54, r.Y+r.H*0.22).
		LineTo(r.X+r.W*0.54, r.Y+r.H*0.78).
		LineTo(r.X+r.W*0.32, r.Y+r.H*0.60).
		LineTo(r.X+r.W*0.16, r.Y+r.H*0.60).
		Close()
	p.StrokePath(&cone, sw, color)
	var wave1, wave2 ui.Path
	wave1.Cap(ui.RoundCap)
	wave1.MoveTo(r.X+r.W*0.67, r.Y+r.H*0.36).QuadTo(r.X+r.W*0.76, r.Y+r.H*0.50, r.X+r.W*0.67, r.Y+r.H*0.64)
	p.StrokePath(&wave1, sw, color)
	wave2.Cap(ui.RoundCap)
	wave2.MoveTo(r.X+r.W*0.78, r.Y+r.H*0.26).QuadTo(r.X+r.W*0.91, r.Y+r.H*0.50, r.X+r.W*0.78, r.Y+r.H*0.74)
	p.StrokePath(&wave2, sw, color)
}

// IconSpeakerOff draws a silenced speaker icon with a diagonal slash.
func IconSpeakerOff(p *ui.Painter, r ui.Rect, color ui.Color) {
	IconSpeaker(p, r, color.Alpha(0.65))
	sw := iconStrokeWidth(r)
	p.Line(r.X+r.W*0.18, r.Y+r.H*0.18, r.X+r.W*0.82, r.Y+r.H*0.82, sw*1.1, color)
}

// IconFolder draws a crisp rounded workspace directory icon.
func IconFolder(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	var path ui.Path
	path.Cap(ui.RoundCap).Join(ui.RoundJoin)
	path.MoveTo(r.X+r.W*0.14, r.Y+r.H*0.26).
		LineTo(r.X+r.W*0.42, r.Y+r.H*0.26).
		LineTo(r.X+r.W*0.50, r.Y+r.H*0.36).
		LineTo(r.X+r.W*0.86, r.Y+r.H*0.36).
		LineTo(r.X+r.W*0.86, r.Y+r.H*0.80).
		LineTo(r.X+r.W*0.14, r.Y+r.H*0.80).
		Close()
	p.StrokePath(&path, sw, color)
}

// IconGitBranch draws a minimalist git branch fork icon.
func IconGitBranch(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	rad := r.W * 0.10
	var c1, c2, c3 ui.Path
	c1.Circle(r.X+r.W*0.30, r.Y+r.H*0.24, rad)
	c2.Circle(r.X+r.W*0.30, r.Y+r.H*0.76, rad)
	c3.Circle(r.X+r.W*0.72, r.Y+r.H*0.36, rad)
	p.StrokePath(&c1, sw, color)
	p.StrokePath(&c2, sw, color)
	p.StrokePath(&c3, sw, color)
	p.Line(r.X+r.W*0.30, r.Y+r.H*0.34, r.X+r.W*0.30, r.Y+r.H*0.66, sw, color)
	var fork ui.Path
	fork.Cap(ui.RoundCap).Join(ui.RoundJoin)
	fork.MoveTo(r.X+r.W*0.72, r.Y+r.H*0.46).
		QuadTo(r.X+r.W*0.72, r.Y+r.H*0.64, r.X+r.W*0.30, r.Y+r.H*0.64)
	p.StrokePath(&fork, sw, color)
}

// IconCpu draws a microprocessor die icon for live system hardware telemetry.
func IconCpu(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	outer := ui.Rect{X: r.X + r.W*0.24, Y: r.Y + r.H*0.24, W: r.W * 0.52, H: r.H * 0.52}
	inner := ui.Rect{X: r.X + r.W*0.38, Y: r.Y + r.H*0.38, W: r.W * 0.24, H: r.H * 0.24}
	p.Stroke(outer, color, r.W*0.10, sw)
	p.Fill(inner, color.Alpha(0.28), r.W*0.05)
	p.Stroke(inner, color, r.W*0.05, sw*0.85)
	for _, f := range []float32{0.38, 0.62} {
		p.Line(r.X+r.W*f, r.Y+r.H*0.12, r.X+r.W*f, r.Y+r.H*0.24, sw, color)
		p.Line(r.X+r.W*f, r.Y+r.H*0.76, r.X+r.W*f, r.Y+r.H*0.88, sw, color)
		p.Line(r.X+r.W*0.12, r.Y+r.H*f, r.X+r.W*0.24, r.Y+r.H*f, sw, color)
		p.Line(r.X+r.W*0.76, r.Y+r.H*f, r.X+r.W*0.88, r.Y+r.H*f, sw, color)
	}
}

// IconSearch draws a clean magnifying glass icon for filtering and search controls.
func IconSearch(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	var lens ui.Path
	lens.Circle(r.X+r.W*0.44, r.Y+r.H*0.44, r.W*0.26)
	p.StrokePath(&lens, sw, color)
	p.Line(r.X+r.W*0.63, r.Y+r.H*0.63, r.X+r.W*0.84, r.Y+r.H*0.84, sw*1.1, color)
}

// IconDevices draws paired desktop + phone silhouettes for host & device controls.
func IconDevices(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	p.Stroke(ui.Rect{X: r.X + r.W*0.12, Y: r.Y + r.H*0.20, W: r.W * 0.56, H: r.H * 0.44}, color, r.W*0.08, sw)
	p.Line(r.X+r.W*0.28, r.Y+r.H*0.74, r.X+r.W*0.50, r.Y+r.H*0.74, sw, color)
	p.Stroke(ui.Rect{X: r.X + r.W*0.58, Y: r.Y + r.H*0.40, W: r.W * 0.30, H: r.H * 0.46}, color, r.W*0.08, sw)
}

// IconShare draws an upward share-out tray icon.
func IconShare(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	var arrow ui.Path
	arrow.Cap(ui.RoundCap).Join(ui.RoundJoin)
	arrow.MoveTo(r.X+r.W*0.34, r.Y+r.H*0.32).
		LineTo(r.X+r.W*0.50, r.Y+r.H*0.16).
		LineTo(r.X+r.W*0.66, r.Y+r.H*0.32)
	p.StrokePath(&arrow, sw, color)
	p.Line(r.X+r.W*0.50, r.Y+r.H*0.18, r.X+r.W*0.50, r.Y+r.H*0.60, sw, color)
	var tray ui.Path
	tray.Cap(ui.RoundCap).Join(ui.RoundJoin)
	tray.MoveTo(r.X+r.W*0.22, r.Y+r.H*0.52).
		LineTo(r.X+r.W*0.22, r.Y+r.H*0.82).
		LineTo(r.X+r.W*0.78, r.Y+r.H*0.82).
		LineTo(r.X+r.W*0.78, r.Y+r.H*0.52)
	p.StrokePath(&tray, sw, color)
}

// IconPhoneOff draws a crisp downward hang-up handset icon for live voice call termination.
func IconPhoneOff(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r) * 1.15
	var arch ui.Path
	arch.Cap(ui.RoundCap).Join(ui.RoundJoin)
	arch.MoveTo(r.X+r.W*0.14, r.Y+r.H*0.58).
		QuadTo(r.X+r.W*0.50, r.Y+r.H*0.30, r.X+r.W*0.86, r.Y+r.H*0.58)
	p.StrokePath(&arch, sw*1.2, color)
	// Rounded handset tips
	p.Line(r.X+r.W*0.14, r.Y+r.H*0.58, r.X+r.W*0.24, r.Y+r.H*0.66, sw*1.15, color)
	p.Line(r.X+r.W*0.86, r.Y+r.H*0.58, r.X+r.W*0.76, r.Y+r.H*0.66, sw*1.15, color)
}

// IconInfo draws a refined circle-i icon for room details and info triggers.
func IconInfo(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r)
	var circle ui.Path
	circle.Circle(r.X+r.W*0.50, r.Y+r.H*0.50, r.W*0.38)
	p.StrokePath(&circle, sw, color)
	dotR := sw * 0.72
	p.Fill(ui.Rect{X: r.X + r.W*0.50 - dotR, Y: r.Y + r.H*0.31 - dotR, W: dotR * 2, H: dotR * 2}, color, dotR)
	p.Line(r.X+r.W*0.50, r.Y+r.H*0.46, r.X+r.W*0.50, r.Y+r.H*0.69, sw, color)
}

// IconClose draws a clean geometric X close icon for modal sheets and dismiss controls.
func IconClose(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r) * 1.05
	var d1, d2 ui.Path
	d1.Cap(ui.RoundCap)
	d1.MoveTo(r.X+r.W*0.24, r.Y+r.H*0.24).LineTo(r.X+r.W*0.76, r.Y+r.H*0.76)
	p.StrokePath(&d1, sw, color)
	d2.Cap(ui.RoundCap)
	d2.MoveTo(r.X+r.W*0.76, r.Y+r.H*0.24).LineTo(r.X+r.W*0.24, r.Y+r.H*0.76)
	p.StrokePath(&d2, sw, color)
}

// IconMoreHorizontal draws a balanced three-dot horizontal overflow icon.
func IconMoreHorizontal(p *ui.Painter, r ui.Rect, color ui.Color) {
	dotR := r.W * 0.085
	if dotR < 1.4 {
		dotR = 1.4
	}
	cy := r.Y + r.H*0.50
	for _, fx := range []float32{0.24, 0.50, 0.76} {
		cx := r.X + r.W*fx
		p.Fill(ui.Rect{X: cx - dotR, Y: cy - dotR, W: dotR * 2, H: dotR * 2}, color, dotR)
	}
}

// IconChevronDown draws a clean downward chevron for collapsible disclosures and sheet minimize triggers.
func IconChevronDown(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r) * 1.05
	var chevron ui.Path
	chevron.Cap(ui.RoundCap).Join(ui.RoundJoin)
	chevron.MoveTo(r.X+r.W*0.24, r.Y+r.H*0.38).
		LineTo(r.X+r.W*0.50, r.Y+r.H*0.64).
		LineTo(r.X+r.W*0.76, r.Y+r.H*0.38)
	p.StrokePath(&chevron, sw, color)
}

// IconSort draws a refined three-bar descending sort/organize glyph for the Rooms toolbar.
func IconSort(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r) * 1.05
	var bars ui.Path
	bars.Cap(ui.RoundCap)
	bars.MoveTo(r.X+r.W*0.18, r.Y+r.H*0.30).LineTo(r.X+r.W*0.82, r.Y+r.H*0.30)
	bars.MoveTo(r.X+r.W*0.28, r.Y+r.H*0.52).LineTo(r.X+r.W*0.72, r.Y+r.H*0.52)
	bars.MoveTo(r.X+r.W*0.40, r.Y+r.H*0.74).LineTo(r.X+r.W*0.60, r.Y+r.H*0.74)
	p.StrokePath(&bars, sw, color)
}

// IconHeadphones draws a crisp overhead band and twin earcups for Bot FM & Briefing.
func IconHeadphones(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r) * 1.05
	var band ui.Path
	band.Cap(ui.RoundCap)
	band.MoveTo(r.X+r.W*0.18, r.Y+r.H*0.56).
		LineTo(r.X+r.W*0.18, r.Y+r.H*0.46).
		QuadTo(r.X+r.W*0.18, r.Y+r.H*0.16, r.X+r.W*0.50, r.Y+r.H*0.16).
		QuadTo(r.X+r.W*0.82, r.Y+r.H*0.16, r.X+r.W*0.82, r.Y+r.H*0.46).
		LineTo(r.X+r.W*0.82, r.Y+r.H*0.56)
	p.StrokePath(&band, sw, color)
	cupW := r.W * 0.19
	cupH := r.H * 0.30
	p.Stroke(ui.Rect{X: r.X + r.W*0.14, Y: r.Y + r.H*0.52, W: cupW, H: cupH}, color, cupW*0.42, sw)
	p.Stroke(ui.Rect{X: r.X + r.W*0.86 - cupW, Y: r.Y + r.H*0.52, W: cupW, H: cupH}, color, cupW*0.42, sw)
}

// IconPlay draws a balanced right-pointing play triangle.
func IconPlay(p *ui.Painter, r ui.Rect, color ui.Color) {
	var tri ui.Path
	tri.MoveTo(r.X+r.W*0.30, r.Y+r.H*0.20).
		LineTo(r.X+r.W*0.80, r.Y+r.H*0.50).
		LineTo(r.X+r.W*0.30, r.Y+r.H*0.80).
		Close()
	p.FillPath(&tri, color)
}

// IconPause draws twin rounded vertical pause bars.
func IconPause(p *ui.Painter, r ui.Rect, color ui.Color) {
	barW := r.W * 0.18
	barH := r.H * 0.56
	topY := r.Y + (r.H-barH)/2
	p.Fill(ui.Rect{X: r.X + r.W*0.27, Y: topY, W: barW, H: barH}, color, barW*0.35)
	p.Fill(ui.Rect{X: r.X + r.W*0.55, Y: topY, W: barW, H: barH}, color, barW*0.35)
}

// IconSkipPrevious draws a previous-chapter bar and left-pointing triangle.
func IconSkipPrevious(p *ui.Painter, r ui.Rect, color ui.Color) {
	barW := r.W * 0.11
	barH := r.H * 0.52
	topY := r.Y + (r.H-barH)/2
	p.Fill(ui.Rect{X: r.X + r.W*0.20, Y: topY, W: barW, H: barH}, color, barW*0.4)
	var tri ui.Path
	tri.MoveTo(r.X+r.W*0.78, r.Y+r.H*0.24).
		LineTo(r.X+r.W*0.38, r.Y+r.H*0.50).
		LineTo(r.X+r.W*0.78, r.Y+r.H*0.76).
		Close()
	p.FillPath(&tri, color)
}

// IconSkipNext draws a next-chapter right-pointing triangle and bar.
func IconSkipNext(p *ui.Painter, r ui.Rect, color ui.Color) {
	var tri ui.Path
	tri.MoveTo(r.X+r.W*0.22, r.Y+r.H*0.24).
		LineTo(r.X+r.W*0.62, r.Y+r.H*0.50).
		LineTo(r.X+r.W*0.22, r.Y+r.H*0.76).
		Close()
	p.FillPath(&tri, color)
	barW := r.W * 0.11
	barH := r.H * 0.52
	topY := r.Y + (r.H-barH)/2
	p.Fill(ui.Rect{X: r.X + r.W*0.69, Y: topY, W: barW, H: barH}, color, barW*0.4)
}

// IconRewind draws twin crisp left-pointing rewind chevrons for -2s resume.
func IconRewind(p *ui.Painter, r ui.Rect, color ui.Color) {
	sw := iconStrokeWidth(r) * 1.05
	var c1, c2 ui.Path
	c1.Cap(ui.RoundCap).Join(ui.RoundJoin)
	c1.MoveTo(r.X+r.W*0.50, r.Y+r.H*0.26).
		LineTo(r.X+r.W*0.24, r.Y+r.H*0.50).
		LineTo(r.X+r.W*0.50, r.Y+r.H*0.74)
	p.StrokePath(&c1, sw, color)
	c2.Cap(ui.RoundCap).Join(ui.RoundJoin)
	c2.MoveTo(r.X+r.W*0.78, r.Y+r.H*0.26).
		LineTo(r.X+r.W*0.52, r.Y+r.H*0.50).
		LineTo(r.X+r.W*0.78, r.Y+r.H*0.74)
	p.StrokePath(&c2, sw, color)
}

// IconBox renders a sized icon inside a layout box.
func IconBox(c *ui.Context, size float32, color ui.Color, draw IconFunc) ui.Element {
	return ui.Box(c).Size(size, size).Shrink(0).Draw(func(p *ui.Painter, r ui.Rect) {
		if draw != nil {
			draw(p, r, color)
		}
	})
}
