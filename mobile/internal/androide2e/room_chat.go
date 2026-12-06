package androide2e

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/i18n"
)

var (
	textFieldClasses = []string{"android.widget.EditText", "textfield"}
)

func roomActionExcludeLabels(roomName string) []string {
	return LocalizedFormattedLabels("rooms.org.row_actions_a11y", func(string) map[string]any {
		return map[string]any{"name": roomName}
	})
}

func roomRowNodeQuery(roomName string) NodeQuery {
	return NodeQuery{
		ContainsTexts:    []string{roomName},
		ExcludeTexts:     roomActionExcludeLabels(roomName),
		PreferClickable:  true,
		RequireClickable: true,
		RequireEnabled:   true,
	}
}

func organizeButtonQuery() NodeQuery {
	var labels []string
	for _, modeKey := range []string{
		"rooms.org.sort_default",
		"rooms.org.sort_running_first",
		"rooms.org.sort_manual",
	} {
		mk := modeKey
		labels = append(labels, LocalizedFormattedLabels("rooms.org.button_a11y", func(loc string) map[string]any {
			return map[string]any{"mode": i18n.Tp(loc, mk, nil)}
		})...)
	}
	return NodeQuery{
		ExactTexts:       labels,
		PreferClickable:  true,
		RequireClickable: true,
		RequireEnabled:   true,
	}
}

func activeSortRunningFirstQuery() NodeQuery {
	pillLabels := LocalizedFormattedLabels("rooms.org.active_sort_pill", func(loc string) map[string]any {
		return map[string]any{"mode": i18n.Tp(loc, "rooms.org.sort_running_first", nil)}
	})
	return NodeQuery{
		ExactTexts:      LocalizedLabels("rooms.org.restore_default"),
		ContainsTexts:   pillLabels,
		PreferClickable: true,
	}
}

func runningSectionHeaderQuery() NodeQuery {
	toggleLabels := LocalizedFormattedLabels("rooms.org.section_toggle_a11y", func(loc string) map[string]any {
		return map[string]any{"name": i18n.Tp(loc, "rooms.org.section_running", nil)}
	})
	return NodeQuery{
		ExactTexts:    append(LocalizedLabels("rooms.org.section_running"), toggleLabels...),
		ContainsTexts: LocalizedLabels("rooms.org.section_running"),
	}
}

// FindChatComposerNode locates the active Room Chat message composer EditText
// without being fooled by earlier scrolled/unclipped EditText nodes inside the
// message timeline (such as editor.DiffView on Permission decision cards or
// custom-answer TextFields on Question decision cards) or top search inputs.
func FindChatComposerNode(nodes []UINode, screenH int) (UINode, bool) {
	idx, ok := findChatComposerIndex(nodes, screenH)
	if !ok {
		return UINode{}, false
	}
	return nodes[idx], true
}

// FindChatComposerAutomationNode locates the active Room Chat message composer
// in a MyGo AutomationClient tree using the same dock-exclusion, explicit-label,
// and Send-button-anchored rules as FindChatComposerNode (in DIP coordinates).
func FindChatComposerAutomationNode(nodes []AutomationNode, pkg string) (AutomationNode, bool) {
	visibleUI := make([]UINode, 0, len(nodes))
	visibleAuto := make([]AutomationNode, 0, len(nodes))
	for _, n := range nodes {
		converted := AutomationNodesToUINodes([]AutomationNode{n}, pkg)
		if len(converted) == 0 {
			continue
		}
		visibleUI = append(visibleUI, converted[0])
		visibleAuto = append(visibleAuto, n)
	}
	idx, ok := findChatComposerIndex(visibleUI, 0)
	if !ok {
		return AutomationNode{}, false
	}
	return visibleAuto[idx], true
}

func matchesAnyExactLabel(n UINode, labels []string) bool {
	for _, want := range labels {
		if want == "" {
			continue
		}
		if strings.EqualFold(n.Text, want) || strings.EqualFold(n.ContentDesc, want) {
			return true
		}
	}
	return false
}

func inferEffectiveScreenHeight(nodes []UINode, screenH int) int {
	if screenH > 0 {
		return screenH
	}
	maxBottom := 0
	for _, n := range nodes {
		if n.Bounds.IsValid() && n.Bounds.Bottom > maxBottom {
			maxBottom = n.Bounds.Bottom
		}
	}
	return maxBottom
}

// bottomDockTopY returns the top Y coordinate of the horizontal bottom
// navigation dock when visible in the lower 30% of the viewport. Returns 0 when
// the dock is hidden (for example while the software keyboard is open) or when
// navigation uses a vertical left rail on wide tablets/foldables.
func bottomDockTopY(nodes []UINode, screenH int) int {
	effectiveH := inferEffectiveScreenHeight(nodes, screenH)
	if effectiveH <= 0 {
		return 0
	}
	minDockY := effectiveH * 70 / 100
	navContainerLabels := LocalizedLabels("nav.navigation")
	tabLabels := LocalizedLabels("tab.rooms", "tab.live", "tab.work", "tab.library", "tab.more")

	dockTop := 0
	recordTop := func(top int) {
		if top > 0 && (dockTop == 0 || top < dockTop) {
			dockTop = top
		}
	}

	var bottomTabs []Bounds
	for _, n := range nodes {
		if !n.Bounds.IsValid() || n.Bounds.Top < minDockY {
			continue
		}
		if matchesAnyExactLabel(n, navContainerLabels) && n.Bounds.Width() > n.Bounds.Height() {
			recordTop(n.Bounds.Top)
			continue
		}
		if matchesAnyExactLabel(n, tabLabels) {
			bottomTabs = append(bottomTabs, n.Bounds)
		}
	}

	horizontalTabs := false
	for i := 0; i < len(bottomTabs) && !horizontalTabs; i++ {
		for j := i + 1; j < len(bottomTabs); j++ {
			dy := bottomTabs[i].Top - bottomTabs[j].Top
			if dy < 0 {
				dy = -dy
			}
			if dy <= 24 && bottomTabs[i].Left != bottomTabs[j].Left {
				horizontalTabs = true
				break
			}
		}
	}
	if dockTop > 0 || horizontalTabs {
		for _, b := range bottomTabs {
			recordTop(b.Top)
		}
	}
	return dockTop
}

func isOccludedByBottomDock(b Bounds, dockTop int) bool {
	if dockTop <= 0 {
		return false
	}
	_, cy := b.Center()
	return b.Top >= dockTop || cy >= dockTop
}

func findChatComposerIndex(nodes []UINode, screenH int) (int, bool) {
	effectiveH := inferEffectiveScreenHeight(nodes, screenH)
	dockTop := bottomDockTopY(nodes, effectiveH)

	// 1. Prefer an explicit composer accessibility label match (populated by MyGo's
	// AutomationClient and any accessibility provider that exports label/hint text).
	composerLabels := LocalizedLabels("chat.composer_a11y")
	explicitIdx := -1
	for i, n := range nodes {
		if !n.Bounds.IsValid() || !n.Enabled || !matchesAnyClass(n.Class, textFieldClasses) {
			continue
		}
		if isOccludedByBottomDock(n.Bounds, dockTop) {
			continue
		}
		if matchesAnyExactLabel(n, composerLabels) {
			explicitIdx = i
		}
	}
	if explicitIdx >= 0 {
		return explicitIdx, true
	}

	// 2. Locate the composer Send button (present in the composer island whether
	// disabled or enabled) to anchor the message composer directly above it.
	sendLabels := LocalizedLabels("chat.send")
	sendIdx := -1
	sendBestScore := -1
	for i, n := range nodes {
		if !n.Bounds.IsValid() || matchesAnyClass(n.Class, textFieldClasses) {
			continue
		}
		if isOccludedByBottomDock(n.Bounds, dockTop) {
			continue
		}
		if !matchesAnyExactLabel(n, sendLabels) {
			continue
		}
		score := 10
		if matchesAnyClass(n.Class, []string{"android.widget.Button", "button"}) {
			score += 20
		}
		// Break ties in favor of the latest node in tree order (composer sits
		// after the scrollable message timeline).
		if score >= sendBestScore {
			sendBestScore = score
			sendIdx = i
		}
	}

	type candidate struct {
		idx  int
		node UINode
	}
	var candidates []candidate
	for i, n := range nodes {
		if !n.Bounds.IsValid() || !n.Enabled || !matchesAnyClass(n.Class, textFieldClasses) {
			continue
		}
		if isOccludedByBottomDock(n.Bounds, dockTop) {
			continue
		}
		candidates = append(candidates, candidate{idx: i, node: n})
	}
	if len(candidates) == 0 {
		return -1, false
	}

	if sendIdx >= 0 {
		sendBounds := nodes[sendIdx].Bounds
		maxGap := effectiveH / 6
		if maxGap < 96 {
			maxGap = 96
		}

		// 2a. Standard Room Chat composer island: TextAreaBase precedes Send in
		// the UI tree and sits directly above Send's action rail. Selecting the
		// last matching EditText before sendIdx guarantees viewComposer wins over
		// any earlier unclipped EditText inside ui.Scroll even if bounds overlap.
		bestAboveIdx := -1
		for _, cand := range candidates {
			if cand.idx >= sendIdx {
				continue
			}
			b := cand.node.Bounds
			if b.Top >= sendBounds.Top || b.Bottom > sendBounds.Top+16 {
				continue
			}
			gap := sendBounds.Top - b.Bottom
			if gap < 0 {
				gap = 0
			}
			if gap <= maxGap {
				bestAboveIdx = cand.idx
			}
		}
		if bestAboveIdx >= 0 {
			return bestAboveIdx, true
		}

		// 2b. Single-row composer fallback: EditText preceding Send on roughly
		// the same horizontal band to the left of Send.
		bestBesideIdx := -1
		for _, cand := range candidates {
			if cand.idx >= sendIdx {
				continue
			}
			b := cand.node.Bounds
			_, cy := b.Center()
			if b.Left < sendBounds.Left && cy >= sendBounds.Top-16 && cy <= sendBounds.Bottom+16 {
				bestBesideIdx = cand.idx
			}
		}
		if bestBesideIdx >= 0 {
			return bestBesideIdx, true
		}

		// 2c. Broader above-Send fallback (never select an EditText below Send,
		// which can only be an unclipped scrolled message node behind the dock).
		bestPrecedingIdx := -1
		for _, cand := range candidates {
			if cand.idx >= sendIdx {
				continue
			}
			_, cy := cand.node.Bounds.Center()
			if cy < sendBounds.Bottom {
				bestPrecedingIdx = cand.idx
			}
		}
		if bestPrecedingIdx >= 0 {
			return bestPrecedingIdx, true
		}
		return -1, false
	}

	// 3. Fallback when Send is absent: restrict to the lower half above the dock
	// and pick the last EditText in tree order so top search bars and earlier
	// in-feed fields are avoided.
	minTopY := effectiveH / 2
	bestLowerIdx := -1
	for _, cand := range candidates {
		if cand.node.Bounds.Top >= minTopY {
			bestLowerIdx = cand.idx
		}
	}
	if bestLowerIdx >= 0 {
		return bestLowerIdx, true
	}
	return -1, false
}

type queryWaitResult struct {
	node            UINode
	nodes           []UINode
	rawXML          string
	emptyTreePolls  int
	retapCount      int
	recoveryChannel string // "", "uiautomator", "automation_client"
	autoNodes       []AutomationNode
}

// waitForQueryDualChannel waits deterministically for q to match via Android
// UIAutomator, with empty-tree backoff, ANR/process-exit fail-fast, optional
// dropped-tap retap on retryTapQuery, optional scroll nudge on swipeOnMiss, and
// strict dual-channel verification via MyGo's AutomationClient when available.
func (r *Runner) waitForQueryDualChannel(
	ctx context.Context,
	stepLabel string,
	q NodeQuery,
	timeout time.Duration,
	autoClient *AutomationClient,
	retryTapQuery *NodeQuery,
	swipeOnMiss func(),
) (queryWaitResult, error) {
	wantTexts := append(append([]string(nil), q.ExactTexts...), q.ContainsTexts...)
	if len(wantTexts) == 0 && len(q.Classes) > 0 {
		wantTexts = q.Classes
	}
	return r.waitForMatcherDualChannel(
		ctx,
		stepLabel,
		fmt.Sprintf("%v", wantTexts),
		func(nodes []UINode, _ bool) (UINode, bool) {
			return FindNode(nodes, q)
		},
		timeout,
		autoClient,
		retryTapQuery,
		swipeOnMiss,
	)
}

func (r *Runner) waitForMatcherDualChannel(
	ctx context.Context,
	stepLabel string,
	wantDesc string,
	match func(nodes []UINode, fromAutomation bool) (UINode, bool),
	timeout time.Duration,
	autoClient *AutomationClient,
	retryTapQuery *NodeQuery,
	swipeOnMiss func(),
) (queryWaitResult, error) {
	if timeout <= 0 {
		timeout = r.Cfg.StepTimeout
	}
	startedAt := time.Now()
	deadline := startedAt.Add(timeout)
	emptyBackoff := r.PollInterval * 2
	if emptyBackoff > 1500*time.Millisecond {
		emptyBackoff = 1500 * time.Millisecond
	}
	if emptyBackoff <= 0 {
		emptyBackoff = r.PollInterval
	}

	var (
		res                     queryWaitResult
		lastNodes               []UINode
		lastErr                 error
		consecutiveEmpty        int
		nonMatchingVisiblePolls int
		focusNudged             bool
		swipedOnce              bool
	)

	checkProcessAlive := func() error {
		pids, pidErr := r.ADB.PIDOf(ctx, r.Cfg.PackageID)
		if pidErr != nil || len(pids) == 0 {
			return fmt.Errorf("app process %s exited during %s", r.Cfg.PackageID, stepLabel)
		}
		return nil
	}

	verifyViaAutomation := func() (UINode, []UINode, []AutomationNode, bool) {
		if autoClient == nil {
			return UINode{}, nil, nil, false
		}
		aNodes, aErr := autoClient.Tree()
		if aErr != nil || len(aNodes) == 0 {
			return UINode{}, nil, nil, false
		}
		uiNodes := AutomationNodesToUINodes(aNodes, r.Cfg.PackageID)
		matchedNode, matched := match(uiNodes, true)
		return matchedNode, uiNodes, aNodes, matched
	}

	for {
		nodes, rawXML, err := r.dumpNodes(ctx)
		if err == nil {
			lastNodes = nodes
			res.rawXML = rawXML

			if IsANRDialogVisible(nodes) {
				res.nodes = nodes
				return res, fmt.Errorf("Android ANR dialog visible during %s (visible: %v)", stepLabel, VisibleLabels(nodes, 15))
			}

			if matchedNode, ok := match(nodes, false); ok {
				res.node = matchedNode
				res.nodes = nodes
				if res.emptyTreePolls > 0 {
					res.recoveryChannel = "uiautomator"
				}
				return res, nil
			}

			if !HasPackage(nodes, r.Cfg.PackageID) {
				if aliveErr := checkProcessAlive(); aliveErr != nil {
					res.nodes = nodes
					return res, aliveErr
				}
				if !focusNudged {
					focusNudged = true
					_, _ = r.ADB.StartMain(ctx, r.Cfg.Component(), r.Cfg.AutomationSocket)
					r.sleep(ctx, r.SettleDelay)
					if time.Now().Before(deadline) {
						continue
					}
					break
				}
			}

			if !HasVisibleContent(nodes) {
				res.emptyTreePolls++
				consecutiveEmpty++
				nonMatchingVisiblePolls = 0

				if consecutiveEmpty >= 2 {
					if aliveErr := checkProcessAlive(); aliveErr != nil {
						res.nodes = nodes
						return res, aliveErr
					}
					if matchedNode, uiNodes, aNodes, matched := verifyViaAutomation(); len(aNodes) > 0 {
						res.autoNodes = aNodes
						if matched {
							res.node = matchedNode
							res.nodes = uiNodes
							res.recoveryChannel = "automation_client"
							return res, nil
						}
					}
				}
				if !time.Now().Before(deadline) {
					break
				}
				r.sleep(ctx, emptyBackoff)
				continue
			}

			consecutiveEmpty = 0
			nonMatchingVisiblePolls++
			if retryTapQuery != nil && HasPackage(nodes, r.Cfg.PackageID) && nonMatchingVisiblePolls >= 2 && res.retapCount < 2 {
				if retryNode, ok := FindNode(nodes, *retryTapQuery); ok {
					res.retapCount++
					nonMatchingVisiblePolls = 0
					rx, ry := retryNode.Bounds.Center()
					_ = r.ADB.Tap(ctx, rx, ry)
					if !time.Now().Before(deadline) {
						break
					}
					r.sleep(ctx, r.SettleDelay)
					continue
				}
			}
			if swipeOnMiss != nil && !swipedOnce && HasPackage(nodes, r.Cfg.PackageID) && time.Since(startedAt) >= timeout/2 {
				swipedOnce = true
				swipeOnMiss()
				r.sleep(ctx, r.SettleDelay)
				if time.Now().Before(deadline) {
					continue
				}
				break
			}
		} else {
			lastErr = err
			res.emptyTreePolls++
			consecutiveEmpty++
			nonMatchingVisiblePolls = 0

			if consecutiveEmpty >= 2 {
				if aliveErr := checkProcessAlive(); aliveErr != nil {
					res.nodes = lastNodes
					return res, aliveErr
				}
				if matchedNode, uiNodes, aNodes, matched := verifyViaAutomation(); len(aNodes) > 0 {
					res.autoNodes = aNodes
					if matched {
						res.node = matchedNode
						res.nodes = uiNodes
						res.recoveryChannel = "automation_client"
						return res, nil
					}
				}
			}
			if !time.Now().Before(deadline) {
				break
			}
			r.sleep(ctx, emptyBackoff)
			continue
		}

		if !time.Now().Before(deadline) {
			break
		}
		r.sleep(ctx, r.PollInterval)
	}

	if autoClient != nil && (len(lastNodes) == 0 || !HasVisibleContent(lastNodes)) {
		if aliveErr := checkProcessAlive(); aliveErr != nil {
			res.nodes = lastNodes
			return res, aliveErr
		}
		if matchedNode, uiNodes, aNodes, matched := verifyViaAutomation(); len(aNodes) > 0 {
			res.autoNodes = aNodes
			if matched {
				res.node = matchedNode
				res.nodes = uiNodes
				res.recoveryChannel = "automation_client"
				return res, nil
			}
		}
	}

	res.nodes = lastNodes
	if len(res.autoNodes) > 0 {
		autoVis := VisibleLabels(AutomationNodesToUINodes(res.autoNodes, r.Cfg.PackageID), 15)
		return res, fmt.Errorf("%s timed out waiting for %s (visible: %v, packages: %v, empty_tree_polls: %d, automation_visible: %v)",
			stepLabel, wantDesc, VisibleLabels(lastNodes, 15), VisiblePackages(lastNodes, 5), res.emptyTreePolls, autoVis)
	}
	if len(lastNodes) > 0 {
		vis := VisibleLabels(lastNodes, 15)
		if len(vis) == 0 {
			return res, fmt.Errorf("%s timed out waiting for %s (visible: %v, packages: %v, empty_tree_polls: %d)",
				stepLabel, wantDesc, vis, VisiblePackages(lastNodes, 5), res.emptyTreePolls)
		}
		return res, fmt.Errorf("%s timed out waiting for %s (visible: %v)", stepLabel, wantDesc, vis)
	}
	if lastErr != nil {
		return res, fmt.Errorf("%s timed out dumping UI hierarchy: %w", stepLabel, lastErr)
	}
	return res, fmt.Errorf("%s timed out waiting for %s", stepLabel, wantDesc)
}

func (r *Runner) tapNodeOrAutomation(
	ctx context.Context,
	res queryWaitResult,
	q NodeQuery,
	autoClient *AutomationClient,
) error {
	if res.recoveryChannel == "automation_client" && autoClient != nil && len(res.autoNodes) > 0 {
		if aNode, ok := FindAutomationNode(res.autoNodes, r.Cfg.PackageID, q); ok && aNode.ID != "" {
			return autoClient.Press(aNode.ID)
		}
	}
	cx, cy := res.node.Bounds.Center()
	return r.ADB.Tap(ctx, cx, cy)
}

func (r *Runner) tapChatComposerOrAutomation(
	ctx context.Context,
	res queryWaitResult,
	autoClient *AutomationClient,
) error {
	if res.recoveryChannel == "automation_client" && autoClient != nil && len(res.autoNodes) > 0 {
		if aNode, ok := FindChatComposerAutomationNode(res.autoNodes, r.Cfg.PackageID); ok && aNode.ID != "" {
			return autoClient.Press(aNode.ID)
		}
	}
	cx, cy := res.node.Bounds.Center()
	return r.ADB.Tap(ctx, cx, cy)
}

func (r *Runner) tapRoomsTab(ctx context.Context, screenH int, autoClient *AutomationClient) error {
	err := r.tapNavTab(ctx, "tab.rooms", screenH)
	if err == nil {
		return nil
	}
	if autoClient != nil {
		if aNodes, aErr := autoClient.Tree(); aErr == nil && len(aNodes) > 0 {
			tabQuery := NodeQuery{
				ExactTexts:      LocalizedLabels("tab.rooms"),
				PreferClickable: true,
			}
			if aNode, ok := FindAutomationNode(aNodes, r.Cfg.PackageID, tabQuery); ok && aNode.ID != "" {
				if pressErr := autoClient.Press(aNode.ID); pressErr == nil {
					return nil
				}
			}
		}
	}
	return err
}

func (r *Runner) runRoomChatStep(ctx context.Context, gw *Gateway, screenW, screenH int, started time.Time) (StepResult, error) {
	autoClient, closeAuto := r.openAutomationClient(ctx)
	defer closeAuto()

	pingMsg := strings.TrimSpace(r.ChatPingText)
	if pingMsg == "" {
		pingMsg = fmt.Sprintf("%s-%04d", RoomChatPingPrefix, started.Unix()%10000)
	}

	var (
		artifacts           []string
		totalEmptyPolls     int
		totalRetaps         int
		lastRecoveryChannel string
	)
	metrics := map[string]string{
		"room_id":      SeededRoomID,
		"room_name":    SeededRoomName,
		"ping_message": pingMsg,
	}
	if autoClient != nil {
		metrics["automation_client_connected"] = "true"
	}

	recordWaitMetrics := func(emptyPolls, retaps int, channel string) {
		totalEmptyPolls += emptyPolls
		totalRetaps += retaps
		if channel != "" {
			lastRecoveryChannel = channel
		}
		if totalEmptyPolls > 0 {
			metrics["empty_tree_polls"] = fmt.Sprintf("%d", totalEmptyPolls)
		}
		if totalRetaps > 0 {
			metrics["retap_count"] = fmt.Sprintf("%d", totalRetaps)
		}
		if lastRecoveryChannel != "" {
			metrics["uiautomator_empty_tree_recovered"] = "true"
			metrics["recovery_channel"] = lastRecoveryChannel
		}
	}

	archiveFailure := func(prefix, rawXML string, autoNodes []AutomationNode) {
		if failArts, _ := r.captureArtifact(ctx, prefix, rawXML); len(failArts) > 0 {
			artifacts = append(artifacts, failArts...)
		}
		if len(autoNodes) > 0 {
			if p := r.writeAutomationTreeArtifact(prefix, autoNodes); p != "" {
				artifacts = append(artifacts, p)
			}
		}
	}

	// 1. Return to Rooms tab and confirm seeded Room ("Product Launch") is visible.
	roomRowQ := roomRowNodeQuery(SeededRoomName)
	if err := r.tapRoomsTab(ctx, screenH, autoClient); err != nil {
		return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("return to tab.rooms: %w", err)
	}
	r.sleep(ctx, r.SettleDelay)

	roomsTabRes, err := r.waitForTabContent(ctx, "tab.rooms", roomRowQ, screenH, r.Cfg.StepTimeout, autoClient)
	recordWaitMetrics(roomsTabRes.emptyTreePolls, roomsTabRes.retapCount, roomsTabRes.recoveryChannel)
	if err != nil {
		archiveFailure("09-rooms-return-failed", roomsTabRes.rawXML, roomsTabRes.autoNodes)
		return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("seeded room %q not visible after returning to Rooms: %w", SeededRoomName, err)
	}

	// 2. Toggle v0.3.3 Sort & Organize mode (Smart Default -> Running First) and verify promotion + cloud sync.
	orgQ := organizeButtonQuery()
	orgRes := queryWaitResult{
		nodes:           roomsTabRes.nodes,
		rawXML:          roomsTabRes.rawXML,
		recoveryChannel: roomsTabRes.recoveryChannel,
		autoNodes:       roomsTabRes.autoNodes,
	}
	if n, ok := FindNode(roomsTabRes.nodes, orgQ); ok {
		orgRes.node = n
	} else {
		orgWaitTimeout := r.Cfg.StepTimeout / 3
		if orgWaitTimeout < 5*time.Second {
			orgWaitTimeout = 5 * time.Second
		}
		orgRes, err = r.waitForQueryDualChannel(ctx, "find Sort & Organize button", orgQ, orgWaitTimeout, autoClient, nil, nil)
		recordWaitMetrics(orgRes.emptyTreePolls, orgRes.retapCount, orgRes.recoveryChannel)
		if err != nil {
			archiveFailure("09-rooms-organize-btn-failed", orgRes.rawXML, orgRes.autoNodes)
			return StepResult{Artifacts: artifacts, Metrics: metrics}, err
		}
	}

	if err := r.tapNodeOrAutomation(ctx, orgRes, orgQ, autoClient); err != nil {
		return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("tap Sort & Organize button: %w", err)
	}
	r.sleep(ctx, r.SettleDelay)

	runningFirstQ := NodeQuery{
		ExactTexts:       LocalizedLabels("rooms.org.sort_running_first"),
		PreferClickable:  true,
		RequireClickable: true,
		RequireEnabled:   true,
	}
	sheetRes, err := r.waitForQueryDualChannel(ctx, "open Sort & Organize sheet", runningFirstQ, r.Cfg.StepTimeout, autoClient, &orgQ, nil)
	recordWaitMetrics(sheetRes.emptyTreePolls, sheetRes.retapCount, sheetRes.recoveryChannel)
	if err != nil {
		archiveFailure("09-rooms-organize-sheet-failed", sheetRes.rawXML, sheetRes.autoNodes)
		return StepResult{Artifacts: artifacts, Metrics: metrics}, err
	}

	if err := r.tapNodeOrAutomation(ctx, sheetRes, runningFirstQ, autoClient); err != nil {
		return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("select Running First sort mode: %w", err)
	}
	r.sleep(ctx, r.SettleDelay)

	sortIndicatorQ := activeSortRunningFirstQuery()
	sortedRes, err := r.waitForQueryDualChannel(ctx, "verify Running First sort indicator", sortIndicatorQ, r.Cfg.StepTimeout, autoClient, &runningFirstQ, nil)
	recordWaitMetrics(sortedRes.emptyTreePolls, sortedRes.retapCount, sortedRes.recoveryChannel)
	if err != nil {
		archiveFailure("09-rooms-running-first-failed", sortedRes.rawXML, sortedRes.autoNodes)
		return StepResult{Artifacts: artifacts, Metrics: metrics}, err
	}
	metrics["sort_mode_toggled"] = "running-first"

	if _, ok := FindNode(sortedRes.nodes, runningSectionHeaderQuery()); ok {
		metrics["running_section_visible"] = "true"
	}

	launchNode, hasLaunch := FindNode(sortedRes.nodes, roomRowQ)
	if !hasLaunch {
		launchRes, launchErr := r.waitForQueryDualChannel(ctx, "locate promoted room row", roomRowQ, r.Cfg.StepTimeout/2, autoClient, nil, nil)
		recordWaitMetrics(launchRes.emptyTreePolls, launchRes.retapCount, launchRes.recoveryChannel)
		if launchErr != nil {
			archiveFailure("09-rooms-running-first-failed", launchRes.rawXML, launchRes.autoNodes)
			return StepResult{Artifacts: artifacts, Metrics: metrics}, launchErr
		}
		sortedRes = launchRes
		launchNode = launchRes.node
	}
	if opsNode, hasOps := FindNode(sortedRes.nodes, roomRowNodeQuery(SecondarySeededRoomName)); hasOps {
		if launchNode.Bounds.Top >= opsNode.Bounds.Top {
			archiveFailure("09-rooms-running-first-order-failed", sortedRes.rawXML, sortedRes.autoNodes)
			return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf(
				"Running First did not promote %q (top=%d) above %q (top=%d)",
				SeededRoomName, launchNode.Bounds.Top, SecondarySeededRoomName, opsNode.Bounds.Top,
			)
		}
		metrics["running_first_promoted"] = "true"
	}

	syncTimeout := 8 * time.Second
	if r.Cfg.StepTimeout > 0 && r.Cfg.StepTimeout < syncTimeout {
		syncTimeout = r.Cfg.StepTimeout
	}
	if err := r.waitForCondition(ctx, syncTimeout, func() bool {
		return gw.HasSyncedSidebarOrg("running-first")
	}); err != nil {
		archiveFailure("09-rooms-org-sync-failed", sortedRes.rawXML, sortedRes.autoNodes)
		return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf(
			"sidebar-organization cloud sync not observed for sort_mode=running-first (endpoints=%v): %w",
			gw.RequestedEndpoints(), err,
		)
	}
	metrics["sidebar_org_synced"] = "true"

	if len(sortedRes.autoNodes) > 0 {
		if p := r.writeAutomationTreeArtifact("09-rooms-running-first", sortedRes.autoNodes); p != "" {
			artifacts = append(artifacts, p)
		}
	}
	artsSort, _, capErr := r.captureAndVerify(ctx, "09-rooms-running-first", sortedRes.rawXML)
	artifacts = append(artifacts, artsSort...)
	if capErr != nil {
		return StepResult{Artifacts: artifacts, Metrics: metrics}, capErr
	}

	// 3. Tap into seeded Room ("Product Launch") and verify historical messages render.
	launchTapRes := sortedRes
	launchTapRes.node = launchNode
	if err := r.tapNodeOrAutomation(ctx, launchTapRes, roomRowQ, autoClient); err != nil {
		return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("tap room %q: %w", SeededRoomName, err)
	}
	r.sleep(ctx, r.SettleDelay)

	historyQ := NodeQuery{
		ContainsTexts: []string{
			SeededRoomHistorySnippet,
			"Ready to review the release checklist.",
		},
		ExcludeClasses: textFieldClasses,
	}
	chatRes, err := r.waitForQueryDualChannel(ctx, "open room chat history", historyQ, r.Cfg.StepTimeout, autoClient, &roomRowQ, nil)
	recordWaitMetrics(chatRes.emptyTreePolls, chatRes.retapCount, chatRes.recoveryChannel)
	if err != nil {
		archiveFailure("10-room-chat-history-failed", chatRes.rawXML, chatRes.autoNodes)
		return StepResult{Artifacts: artifacts, Metrics: metrics}, err
	}
	if err := r.waitForCondition(ctx, syncTimeout, func() bool {
		return gw.HasFetchedRoomMessages(SeededRoomID)
	}); err != nil {
		archiveFailure("10-room-chat-history-failed", chatRes.rawXML, chatRes.autoNodes)
		return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf(
			"gateway did not observe GET /v0/rooms/%s/messages (endpoints=%v): %w",
			SeededRoomID, gw.RequestedEndpoints(), err,
		)
	}
	metrics["history_loaded"] = "true"

	if len(chatRes.autoNodes) > 0 {
		if p := r.writeAutomationTreeArtifact("10-room-chat-history", chatRes.autoNodes); p != "" {
			artifacts = append(artifacts, p)
		}
	}
	artsHist, _, capErr := r.captureAndVerify(ctx, "10-room-chat-history", chatRes.rawXML)
	artifacts = append(artifacts, artsHist...)
	if capErr != nil {
		return StepResult{Artifacts: artifacts, Metrics: metrics}, capErr
	}

	// 4. Focus the message composer, type pingMsg via ADB input text, and tap Send.
	sendBtnQ := NodeQuery{
		ExactTexts:       LocalizedLabels("chat.send"),
		PreferClickable:  true,
		RequireClickable: true,
		RequireEnabled:   true,
	}

	findComposer := func(nodes []UINode, fromAutomation bool) (UINode, bool) {
		if fromAutomation {
			return FindChatComposerNode(nodes, 0)
		}
		return FindChatComposerNode(nodes, screenH)
	}

	var sendBtnRes queryWaitResult
	sendReady := false
	currentRes := chatRes

	for attempt := 0; attempt < 3 && !sendReady; attempt++ {
		compNode, ok := findComposer(currentRes.nodes, currentRes.recoveryChannel == "automation_client")
		compRes := currentRes
		if ok {
			compRes.node = compNode
		} else {
			var compErr error
			compRes, compErr = r.waitForMatcherDualChannel(
				ctx,
				"locate message composer",
				fmt.Sprintf("%v", textFieldClasses),
				findComposer,
				r.Cfg.StepTimeout/2,
				autoClient,
				nil,
				nil,
			)
			recordWaitMetrics(compRes.emptyTreePolls, compRes.retapCount, compRes.recoveryChannel)
			if compErr != nil {
				archiveFailure("11-room-chat-composer-failed", compRes.rawXML, compRes.autoNodes)
				return StepResult{Artifacts: artifacts, Metrics: metrics}, compErr
			}
			compNode = compRes.node
			currentRes = compRes
		}
		metrics["composer_bounds"] = fmt.Sprintf("[%d,%d][%d,%d]",
			compNode.Bounds.Left, compNode.Bounds.Top, compNode.Bounds.Right, compNode.Bounds.Bottom)

		// Tap/press composer to focus MyGo TextAreaBase, then type only if empty to avoid duplicate text.
		if err := r.tapChatComposerOrAutomation(ctx, compRes, autoClient); err != nil {
			return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("tap message composer: %w", err)
		}
		r.sleep(ctx, r.SettleDelay)

		alreadyHasText := strings.Contains(compNode.Text, pingMsg) || strings.Contains(compNode.ContentDesc, pingMsg)
		if !alreadyHasText {
			if freshNodes, freshXML, dumpErr := r.dumpNodes(ctx); dumpErr == nil && HasVisibleContent(freshNodes) {
				currentRes.nodes = freshNodes
				currentRes.rawXML = freshXML
				currentRes.recoveryChannel = ""
				if fn, fOK := findComposer(freshNodes, false); fOK {
					alreadyHasText = strings.Contains(fn.Text, pingMsg) || strings.Contains(fn.ContentDesc, pingMsg)
				}
			}
		}
		if !alreadyHasText {
			if err := r.ADB.InputText(ctx, pingMsg); err != nil {
				return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("input message text %q: %w", pingMsg, err)
			}
			r.sleep(ctx, r.SettleDelay)
		}

		sendWait := r.Cfg.StepTimeout / 3
		if sendWait < 3*time.Second {
			sendWait = 3 * time.Second
		}
		if sendWait > 8*time.Second {
			sendWait = 8 * time.Second
		}
		sendBtnRes, err = r.waitForQueryDualChannel(ctx, "wait for enabled Send button", sendBtnQ, sendWait, autoClient, nil, nil)
		recordWaitMetrics(sendBtnRes.emptyTreePolls, sendBtnRes.retapCount, sendBtnRes.recoveryChannel)
		if err == nil {
			sendReady = true
			break
		}
		if len(sendBtnRes.nodes) > 0 {
			currentRes = sendBtnRes
		} else if sendBtnRes.rawXML != "" {
			currentRes.rawXML = sendBtnRes.rawXML
		}
	}

	if !sendReady {
		archiveFailure("11-room-chat-send-btn-failed", currentRes.rawXML, currentRes.autoNodes)
		return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("Send button did not become enabled after entering %q: %w", pingMsg, err)
	}

	if err := r.tapNodeOrAutomation(ctx, sendBtnRes, sendBtnQ, autoClient); err != nil {
		return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("tap Send button: %w", err)
	}
	r.sleep(ctx, r.SettleDelay)

	// 5a. Backend verification: confirm TLS 1.3 FakeServer received POST /v0/rooms/room_general/messages with pingMsg.
	postStart := time.Now()
	postDeadline := postStart.Add(r.Cfg.StepTimeout)
	sendRetaps := 0
	var lastPostXML string
	for time.Now().Before(postDeadline) {
		if gw.HasPostedRoomMessage(SeededRoomID, pingMsg) {
			break
		}
		if time.Since(postStart) >= r.SettleDelay*2 {
			nodes, rawXML, dumpErr := r.dumpNodes(ctx)
			if dumpErr == nil {
				lastPostXML = rawXML
				if IsANRDialogVisible(nodes) {
					archiveFailure("11-room-chat-send-anr", rawXML, nil)
					return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("Android ANR dialog visible after tapping Send (visible: %v)", VisibleLabels(nodes, 15))
				}
				if !HasPackage(nodes, r.Cfg.PackageID) || !HasVisibleContent(nodes) {
					if pids, pidErr := r.ADB.PIDOf(ctx, r.Cfg.PackageID); pidErr != nil || len(pids) == 0 {
						return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("app process %s exited after tapping Send", r.Cfg.PackageID)
					}
				}
				if sendRetaps < 2 {
					if retrySend, ok := FindNode(nodes, sendBtnQ); ok {
						sendRetaps++
						metrics["send_retap_count"] = fmt.Sprintf("%d", sendRetaps)
						sx, sy := retrySend.Bounds.Center()
						_ = r.ADB.Tap(ctx, sx, sy)
						r.sleep(ctx, r.SettleDelay)
						continue
					}
				}
			}
		}
		r.sleep(ctx, r.PollInterval)
	}
	if !gw.HasPostedRoomMessage(SeededRoomID, pingMsg) {
		if lastPostXML == "" {
			_, lastPostXML, _ = r.dumpNodes(ctx)
		}
		archiveFailure("11-room-chat-backend-failed", lastPostXML, nil)
		return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf(
			"gateway did not receive POST /v0/rooms/%s/messages containing %q (endpoints=%v, stored=%d)",
			SeededRoomID, pingMsg, gw.RequestedEndpoints(), len(gw.RoomMessages(SeededRoomID)),
		)
	}
	metrics["backend_message_posted"] = "true"

	// 5b. Frontend verification: confirm pingMsg echoes visibly in a non-EditText message node.
	sentEchoQ := NodeQuery{
		ContainsTexts:  []string{pingMsg},
		ExcludeClasses: textFieldClasses,
	}
	scrollFeedDown := func() {
		_ = r.ADB.Swipe(ctx, screenW/2, screenH*50/100, screenW/2, screenH*28/100, 220)
	}
	echoRes, err := r.waitForQueryDualChannel(ctx, "verify sent message echo in chat feed", sentEchoQ, r.Cfg.StepTimeout, autoClient, nil, scrollFeedDown)
	recordWaitMetrics(echoRes.emptyTreePolls, echoRes.retapCount, echoRes.recoveryChannel)
	if err != nil {
		archiveFailure("11-room-chat-sent-failed", echoRes.rawXML, echoRes.autoNodes)
		return StepResult{Artifacts: artifacts, Metrics: metrics}, err
	}
	metrics["frontend_message_visible"] = "true"

	if len(echoRes.autoNodes) > 0 {
		if p := r.writeAutomationTreeArtifact("11-room-chat-sent", echoRes.autoNodes); p != "" {
			artifacts = append(artifacts, p)
		}
	}
	artsSent, statsSent, capErr := r.captureAndVerify(ctx, "11-room-chat-sent", echoRes.rawXML)
	artifacts = append(artifacts, artsSent...)
	if capErr != nil {
		return StepResult{Artifacts: artifacts, Metrics: metrics}, capErr
	}
	metrics["sent_color_buckets"] = fmt.Sprintf("%d", statsSent.ColorBuckets)

	// 6. Navigate cleanly back to the Rooms list before gateway teardown & logcat audit.
	backQ := NodeQuery{
		ExactTexts:       LocalizedLabels("nav.back"),
		PreferClickable:  true,
		RequireClickable: true,
		RequireEnabled:   true,
		MaxBottomY:       screenH * 35 / 100,
	}
	backRes := echoRes
	if backBtn, ok := FindNode(echoRes.nodes, backQ); ok {
		backRes.node = backBtn
	} else {
		backRes, err = r.waitForQueryDualChannel(ctx, "locate top-bar Back button", backQ, r.Cfg.StepTimeout/2, autoClient, nil, nil)
		recordWaitMetrics(backRes.emptyTreePolls, backRes.retapCount, backRes.recoveryChannel)
		if err != nil {
			archiveFailure("12-rooms-back-failed", backRes.rawXML, backRes.autoNodes)
			return StepResult{Artifacts: artifacts, Metrics: metrics}, err
		}
	}
	if err := r.tapNodeOrAutomation(ctx, backRes, backQ, autoClient); err != nil {
		return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("tap Back button: %w", err)
	}
	r.sleep(ctx, r.SettleDelay)

	returnRes, err := r.waitForQueryDualChannel(ctx, "return to Rooms list", roomRowQ, r.Cfg.StepTimeout, autoClient, &backQ, nil)
	recordWaitMetrics(returnRes.emptyTreePolls, returnRes.retapCount, returnRes.recoveryChannel)
	if err != nil {
		archiveFailure("12-rooms-return-failed", returnRes.rawXML, returnRes.autoNodes)
		return StepResult{Artifacts: artifacts, Metrics: metrics}, err
	}
	metrics["returned_to_rooms"] = "true"

	detail := fmt.Sprintf("verified Running First sort + cloud sync, opened %q history, sent & echoed %q (buckets=%d)", SeededRoomName, pingMsg, statsSent.ColorBuckets)
	if lastRecoveryChannel != "" {
		detail += fmt.Sprintf(", recovered from %d empty accessibility dump(s) via %s", totalEmptyPolls, lastRecoveryChannel)
	}
	return StepResult{
		Detail:    detail,
		Artifacts: artifacts,
		Metrics:   metrics,
	}, nil
}
