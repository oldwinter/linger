package library

import (
	"context"
	"math"
	"sort"
	"strings"

	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/markdown"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

type graphNodePos struct {
	Node api.WikiGraphNode
	X, Y float32
	R    float32
}

func (s *Screen) viewWikiSegment(c *ui.Context) {
	t := c.Theme()
	m := layout.Of(c)

	// On narrow phone viewports (< 600dp), default to readable Wiki Pages so
	// actual content leads immediately above the fold; keep Knowledge Graph one tap away.
	if !s.wikiModeChosen {
		if m.Width > 0 && m.Width < layout.MediumMinWidth {
			s.wikiViewMode = 1
		} else {
			s.wikiViewMode = 0
		}
	}

	s.mu.Lock()
	wiki := s.personalWiki
	graph := s.wikiGraph
	wikiDocs := append([]api.Document(nil), s.wikiDocs...)
	preview := s.wikiPreview
	s.mu.Unlock()

	ui.Scroll(c).FillWidth().Grow(1).Basis(0).TrackScroll(&s.scroll[SegmentWiki]).Children(func() {
		layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
			ui.Column(c).FillWidth().Padding(4, 14, 24, 14).Gap(10).Children(func() {
				if s.wikiErr != "" {
					components.StatusBanner(c, components.ToneDanger, s.wikiErr, i18n.T("common.dismiss"), func() {
						s.wikiErr = ""
					})
				}

				// Compact single-row Wiki header + one-tap view toggle so >= 55% of viewport goes to content.
				stateStr := "uninitialized"
				if wiki != nil {
					stateStr = wiki.State
				}
				pageCount := len(wikiDocs)
				if pageCount == 0 && graph != nil {
					pageCount = len(graph.Nodes)
				}
				ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Padding(2, 2).Children(func() {
					ui.Column(c).Grow(1).Basis(0).Gap(1).Children(func() {
						ui.Text(c, i18n.T("library.wiki.title")).FontSize(14.5).FontWeight(600).LetterSpacing(-0.15).TextColor(t.Text).MaxLines(1)
						ui.Text(c, i18n.Tf("library.wiki.meta_summary", map[string]any{
							"status": i18n.StatusLabel(stateStr),
							"count":  pageCount,
						})).FontSize(11.5).TextColor(t.TextMuted).MaxLines(1)
					})

					toggleLbl := i18n.T("library.wiki.view_graph")
					nextMode := 0
					if s.wikiViewMode == 0 {
						toggleLbl = i18n.T("library.wiki.view_pages")
						nextMode = 1
					}
					toggleBtn := components.CompactSecondaryButton(c, toggleLbl, nil, false)
					toggleBtn.MinHeight(theme.TouchTarget)
					if toggleBtn.Clicked() {
						components.HapticLight()
						s.wikiViewMode = nextMode
						s.wikiModeChosen = true
					}
				})
				if len(preview) > 0 {
					ui.Text(c, i18n.Tf("library.wiki.preview_ready", map[string]any{"count": len(preview)})).
						FontSize(12).TextColor(t.TextMuted)
				}

				if s.wikiViewMode == 0 {
					s.viewKnowledgeGraph(c, graph, wikiDocs)
				} else {
					s.renderDocumentSlice(c, wikiDocs, i18n.T("library.wiki.pages_empty"))
				}
			})
		})
	})
}

func (s *Screen) viewKnowledgeGraph(c *ui.Context, graph *api.WikiGraphData, fallbackDocs []api.Document) {
	t := c.Theme()
	var nodes []api.WikiGraphNode
	var edges []api.WikiGraphEdge
	if graph != nil && len(graph.Nodes) > 0 {
		nodes = graph.Nodes
		edges = graph.Edges
	} else if len(fallbackDocs) > 0 {
		for _, d := range fallbackDocs {
			nodes = append(nodes, api.WikiGraphNode{
				ID:       d.ID,
				Title:    d.Title,
				Category: "Project",
				Body:     d.Format,
			})
		}
	}

	if len(nodes) == 0 {
		components.EmptyState(c, theme.IconRadar, i18n.T("library.wiki.graph_empty_title"),
			i18n.T("library.wiki.graph_empty_body"),
			i18n.T("library.wiki.refresh_btn"), s.refreshWikiAsync)
		return
	}

	// Category filter pills (borderless monochrome active pill matching FilterPillBar).
	cats := collectWikiCategories(nodes)
	ui.ScrollHorizontal(c).FillWidth().Children(func() {
		ui.Row(c).Gap(6).Padding(1, 1).Children(func() {
			allOn := s.wikiCategory == ""
			allBg, allFg := ui.Transparent, t.TextMuted
			if allOn {
				allBg, allFg = t.Accent, t.AccentText
			}
			allChip := ui.Row(c.Key("all")).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
				AlignItems(ui.Center).Justify(ui.Center).Shrink(0).Role(ui.RoleTab).Label(i18n.T("library.wiki.all_cat_a11y")).Checked(allOn)
			allChip.Children(func() {
				pill := ui.Row(c).Height(32).Padding(0, 13).Radius(999).Background(allBg).AlignItems(ui.Center)
				pill.Children(func() {
					txt := ui.Text(c, i18n.T("library.wiki.cat_all")).FontSize(12.5).TextColor(allFg).NoWrap()
					if allOn {
						txt.FontWeight(600)
					} else {
						txt.FontWeight(500)
					}
				})
			})
			if allChip.Clicked() {
				s.wikiCategory = ""
			}

			for _, cat := range cats {
				cat := cat
				catLbl := i18n.WikiCategoryLabel(cat)
				on := s.wikiCategory == cat
				bg, fg := ui.Transparent, t.TextMuted
				if on {
					bg, fg = t.Accent, t.AccentText
				}
				chip := ui.Row(c.Key(cat)).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
					AlignItems(ui.Center).Justify(ui.Center).Shrink(0).Role(ui.RoleTab).Label(i18n.Tf("library.wiki.cat_a11y", map[string]any{"cat": catLbl})).Checked(on)
				chip.Children(func() {
					pill := ui.Row(c).Height(32).Padding(0, 13).Radius(999).Background(bg).AlignItems(ui.Center)
					pill.Children(func() {
						txt := ui.Text(c, catLbl).FontSize(12.5).TextColor(fg).NoWrap()
						if on {
							txt.FontWeight(600)
						} else {
							txt.FontWeight(500)
						}
					})
				})
				if chip.Clicked() {
					s.wikiCategory = cat
				}
			}
		})
	})

	var visibleNodes []api.WikiGraphNode
	visibleSet := map[string]bool{}
	for _, n := range nodes {
		cat := n.Category
		if cat == "" {
			cat = "Other"
		}
		if s.wikiCategory == "" || cat == s.wikiCategory {
			visibleNodes = append(visibleNodes, n)
			visibleSet[n.ID] = true
		}
	}
	var visibleEdges []api.WikiGraphEdge
	for _, e := range edges {
		if visibleSet[e.Source] && visibleSet[e.Target] {
			visibleEdges = append(visibleEdges, e)
		}
	}

	ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Padding(0, 2).Children(func() {
		ui.Text(c, i18n.Tf("library.wiki.stats", map[string]any{
			"nodes": len(visibleNodes),
			"links": len(visibleEdges),
		})).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
		resetBtn := components.CompactSecondaryButton(c, i18n.T("library.wiki.reset_zoom"), nil, false)
		resetBtn.MinHeight(theme.TouchTarget)
		if resetBtn.Clicked() {
			s.graphZoom.Reset()
		}
	})

	m := layout.Of(c)
	canvasH := float32(288)
	if m.GridColumns >= 2 {
		canvasH = 360
		if m.ShortHeight {
			canvasH = 300
		}
	}

	renderCanvas := func() {
		// Zoomable architectural ui.Painter canvas with dot-grid & pill-backed labels.
		zoomBox := mobile.Zoomable(c, &s.graphZoom, mobile.ZoomOptions{
			Min:       0.5,
			Max:       4.0,
			DoubleTap: 2.0,
		}, func() {
			canvas := ui.Box(c).FillWidth().Height(canvasH).Background(t.Surface).
				Radius(16).
				Role(ui.RoleImage).Label(i18n.T("library.wiki.graph_a11y"))
			canvas.Draw(func(p *ui.Painter, r ui.Rect) {
				if r.W <= 1 || r.H <= 1 {
					return
				}
				s.graphBoxRect = r
				positions := computeGraphLayout(visibleNodes, visibleEdges, r.W, r.H)
				s.graphLayoutCache = positions
				paintKnowledgeGraph(p, r, t, positions, visibleEdges, s.wikiSelectedNode)
			})
			if canvas.Clicked() {
				if px, py, ok := canvas.PointerPosition(); ok {
					if hit := hitTestGraphNode(s.graphLayoutCache, px, py); hit != nil {
						cp := *hit
						s.wikiSelectedNode = &cp
						s.wikiPageSheet = true
					}
				}
			}
		})
		zoomBox.FillWidth().Height(canvasH).Radius(16)
		components.ApplyCardElevation(zoomBox, t)
	}

	renderLegend := func() {
		// Accessible borderless pill node chips for reliable tapping & screen-reader navigation.
		ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
			for _, n := range visibleNodes {
				n := n
				col := wikiCategoryColor(n.Category)
				chipBg := t.Surface
				chip := ui.Row(c.Key("node:" + n.ID)).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
					AlignItems(ui.Center).Justify(ui.Center).
					Role(ui.RoleButton).Label(i18n.Tf("library.wiki.open_node_a11y", map[string]any{"title": n.Title}))
				if chip.Pressed() {
					chipBg = t.SurfacePressed
				}
				chip.Children(func() {
					pill := ui.Row(c).Height(32).Padding(0, 12).Radius(999).Background(chipBg).
						AlignItems(ui.Center).Gap(7)
					components.ApplyCardElevation(pill, t)
					pill.Children(func() {
						ui.Box(c).Size(7.5, 7.5).Radius(3.75).Background(col).Shrink(0)
						ui.Text(c, n.Title).FontSize(12.5).FontWeight(500).TextColor(t.Text).MaxLines(1)
					})
				})
				if chip.Clicked() {
					cp := n
					s.wikiSelectedNode = &cp
					s.wikiPageSheet = true
				}
			}
		})
	}

	if m.GridColumns >= 2 {
		ui.Row(c).FillWidth().Gap(12).AlignItems(ui.Start).Children(func() {
			ui.Column(c).Grow(3).Basis(0).Children(renderCanvas)
			ui.Column(c).Grow(2).Basis(0).Gap(8).Children(renderLegend)
		})
		return
	}
	renderCanvas()
	renderLegend()
}

func (s *Screen) viewWikiPageDetailSheet(c *ui.Context) {
	t := c.Theme()
	mobile.Sheet(c, &s.wikiPageSheet, mobile.SheetOptions{
		Detents: []float32{0.72, 0.94},
		Label:   i18n.T("library.wiki.detail_a11y"),
	}, func() {
		node := s.wikiSelectedNode
		if node == nil {
			return
		}
		s.mu.Lock()
		var allNodes []api.WikiGraphNode
		if s.wikiGraph != nil {
			allNodes = s.wikiGraph.Nodes
		}
		s.mu.Unlock()

		ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
			ui.Column(c).FillWidth().Padding(12, 16, 24, 16).Gap(10).Children(func() {
				ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
					ui.Text(c, node.Title).FontSize(18).Bold().TextColor(t.Text).Grow(1).Basis(0)
					components.StatusPill(c, i18n.WikiCategoryLabel(firstWikiStr(node.Category, i18n.T("library.wiki.page_fallback"))), components.ToneInfo)
				})
				if node.Description != "" {
					ui.Text(c, node.Description).FontSize(13).TextColor(t.TextMuted)
				}
				if len(node.Tags) > 0 {
					ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
						for _, tg := range node.Tags {
							components.StatusPill(c, "#"+tg, components.ToneNeutral)
						}
					})
				}

				linkedIDs := append([]string(nil), node.Links...)
				linkedIDs = append(linkedIDs, node.Backlinks...)
				if len(linkedIDs) > 0 {
					ui.Text(c, i18n.T("library.wiki.connected_pages")).FontSize(13).FontWeight(600).TextColor(t.Text)
					ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
						for _, id := range linkedIDs {
							id := id
							target := findGraphNode(allNodes, id)
							lbl := id
							if target != nil {
								lbl = target.Title
							}
							btn := components.SecondaryTouchButton(c, lbl, target == nil)
							btn.MinHeight(theme.TouchTarget).Padding(4, 10).Label(i18n.Tf("library.wiki.jump_a11y", map[string]any{"title": lbl}))
							if btn.Clicked() && target != nil {
								cp := *target
								s.wikiSelectedNode = &cp
							}
						}
					})
				}

				ui.Divider(c)
				if strings.TrimSpace(node.Body) != "" {
					markdown.View(c, node.Body, &s.mdOpts).FillWidth()
				} else {
					ui.Text(c, i18n.T("library.wiki.body_empty")).FontSize(13).TextColor(t.TextMuted)
				}
			})
		})
	})
}

func (s *Screen) refreshWikiAsync() {
	client := s.client()
	tenantID := s.tenantID()
	if client == nil || tenantID == "" || s.wikiRefreshing {
		return
	}
	s.wikiRefreshing = true
	s.wikiErr = ""
	go func() {
		ctx := context.Background()
		_, err := client.RefreshPersonalWiki(ctx, tenantID)
		if err != nil {
			s.enqueueUI(func() {
				s.wikiRefreshing = false
				s.wikiErr = api.PresentError(err)
			})
			return
		}
		wiki, wErr := client.GetPersonalWiki(ctx, tenantID)
		var preview map[string]string
		if wErr == nil && wiki.LatestRefreshID != nil {
			preview, _ = client.GetPersonalWikiPreview(ctx, tenantID, *wiki.LatestRefreshID)
		}
		graph, gErr := client.GetPersonalWikiGraphData(ctx, tenantID)
		docs, _ := client.ListPersonalWikiDocuments(ctx, tenantID)

		s.enqueueUI(func() {
			s.wikiRefreshing = false
			s.mu.Lock()
			if wErr == nil {
				s.personalWiki = &wiki
			}
			if len(preview) > 0 {
				s.wikiPreview = preview
			}
			if gErr == nil {
				s.wikiGraph = &graph
			}
			if len(docs.Items) > 0 {
				s.wikiDocs = docs.Items
			}
			s.mu.Unlock()
			s.toast(i18n.T("library.wiki.toast.refreshed"))
		})
	}()
}

// computeGraphLayout deterministically arranges nodes within [0, w] x [0, h] with
// zero NaN/Inf and finite clamping even for degenerate inputs or zero-size bounds.
func computeGraphLayout(nodes []api.WikiGraphNode, edges []api.WikiGraphEdge, w, h float32) []graphNodePos {
	if len(nodes) == 0 || w <= 1 || h <= 1 || math.IsNaN(float64(w)) || math.IsNaN(float64(h)) {
		return nil
	}
	pos := make([]graphNodePos, len(nodes))
	idxByID := make(map[string]int, len(nodes))
	cx, cy := float64(w)/2.0, float64(h)/2.0
	radX := math.Max(20.0, float64(w)*0.34)
	radY := math.Max(20.0, float64(h)*0.34)

	for i, n := range nodes {
		idxByID[n.ID] = i
		angle := float64(i) * 2.399963229728653 // golden angle
		scale := math.Sqrt(float64(i+1) / float64(len(nodes)+1))
		x := cx + math.Cos(angle)*radX*scale
		y := cy + math.Sin(angle)*radY*scale
		r := float32(12)
		if n.Size > 0 {
			r = float32(math.Min(18, math.Max(9, 8+math.Sqrt(float64(n.Size))/10)))
		}
		pos[i] = graphNodePos{Node: n, X: float32(x), Y: float32(y), R: r}
	}

	// Bounded force-directed relaxation
	const iters = 28
	const minDist = 8.0
	for range iters {
		dispX := make([]float64, len(pos))
		dispY := make([]float64, len(pos))
		for i := range pos {
			for j := i + 1; j < len(pos); j++ {
				dx := float64(pos[i].X - pos[j].X)
				dy := float64(pos[i].Y - pos[j].Y)
				dist := math.Hypot(dx, dy)
				if dist < minDist {
					dist = minDist
					dx = float64(i - j + 1)
					dy = 1.0
					d2 := math.Hypot(dx, dy)
					dx /= d2
					dy /= d2
				} else {
					dx /= dist
					dy /= dist
				}
				rep := 2400.0 / (dist * dist)
				if rep > 24 {
					rep = 24
				}
				dispX[i] += dx * rep
				dispY[i] += dy * rep
				dispX[j] -= dx * rep
				dispY[j] -= dy * rep
			}
		}
		for _, e := range edges {
			si, okS := idxByID[e.Source]
			ti, okT := idxByID[e.Target]
			if !okS || !okT || si == ti {
				continue
			}
			dx := float64(pos[ti].X - pos[si].X)
			dy := float64(pos[ti].Y - pos[si].Y)
			dist := math.Hypot(dx, dy)
			if dist < 1 {
				continue
			}
			pull := (dist - 102.0) * 0.06
			ux, uy := dx/dist, dy/dist
			dispX[si] += ux * pull
			dispY[si] += uy * pull
			dispX[ti] -= ux * pull
			dispY[ti] -= uy * pull
		}

		const padX = 52.0
		const padY = 34.0
		maxX := math.Max(padX+1, float64(w)-padX)
		maxY := math.Max(padY+1, float64(h)-padY-14)
		for i := range pos {
			// Gentle centering pull
			dispX[i] += (cx - float64(pos[i].X)) * 0.025
			dispY[i] += (cy - float64(pos[i].Y)) * 0.025
			nx := float64(pos[i].X) + math.Max(-18, math.Min(18, dispX[i]))
			ny := float64(pos[i].Y) + math.Max(-18, math.Min(18, dispY[i]))
			if math.IsNaN(nx) || math.IsInf(nx, 0) {
				nx = cx
			}
			if math.IsNaN(ny) || math.IsInf(ny, 0) {
				ny = cy
			}
			pos[i].X = float32(math.Max(padX, math.Min(maxX, nx)))
			pos[i].Y = float32(math.Max(padY, math.Min(maxY, ny)))
		}
	}
	return pos
}

func paintKnowledgeGraph(p *ui.Painter, r ui.Rect, t *ui.Theme, positions []graphNodePos, edges []api.WikiGraphEdge, selected *api.WikiGraphNode) {
	ex := theme.Extra(t)
	p.Clip(r, 16, func() {
		// Subtle architectural dot-grid backdrop.
		dotCol := ex.TextSubtle.Alpha(0.18)
		const step = float32(20)
		for gx := r.X + 12; gx < r.X+r.W-6; gx += step {
			for gy := r.Y + 12; gy < r.Y+r.H-6; gy += step {
				p.Fill(ui.Rect{X: gx, Y: gy, W: 1.5, H: 1.5}, dotCol, 0.75)
			}
		}

		byID := make(map[string]graphNodePos, len(positions))
		for _, np := range positions {
			byID[np.Node.ID] = np
		}

		// Edges painted as crisp center-to-center vectors beneath node halos.
		edgeCol := t.TextMuted.Alpha(0.42)
		inferredCol := t.TextMuted.Alpha(0.24)
		for _, e := range edges {
			a, okA := byID[e.Source]
			b, okB := byID[e.Target]
			if !okA || !okB {
				continue
			}
			c := edgeCol
			width := float32(1.5)
			if e.Kind == "mention" {
				c = inferredCol
				width = 1.1
			}
			var edgePath ui.Path
			edgePath.MoveTo(r.X+a.X, r.Y+a.Y).LineTo(r.X+b.X, r.Y+b.Y)
			p.StrokePath(&edgePath, width, c)
		}

		// Pass 2: Crisp architectural ringed nodes with Architectural Cobalt highlight on focus/hub.
		for i, np := range positions {
			col := wikiCategoryColor(np.Node.Category)
			cx, cy := r.X+np.X, r.Y+np.Y
			isFocus := (selected != nil && selected.ID == np.Node.ID) || (selected == nil && i == 0)
			if isFocus {
				haloR := np.R + 7
				p.Fill(ui.Rect{X: cx - haloR, Y: cy - haloR, W: haloR * 2, H: haloR * 2}, ex.Brand.Alpha(0.18), haloR)
				p.Fill(ui.Rect{X: cx - np.R, Y: cy - np.R, W: np.R * 2, H: np.R * 2}, ex.Brand, np.R)
				p.Stroke(ui.Rect{X: cx - np.R, Y: cy - np.R, W: np.R * 2, H: np.R * 2}, t.Surface, np.R, 2)
			} else {
				p.Fill(ui.Rect{X: cx - np.R, Y: cy - np.R, W: np.R * 2, H: np.R * 2}, t.Surface, np.R)
				p.Stroke(ui.Rect{X: cx - np.R, Y: cy - np.R, W: np.R * 2, H: np.R * 2}, col, np.R, 2.2)
			}
		}

		// Pass 3: Pill-backed labels painted last so neither edges nor neighbor nodes strike through text.
		for _, np := range positions {
			cx, cy := r.X+np.X, r.Y+np.Y
			lbl, _ := truncateGraphLabel(np.Node.Title, 18)
			tw, th := p.MeasureText(0, ui.Span{Text: lbl, Size: 10})
			pillW := tw + 10
			pillH := th + 4
			if pillH < 15 {
				pillH = 15
			}
			pillX := cx - pillW/2
			if pillX < r.X+6 {
				pillX = r.X + 6
			}
			if pillX+pillW > r.X+r.W-6 {
				pillX = r.X + r.W - 6 - pillW
			}
			pillY := cy + np.R + 4
			pillRect := ui.Rect{X: pillX, Y: pillY, W: pillW, H: pillH}
			p.Fill(pillRect, t.Surface.Alpha(0.94), pillH/2)
			p.Stroke(pillRect, ex.SubtleBorder, pillH/2, 0.75)
			p.Text(pillX+5, pillY+(pillH-th)/2, lbl, 10, t.Text)
		}
	})
}

func truncateGraphLabel(s string, maxUnits int) (string, int) {
	total := 0
	for _, r := range s {
		if r >= 0x1100 {
			total += 2
		} else {
			total++
		}
	}
	if total <= maxUnits {
		return s, total
	}
	var b strings.Builder
	units := 0
	limit := maxUnits - 1
	for _, r := range s {
		w := 1
		if r >= 0x1100 {
			w = 2
		}
		if units+w > limit {
			break
		}
		b.WriteRune(r)
		units += w
	}
	return b.String() + "...", units + 3
}

func hitTestGraphNode(positions []graphNodePos, px, py float32) *api.WikiGraphNode {
	var best *api.WikiGraphNode
	bestDist := float32(28.0)
	for i := range positions {
		np := positions[i]
		dx := px - np.X
		dy := py - np.Y
		d := float32(math.Hypot(float64(dx), float64(dy)))
		if d <= np.R+14 && d < bestDist {
			bestDist = d
			best = &positions[i].Node
		}
	}
	return best
}

func wikiCategoryColor(cat string) ui.Color {
	switch strings.ToLower(cat) {
	case "session":
		return theme.Nature.Bluebell
	case "client":
		return theme.Nature.Acorn
	case "contact":
		return theme.Nature.Bubblegum
	case "project":
		return theme.Nature.Lake
	case "topic":
		return theme.Nature.Lavender
	default:
		return theme.Nature.Rain
	}
}

func collectWikiCategories(nodes []api.WikiGraphNode) []string {
	seen := map[string]struct{}{}
	var out []string
	for _, n := range nodes {
		cat := n.Category
		if cat == "" {
			cat = "Other"
		}
		if _, ok := seen[cat]; !ok {
			seen[cat] = struct{}{}
			out = append(out, cat)
		}
	}
	sort.Strings(out)
	return out
}

func findGraphNode(nodes []api.WikiGraphNode, id string) *api.WikiGraphNode {
	for i := range nodes {
		if nodes[i].ID == id {
			return &nodes[i]
		}
	}
	return nil
}

func firstWikiStr(v, fallback string) string {
	if strings.TrimSpace(v) != "" {
		return v
	}
	return fallback
}
