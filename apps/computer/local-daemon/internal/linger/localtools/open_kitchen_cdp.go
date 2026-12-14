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
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

const (
	openKitchenCDPTimeout       = 2500 * time.Millisecond
	maxOpenKitchenFrameBytes    = 192 * 1024
	openKitchenJPEGQuality      = 58
	openKitchenJPEGQualityLow   = 36
	openKitchenMaxInputTextLen  = 512
	openKitchenMaxCoord         = 4096
	openKitchenMaxScrollDelta   = 4000
	openKitchenMaxCDPTargetsLen = 512 * 1024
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

func discoverOpenKitchenPageTarget(ctx context.Context, browserEndpoint string) (*cdpPageTarget, error) {
	if strings.TrimSpace(browserEndpoint) == "" {
		return nil, errors.New("browser endpoint is empty")
	}
	reqCtx, cancel := context.WithTimeout(ctx, openKitchenCDPTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, strings.TrimRight(browserEndpoint, "/")+"/json/list", nil)
	if err != nil {
		return nil, err
	}
	resp, err := (&http.Client{Timeout: openKitchenCDPTimeout}).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("cdp target list status %d", resp.StatusCode)
	}
	var targets []cdpPageTarget
	if err := json.NewDecoder(io.LimitReader(resp.Body, openKitchenMaxCDPTargetsLen)).Decode(&targets); err != nil {
		return nil, err
	}
	var fallback *cdpPageTarget
	for i := range targets {
		t := &targets[i]
		if t.Type != "page" || t.WebSocketDebuggerURL == "" {
			continue
		}
		if strings.HasPrefix(t.URL, "devtools://") || strings.HasPrefix(t.URL, "chrome-extension://") {
			continue
		}
		if fallback == nil {
			fallback = t
		}
		if t.URL != "" && t.URL != "about:blank" {
			return t, nil
		}
	}
	if fallback != nil {
		return fallback, nil
	}
	return nil, errors.New("no active browser page target")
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
	conn.SetReadLimit(4 * 1024 * 1024)
	if deadline, ok := callCtx.Deadline(); ok {
		setCDPConnDeadline(conn, deadline)
	}
	return sendCDPCommandOnConn(conn, 1, method, params)
}

func sendCDPCommandOnConn(conn *websocket.Conn, id int, method string, params map[string]any) (json.RawMessage, error) {
	payload := map[string]any{
		"id":     id,
		"method": method,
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
	conn.SetReadLimit(4 * 1024 * 1024)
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

func readProfileLockPID(profileDir string) int {
	target, err := os.Readlink(filepath.Join(profileDir, "SingletonLock"))
	if err != nil {
		return 0
	}
	dash := strings.LastIndex(target, "-")
	if dash < 0 || dash+1 >= len(target) {
		return 0
	}
	pid, err := strconv.Atoi(target[dash+1:])
	if err != nil || pid <= 1 {
		return 0
	}
	return pid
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

// inspectOpenKitchenCookieDomains queries CDP Network.getAllCookies and returns
// strictly sanitized domain cookie counts (never cookie names or values).
func inspectOpenKitchenCookieDomains(ctx context.Context, browserEndpoint string) (map[string]int, error) {
	target, err := discoverOpenKitchenPageTarget(ctx, browserEndpoint)
	if err != nil {
		return nil, err
	}
	raw, err := openKitchenCDPCall(ctx, target.WebSocketDebuggerURL, "Network.getAllCookies", nil)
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

// clearOpenKitchenSiteViaCDP clears cookies and site storage for domain inside
// a running managed browser without touching other domains.
func clearOpenKitchenSiteViaCDP(ctx context.Context, browserEndpoint, domain string) error {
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
	if deadline, ok := callCtx.Deadline(); ok {
		setCDPConnDeadline(conn, deadline)
	}
	nextID := 1
	for _, origin := range []string{
		"https://" + domain,
		"https://www." + domain,
		"http://" + domain,
	} {
		_, _ = sendCDPCommandOnConn(conn, nextID, "Storage.clearDataForOrigin", map[string]any{
			"origin":       origin,
			"storageTypes": "cookies,local_storage,indexeddb,cache_storage,service_workers",
		})
		nextID++
	}
	// Delete any subdomain cookies that match the registrable domain.
	raw, err := sendCDPCommandOnConn(conn, nextID, "Network.getAllCookies", nil)
	nextID++
	if err != nil {
		return nil
	}
	var payload struct {
		Cookies []struct {
			Name   string `json:"name"`
			Domain string `json:"domain"`
			Path   string `json:"path"`
		} `json:"cookies"`
	}
	if json.Unmarshal(raw, &payload) != nil {
		return nil
	}
	for _, cookie := range payload.Cookies {
		cookieHost := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(cookie.Domain)), ".")
		if cookieHost == domain || strings.HasSuffix(cookieHost, "."+domain) {
			params := map[string]any{
				"name":   cookie.Name,
				"domain": cookie.Domain,
			}
			if cookie.Path != "" {
				params["path"] = cookie.Path
			}
			_, _ = sendCDPCommandOnConn(conn, nextID, "Network.deleteCookies", params)
			nextID++
		}
	}
	return nil
}

// isLoopbackOrLocalBrowserURL reports whether rawURL stays strictly on loopback
// or an internal blank/data document and therefore does not cross onto external
// networks under Flight Mode.
func isLoopbackOrLocalBrowserURL(rawURL string) bool {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" || strings.EqualFold(trimmed, "about:blank") {
		return true
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme == "about" || scheme == "data" || scheme == "blob" {
		return true
	}
	if scheme != "http" && scheme != "https" {
		return false
	}
	host := strings.ToLower(strings.TrimSpace(parsed.Hostname()))
	return host == "localhost" || strings.HasSuffix(host, ".localhost") || host == "127.0.0.1" || host == "::1"
}
