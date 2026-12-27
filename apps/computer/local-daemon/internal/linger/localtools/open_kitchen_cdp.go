package localtools

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

const (
	openKitchenCDPTimeout         = 2500 * time.Millisecond
	maxOpenKitchenFrameBytes      = 192 * 1024
	openKitchenJPEGQuality        = 58
	openKitchenJPEGQualityLow     = 36
	openKitchenMaxInputTextLen    = 512
	openKitchenMaxCoord           = 4096
	openKitchenMaxScrollDelta     = 4000
	openKitchenMaxCDPTargetsLen   = 512 * 1024
	openKitchenMaxCDPMessageBytes = 4 * 1024 * 1024
)

type openKitchenCapturedFrame struct {
	DataURL        string
	Width          int
	Height         int
	URL            string
	Title          string
	ViewportWidth  float64
	ViewportHeight float64
}

// OpenKitchenTakeoverInput describes one owner-initiated interactive input
// forwarded into the isolated browser while the session is in user_taking_over.
type OpenKitchenTakeoverInput struct {
	Type   string  `json:"type"`
	X      float64 `json:"x,omitempty"`
	Y      float64 `json:"y,omitempty"`
	DeltaX float64 `json:"delta_x,omitempty"`
	DeltaY float64 `json:"delta_y,omitempty"`
	Button string  `json:"button,omitempty"`
	Text   string  `json:"text,omitempty"`
	Key    string  `json:"key,omitempty"`
}

type cdpPageTarget struct {
	ID                   string `json:"id"`
	Type                 string `json:"type"`
	Title                string `json:"title"`
	URL                  string `json:"url"`
	WebSocketDebuggerURL string `json:"webSocketDebuggerUrl"`
}

func isAllowedOpenKitchenCDPTargetURL(rawURL string) bool {
	trimmed := strings.TrimSpace(rawURL)
	if strings.EqualFold(trimmed, "about:blank") {
		return true
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return false
	}
	scheme := strings.ToLower(parsed.Scheme)
	return (scheme == "http" || scheme == "https") && parsed.Host != ""
}

func listOpenKitchenCDPTargets(ctx context.Context, browserEndpoint string) ([]cdpPageTarget, error) {
	var targets []cdpPageTarget
	err := readOpenKitchenCDPJSON(ctx, browserEndpoint, "/json/list", &targets)
	return targets, err
}

func readOpenKitchenCDPJSON(ctx context.Context, browserEndpoint, route string, result any) error {
	if strings.TrimSpace(browserEndpoint) == "" {
		return errors.New("browser endpoint is empty")
	}
	reqCtx, cancel := context.WithTimeout(ctx, openKitchenCDPTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, strings.TrimRight(browserEndpoint, "/")+route, nil)
	if err != nil {
		return err
	}
	resp, err := (&http.Client{Timeout: openKitchenCDPTimeout}).Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("cdp %s status %d", route, resp.StatusCode)
	}
	return json.NewDecoder(io.LimitReader(resp.Body, openKitchenMaxCDPTargetsLen)).Decode(result)
}

func selectOpenKitchenPageTarget(targets []cdpPageTarget) (*cdpPageTarget, error) {
	var fallback *cdpPageTarget
	for i := range targets {
		t := &targets[i]
		if t.Type != "page" || t.WebSocketDebuggerURL == "" {
			continue
		}
		if !isAllowedOpenKitchenCDPTargetURL(t.URL) {
			continue
		}
		if strings.EqualFold(strings.TrimSpace(t.URL), "about:blank") {
			if fallback == nil {
				fallback = t
			}
			continue
		}
		return t, nil
	}
	if fallback != nil {
		return fallback, nil
	}
	return nil, errors.New("no active browser page target")
}

func discoverOpenKitchenPageTarget(ctx context.Context, browserEndpoint string) (*cdpPageTarget, error) {
	targets, err := listOpenKitchenCDPTargets(ctx, browserEndpoint)
	if err != nil {
		return nil, err
	}
	return selectOpenKitchenPageTarget(targets)
}

func setCDPConnDeadline(conn *websocket.Conn, deadline time.Time) {
	_ = conn.SetReadDeadline(deadline)
	_ = conn.SetWriteDeadline(deadline)
}

func openKitchenCDPCall(ctx context.Context, wsURL string, method string, params map[string]any) (json.RawMessage, error) {
	callCtx, cancel := context.WithTimeout(ctx, openKitchenCDPTimeout)
	defer cancel()
	conn, _, err := websocket.DefaultDialer.DialContext(callCtx, wsURL, nil) //nolint:bodyclose // gorilla/websocket handshake body needs no Close
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	conn.SetReadLimit(openKitchenMaxCDPMessageBytes)
	if deadline, ok := callCtx.Deadline(); ok {
		setCDPConnDeadline(conn, deadline)
	}
	return sendCDPCommandOnConn(conn, 1, method, params)
}

func sendCDPCommandOnConn(conn *websocket.Conn, id int, method string, params map[string]any) (json.RawMessage, error) {
	return sendCDPCommandOnSession(conn, "", id, method, params)
}

func sendCDPCommandOnSession(conn *websocket.Conn, sessionID string, id int, method string, params map[string]any) (json.RawMessage, error) {
	payload := map[string]any{
		"id":     id,
		"method": method,
	}
	if sessionID != "" {
		payload["sessionId"] = sessionID
	}
	if params != nil {
		payload["params"] = params
	}
	if err := conn.WriteJSON(payload); err != nil {
		return nil, err
	}
	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			return nil, err
		}
		var reply struct {
			ID     int             `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  *struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		if json.Unmarshal(data, &reply) != nil || reply.ID != id {
			continue
		}
		if reply.Error != nil {
			return nil, errors.New(reply.Error.Message)
		}
		return reply.Result, nil
	}
}

func captureOpenKitchenFrame(ctx context.Context, browserEndpoint string) (*openKitchenCapturedFrame, error) {
	target, err := discoverOpenKitchenPageTarget(ctx, browserEndpoint)
	if err != nil {
		return nil, err
	}
	callCtx, cancel := context.WithTimeout(ctx, openKitchenCDPTimeout)
	defer cancel()
	conn, _, err := websocket.DefaultDialer.DialContext(callCtx, target.WebSocketDebuggerURL, nil) //nolint:bodyclose // gorilla/websocket handshake body needs no Close
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	conn.SetReadLimit(openKitchenMaxCDPMessageBytes)
	if deadline, ok := callCtx.Deadline(); ok {
		setCDPConnDeadline(conn, deadline)
	}

	vpWidth, vpHeight := 1280.0, 800.0
	if metricsRaw, mErr := sendCDPCommandOnConn(conn, 1, "Page.getLayoutMetrics", nil); mErr == nil {
		var metrics struct {
			CSSVisualViewport struct {
				ClientWidth  float64 `json:"clientWidth"`
				ClientHeight float64 `json:"clientHeight"`
			} `json:"cssVisualViewport"`
			VisualViewport struct {
				ClientWidth  float64 `json:"clientWidth"`
				ClientHeight float64 `json:"clientHeight"`
			} `json:"visualViewport"`
		}
		if json.Unmarshal(metricsRaw, &metrics) == nil {
			if metrics.CSSVisualViewport.ClientWidth > 0 && metrics.CSSVisualViewport.ClientHeight > 0 {
				vpWidth = metrics.CSSVisualViewport.ClientWidth
				vpHeight = metrics.CSSVisualViewport.ClientHeight
			} else if metrics.VisualViewport.ClientWidth > 0 && metrics.VisualViewport.ClientHeight > 0 {
				vpWidth = metrics.VisualViewport.ClientWidth
				vpHeight = metrics.VisualViewport.ClientHeight
			}
		}
	}

	capture := func(id, quality int) (string, error) {
		raw, cErr := sendCDPCommandOnConn(conn, id, "Page.captureScreenshot", map[string]any{
			"format":           "jpeg",
			"quality":          quality,
			"fromSurface":      true,
			"optimizeForSpeed": true,
		})
		if cErr != nil {
			return "", cErr
		}
		var shot struct {
			Data string `json:"data"`
		}
		if err := json.Unmarshal(raw, &shot); err != nil || shot.Data == "" {
			return "", errors.New("empty screenshot data")
		}
		return shot.Data, nil
	}

	encoded, err := capture(2, openKitchenJPEGQuality)
	if err != nil {
		return nil, err
	}
	if decodedLen := base64.StdEncoding.DecodedLen(len(encoded)); decodedLen > maxOpenKitchenFrameBytes {
		if smaller, sErr := capture(3, openKitchenJPEGQualityLow); sErr == nil && base64.StdEncoding.DecodedLen(len(smaller)) <= maxOpenKitchenFrameBytes {
			encoded = smaller
		} else if decodedLen > maxOpenKitchenFrameBytes*2 {
			return nil, errors.New("captured frame exceeds size limit")
		}
	}

	return &openKitchenCapturedFrame{
		DataURL:        "data:image/jpeg;base64," + encoded,
		Width:          int(math.Round(vpWidth)),
		Height:         int(math.Round(vpHeight)),
		URL:            target.URL,
		Title:          target.Title,
		ViewportWidth:  vpWidth,
		ViewportHeight: vpHeight,
	}, nil
}

func bringOpenKitchenTargetToFront(ctx context.Context, browserEndpoint, profileDir string) error {
	target, err := discoverOpenKitchenPageTarget(ctx, browserEndpoint)
	if err != nil {
		return err
	}
	_, err = openKitchenCDPCall(ctx, target.WebSocketDebuggerURL, "Page.bringToFront", nil)
	focusOpenKitchenBrowserWindow(ctx, profileDir)
	return err
}

func validateTakeoverInput(input OpenKitchenTakeoverInput) error {
	switch input.Type {
	case "click", "double_click", "move":
		if math.IsNaN(input.X) || math.IsInf(input.X, 0) || math.IsNaN(input.Y) || math.IsInf(input.Y, 0) ||
			input.X < 0 || input.X > openKitchenMaxCoord || input.Y < 0 || input.Y > openKitchenMaxCoord {
			return errors.New("invalid pointer coordinates")
		}
	case "scroll":
		if math.IsNaN(input.X) || math.IsInf(input.X, 0) || math.IsNaN(input.Y) || math.IsInf(input.Y, 0) ||
			input.X < 0 || input.X > openKitchenMaxCoord || input.Y < 0 || input.Y > openKitchenMaxCoord ||
			math.IsNaN(input.DeltaX) || math.IsInf(input.DeltaX, 0) || math.IsNaN(input.DeltaY) || math.IsInf(input.DeltaY, 0) ||
			math.Abs(input.DeltaX) > openKitchenMaxScrollDelta || math.Abs(input.DeltaY) > openKitchenMaxScrollDelta {
			return errors.New("invalid scroll parameters")
		}
	case "type":
		if len(input.Text) == 0 || len(input.Text) > openKitchenMaxInputTextLen {
			return errors.New("invalid text payload")
		}
	case "key":
		if strings.TrimSpace(input.Key) == "" || len(input.Key) > 32 {
			return errors.New("invalid key name")
		}
	default:
		return errors.New("unsupported input type")
	}
	return nil
}

func dispatchOpenKitchenInput(ctx context.Context, browserEndpoint string, input OpenKitchenTakeoverInput) error {
	if err := validateTakeoverInput(input); err != nil {
		return err
	}
	target, err := discoverOpenKitchenPageTarget(ctx, browserEndpoint)
	if err != nil {
		return err
	}
	callCtx, cancel := context.WithTimeout(ctx, openKitchenCDPTimeout)
	defer cancel()
	conn, _, err := websocket.DefaultDialer.DialContext(callCtx, target.WebSocketDebuggerURL, nil) //nolint:bodyclose // gorilla/websocket handshake body needs no Close
	if err != nil {
		return err
	}
	defer conn.Close()
	conn.SetReadLimit(openKitchenMaxCDPMessageBytes)
	if deadline, ok := callCtx.Deadline(); ok {
		setCDPConnDeadline(conn, deadline)
	}

	button := "left"
	if input.Button == "right" || input.Button == "middle" {
		button = input.Button
	}

	switch input.Type {
	case "move":
		_, err = sendCDPCommandOnConn(conn, 1, "Input.dispatchMouseEvent", map[string]any{
			"type": "mouseMoved",
			"x":    input.X,
			"y":    input.Y,
		})
		return err
	case "click", "double_click":
		clickCount := 1
		if input.Type == "double_click" {
			clickCount = 2
		}
		if _, err = sendCDPCommandOnConn(conn, 1, "Input.dispatchMouseEvent", map[string]any{
			"type": "mouseMoved",
			"x":    input.X,
			"y":    input.Y,
		}); err != nil {
			return err
		}
		if _, err = sendCDPCommandOnConn(conn, 2, "Input.dispatchMouseEvent", map[string]any{
			"type":       "mousePressed",
			"x":          input.X,
			"y":          input.Y,
			"button":     button,
			"clickCount": clickCount,
		}); err != nil {
			return err
		}
		_, err = sendCDPCommandOnConn(conn, 3, "Input.dispatchMouseEvent", map[string]any{
			"type":       "mouseReleased",
			"x":          input.X,
			"y":          input.Y,
			"button":     button,
			"clickCount": clickCount,
		})
		return err
	case "scroll":
		_, err = sendCDPCommandOnConn(conn, 1, "Input.dispatchMouseEvent", map[string]any{
			"type":   "mouseWheel",
			"x":      input.X,
			"y":      input.Y,
			"deltaX": input.DeltaX,
			"deltaY": input.DeltaY,
		})
		return err
	case "type":
		_, err = sendCDPCommandOnConn(conn, 1, "Input.insertText", map[string]any{
			"text": input.Text,
		})
		return err
	case "key":
		key := strings.TrimSpace(input.Key)
		if _, err = sendCDPCommandOnConn(conn, 1, "Input.dispatchKeyEvent", map[string]any{
			"type": "keyDown",
			"key":  key,
		}); err != nil {
			return err
		}
		_, err = sendCDPCommandOnConn(conn, 2, "Input.dispatchKeyEvent", map[string]any{
			"type": "keyUp",
			"key":  key,
		})
		return err
	default:
		return errors.New("unsupported input type")
	}
}

// Browser-level storage access works even if only internal pages are open.
func openKitchenStorageTarget(ctx context.Context, endpoint string, targets []cdpPageTarget) (string, string, error) {
	if page, err := selectOpenKitchenPageTarget(targets); err == nil {
		return page.WebSocketDebuggerURL, "Network.getAllCookies", nil
	}
	var browser cdpPageTarget
	if err := readOpenKitchenCDPJSON(ctx, endpoint, "/json/version", &browser); err != nil {
		return "", "", err
	}
	if browser.WebSocketDebuggerURL == "" {
		return "", "", errors.New("missing browser CDP endpoint")
	}
	return browser.WebSocketDebuggerURL, "Storage.getCookies", nil
}

// inspectOpenKitchenCookieDomains queries CDP and returns
// strictly sanitized domain cookie counts (never cookie names or values).
func inspectOpenKitchenCookieDomains(ctx context.Context, browserEndpoint string) (map[string]int, error) {
	targets, err := listOpenKitchenCDPTargets(ctx, browserEndpoint)
	if err != nil {
		return nil, err
	}
	wsURL, method, err := openKitchenStorageTarget(ctx, browserEndpoint, targets)
	if err != nil {
		return nil, err
	}
	raw, err := openKitchenCDPCall(ctx, wsURL, method, nil)
	if err != nil {
		return nil, err
	}
	var payload struct {
		Cookies []struct {
			Domain string `json:"domain"`
		} `json:"cookies"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, err
	}
	counts := map[string]int{}
	for _, cookie := range payload.Cookies {
		host := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(cookie.Domain)), ".")
		if host == "" {
			continue
		}
		if domain := sanitizeOpenKitchenHost(host); domain != "" {
			counts[domain]++
		}
	}
	return counts, nil
}

// clearOpenKitchenSiteViaCDP clears cookies and site storage for domain and all
// discovered matching subdomains inside a running managed browser without
// touching other domains.
func clearOpenKitchenSiteViaCDP(ctx context.Context, browserEndpoint, domain string, extraOrigins ...string) (resultErr error) {
	if !isValidRFC1123Domain(domain) {
		return errors.New("invalid site domain")
	}
	targets, err := listOpenKitchenCDPTargets(ctx, browserEndpoint)
	if err != nil {
		return err
	}
	wsURL, cookieMethod, err := openKitchenStorageTarget(ctx, browserEndpoint, targets)
	if err != nil {
		return err
	}
	callCtx, cancel := context.WithTimeout(ctx, openKitchenCDPTimeout)
	defer cancel()
	conn, _, err := websocket.DefaultDialer.DialContext(callCtx, wsURL, nil) //nolint:bodyclose // gorilla/websocket handshake body needs no Close
	if err != nil {
		return err
	}
	defer conn.Close()
	conn.SetReadLimit(openKitchenMaxCDPMessageBytes)
	if deadline, ok := callCtx.Deadline(); ok {
		setCDPConnDeadline(conn, deadline)
	}

	seenOrigins := map[string]bool{}
	origins := make([]string, 0, 8)
	addOrigin := func(rawOrigin string) {
		trimmed := strings.TrimRight(strings.TrimSpace(rawOrigin), "/")
		if trimmed == "" {
			return
		}
		parsed, pErr := url.Parse(trimmed)
		if pErr != nil {
			return
		}
		scheme := strings.ToLower(parsed.Scheme)
		if scheme != "http" && scheme != "https" {
			return
		}
		host := strings.ToLower(strings.TrimSpace(parsed.Hostname()))
		if !hostMatchesManagedDomain(host, domain) {
			return
		}
		normalized := scheme + "://" + formatOriginHostPort(scheme, host, parsed.Port())
		if seenOrigins[normalized] {
			return
		}
		seenOrigins[normalized] = true
		origins = append(origins, normalized)
	}

	addOrigin("https://" + domain)
	addOrigin("https://www." + domain)
	addOrigin("http://" + domain)
	addOrigin("http://www." + domain)
	for _, t := range targets {
		addOrigin(t.URL)
	}
	for _, extra := range extraOrigins {
		addOrigin(extra)
	}

	nextID := 0
	sessionID := ""
	call := func(method string, params map[string]any, result any) error {
		nextID++
		raw, err := sendCDPCommandOnSession(conn, sessionID, nextID, method, params)
		if err != nil {
			return fmt.Errorf("%s: %w", method, err)
		}
		if result != nil {
			if err := json.Unmarshal(raw, result); err != nil {
				return fmt.Errorf("%s: %w", method, err)
			}
		}
		return nil
	}

	var targetReply struct {
		TargetInfos []cdpPageTarget `json:"targetInfos"`
	}
	if err := call("Target.getTargets", nil, &targetReply); err != nil {
		return err
	}
	for _, info := range targetReply.TargetInfos {
		addOrigin(info.URL)
	}

	// Cookie hosts can identify closed tabs. Only ask for the fields used to
	// identify which cookies to delete, never their values.
	type cdpCookie struct {
		Name       string `json:"name"`
		Domain     string `json:"domain"`
		Path       string `json:"path"`
		SourcePort int    `json:"sourcePort"`
	}
	var payload struct {
		Cookies []cdpCookie `json:"cookies"`
	}
	if err := call(cookieMethod, nil, &payload); err != nil {
		return err
	}
	var matchedCookies []cdpCookie
	for _, cookie := range payload.Cookies {
		host := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(cookie.Domain)), ".")
		if !hostMatchesManagedDomain(host, domain) {
			continue
		}
		matchedCookies = append(matchedCookies, cookie)
		addOrigin("https://" + host)
		addOrigin("http://" + host)
		if cookie.SourcePort > 0 && cookie.SourcePort != 80 && cookie.SourcePort != 443 {
			addOrigin(fmt.Sprintf("https://%s:%d", host, cookie.SourcePort))
			addOrigin(fmt.Sprintf("http://%s:%d", host, cookie.SourcePort))
		}
	}

	if cookieMethod == "Storage.getCookies" {
		// Chromium needs a page storage partition for origin cleanup and a
		// page session for Network.deleteCookies. Never attach to chrome://.
		var page struct {
			TargetID string `json:"targetId"`
		}
		if err := call("Target.createTarget", map[string]any{"url": "about:blank", "background": true}, &page); err != nil {
			return err
		}
		if page.TargetID == "" {
			return errors.New("missing temporary CDP target ID")
		}
		defer func() {
			// A failed command may have exhausted the original socket deadline.
			_, err := openKitchenCDPCall(context.WithoutCancel(ctx), wsURL, "Target.closeTarget", map[string]any{"targetId": page.TargetID})
			resultErr = errors.Join(resultErr, err)
		}()
		var attached struct {
			SessionID string `json:"sessionId"`
		}
		if err := call("Target.attachToTarget", map[string]any{"targetId": page.TargetID, "flatten": true}, &attached); err != nil {
			return err
		}
		if attached.SessionID == "" {
			return errors.New("missing temporary CDP session ID")
		}
		sessionID = attached.SessionID
	}

	var errs []error
	for _, origin := range origins {
		if err := call("Storage.clearDataForOrigin", map[string]any{
			"origin":       origin,
			"storageTypes": "cookies,local_storage,indexeddb,cache_storage,service_workers",
		}, nil); err != nil {
			errs = append(errs, err)
		}
	}
	for _, cookie := range matchedCookies {
		params := map[string]any{"name": cookie.Name, "domain": cookie.Domain}
		if cookie.Path != "" {
			params["path"] = cookie.Path
		}
		if err := call("Network.deleteCookies", params, nil); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

type cdpCookieRollbackSnapshot struct {
	restore []parsedBrowserCookie
	delete  []parsedBrowserCookie
}

func cdpCookieIdentityKey(name, domain, cookiePath string) string {
	host := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(domain)), ".")
	p := strings.TrimSpace(cookiePath)
	if p == "" || !strings.HasPrefix(p, "/") {
		p = "/"
	}
	return name + "\x00" + host + "\x00" + p
}

// snapshotOpenKitchenCookiesViaCDP captures the exact pre-import state of every
// cookie key that incoming will touch on browserEndpoint. Fails closed on any
// CDP/transport error so callers never mutate any browser before snapshotting.
func snapshotOpenKitchenCookiesViaCDP(ctx context.Context, browserEndpoint string, incoming []parsedBrowserCookie) (*cdpCookieRollbackSnapshot, error) {
	if len(incoming) == 0 {
		return &cdpCookieRollbackSnapshot{}, nil
	}
	targets, err := listOpenKitchenCDPTargets(ctx, browserEndpoint)
	if err != nil {
		return nil, err
	}
	wsURL, cookieMethod, err := openKitchenStorageTarget(ctx, browserEndpoint, targets)
	if err != nil {
		return nil, err
	}
	raw, err := openKitchenCDPCall(ctx, wsURL, cookieMethod, nil)
	if err != nil {
		return nil, fmt.Errorf("cdp snapshot %s: %w", cookieMethod, err)
	}
	type cdpExistingCookie struct {
		Name     string  `json:"name"`
		Value    string  `json:"value"`
		Domain   string  `json:"domain"`
		Path     string  `json:"path"`
		Secure   bool    `json:"secure"`
		HTTPOnly bool    `json:"httpOnly"`
		SameSite string  `json:"sameSite"`
		Expires  float64 `json:"expires"`
		Session  bool    `json:"session"`
	}
	var payload struct {
		Cookies []cdpExistingCookie `json:"cookies"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, fmt.Errorf("cdp snapshot decode %s: %w", cookieMethod, err)
	}

	existingByKey := make(map[string][]parsedBrowserCookie, len(payload.Cookies))
	for _, rawCookie := range payload.Cookies {
		if rawCookie.Name == "" || rawCookie.Domain == "" {
			continue
		}
		p := strings.TrimSpace(rawCookie.Path)
		if p == "" || !strings.HasPrefix(p, "/") {
			p = "/"
		}
		exp := rawCookie.Expires
		if rawCookie.Session || exp <= 0 {
			exp = 0
		}
		dom := strings.ToLower(strings.TrimSpace(rawCookie.Domain))
		converted := parsedBrowserCookie{
			Name:     rawCookie.Name,
			Value:    rawCookie.Value,
			Domain:   dom,
			HostOnly: !strings.HasPrefix(dom, "."),
			Path:     p,
			Secure:   rawCookie.Secure,
			HTTPOnly: rawCookie.HTTPOnly,
			SameSite: normalizeCookieSameSite(rawCookie.SameSite),
			Expires:  exp,
		}
		key := cdpCookieIdentityKey(converted.Name, converted.Domain, converted.Path)
		existingByKey[key] = append(existingByKey[key], converted)
	}

	snap := &cdpCookieRollbackSnapshot{}
	seenKey := make(map[string]bool, len(incoming))
	seenDeleteKey := make(map[string]bool, len(incoming))
	for _, inc := range incoming {
		key := cdpCookieIdentityKey(inc.Name, inc.Domain, inc.Path)
		priors := existingByKey[key]
		if !seenKey[key] {
			seenKey[key] = true
			snap.restore = append(snap.restore, priors...)
		}
		hasMatchingScope := false
		for _, prior := range priors {
			if prior.HostOnly == inc.HostOnly {
				hasMatchingScope = true
				break
			}
		}
		if !hasMatchingScope {
			delKey := fmt.Sprintf("%s\x00%t", key, inc.HostOnly)
			if !seenDeleteKey[delKey] {
				seenDeleteKey[delKey] = true
				snap.delete = append(snap.delete, parsedBrowserCookie{
					Name:     inc.Name,
					Value:    "",
					Domain:   inc.Domain,
					HostOnly: inc.HostOnly,
					Path:     inc.Path,
					Secure:   inc.Secure,
					HTTPOnly: inc.HTTPOnly,
					SameSite: inc.SameSite,
					Expires:  expiredCookieUnixTimestamp,
				})
			}
		}
	}
	return snap, nil
}

// rollbackOpenKitchenCookiesViaCDP compensates a previously acknowledged CDP
// target back to its pre-import snapshot, deleting newly inserted cookies and
// restoring overwritten prior cookies. Never swallows rollback errors.
func rollbackOpenKitchenCookiesViaCDP(ctx context.Context, browserEndpoint string, snap *cdpCookieRollbackSnapshot) error {
	if snap == nil || (len(snap.restore) == 0 && len(snap.delete) == 0) {
		return nil
	}
	rbCtx := ctx
	var cancel context.CancelFunc
	if ctx.Err() != nil {
		rbCtx, cancel = context.WithTimeout(context.WithoutCancel(ctx), openKitchenCDPTimeout)
		defer cancel()
	}
	targets, err := listOpenKitchenCDPTargets(rbCtx, browserEndpoint)
	if err != nil {
		return err
	}
	wsURL, cookieMethod, err := openKitchenStorageTarget(rbCtx, browserEndpoint, targets)
	if err != nil {
		return err
	}

	var errs []error
	if cookieMethod == "Network.getAllCookies" {
		for _, delCookie := range snap.delete {
			params := map[string]any{
				"name": delCookie.Name,
				"url":  cookieSetURL(delCookie),
			}
			if !delCookie.HostOnly {
				params["domain"] = delCookie.Domain
			}
			if delCookie.Path != "" {
				params["path"] = delCookie.Path
			}
			if _, dErr := openKitchenCDPCall(rbCtx, wsURL, "Network.deleteCookies", params); dErr != nil {
				errs = append(errs, dErr)
			}
		}
		if len(snap.restore) > 0 {
			if rErr := setOpenKitchenCookiesViaCDP(rbCtx, browserEndpoint, snap.restore); rErr != nil {
				errs = append(errs, rErr)
			}
		}
		return errors.Join(errs...)
	}

	// On browser-level targets (Storage.setCookies), apply expired tombstones
	// for newly created cookies first, then restore exact pre-existing cookies.
	combined := make([]parsedBrowserCookie, 0, len(snap.delete)+len(snap.restore))
	combined = append(combined, snap.delete...)
	combined = append(combined, snap.restore...)
	if err := setOpenKitchenCookiesViaCDP(rbCtx, browserEndpoint, combined); err != nil {
		errs = append(errs, err)
	}
	return errors.Join(errs...)
}

// setOpenKitchenCookiesViaCDP injects validated single-domain cookies into a
// running managed browser via CDP Storage.setCookies without logging values.
func setOpenKitchenCookiesViaCDP(ctx context.Context, browserEndpoint string, cookies []parsedBrowserCookie) error {
	if len(cookies) == 0 {
		return nil
	}
	targets, err := listOpenKitchenCDPTargets(ctx, browserEndpoint)
	if err != nil {
		return err
	}
	wsURL, cookieMethod, err := openKitchenStorageTarget(ctx, browserEndpoint, targets)
	if err != nil {
		return err
	}
	wireCookies := make([]map[string]any, 0, len(cookies))
	for _, c := range cookies {
		entry := map[string]any{
			"name":     c.Name,
			"value":    c.Value,
			"url":      cookieSetURL(c),
			"path":     c.Path,
			"secure":   c.Secure,
			"httpOnly": c.HTTPOnly,
		}
		if !c.HostOnly {
			entry["domain"] = c.Domain
		}
		if c.SameSite != "" {
			entry["sameSite"] = c.SameSite
		}
		if c.Expires > 0 {
			entry["expires"] = c.Expires
		}
		wireCookies = append(wireCookies, entry)
	}
	setMethod := "Storage.setCookies"
	if cookieMethod == "Network.getAllCookies" {
		setMethod = "Network.setCookies"
	}
	_, err = openKitchenCDPCall(ctx, wsURL, setMethod, map[string]any{"cookies": wireCookies})
	return err
}

// isLoopbackOrLocalBrowserURL reports whether rawURL stays strictly on loopback
// or about:blank and therefore does not cross onto external networks under
// Flight Mode. Schemes like data: and blob: are explicitly forbidden because
// they can run active script or inherit external origins.
func isLoopbackOrLocalBrowserURL(rawURL string) bool {
	trimmed := strings.TrimSpace(rawURL)
	if strings.EqualFold(trimmed, "about:blank") {
		return true
	}
	if trimmed == "" {
		return false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return false
	}
	host := strings.ToLower(strings.TrimSpace(parsed.Hostname()))
	if host == "" {
		return false
	}
	if host == "localhost" || strings.HasSuffix(host, ".localhost") || host == "127.0.0.1" || host == "::1" {
		return true
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		return ip.IsLoopback()
	}
	return false
}
