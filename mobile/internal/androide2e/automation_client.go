package androide2e

import (
	"bufio"
	"encoding/json"
	"fmt"
	"math"
	"net"
	"slices"
	"strings"
	"time"
)

// AutomationClient speaks MyGo's plugins/automation newline-delimited JSON
// protocol over a TCP connection (such as `adb forward tcp:<port> localabstract:<name>`
// on debuggable Android builds compiled with `-tags e2e`).
type AutomationClient struct {
	conn   net.Conn
	reader *bufio.Reader
	nextID int
}

// DialAutomationTCP connects to a forwarded MyGo automation TCP endpoint.
func DialAutomationTCP(addr string, timeout time.Duration) (*AutomationClient, error) {
	deadline := time.Now().Add(timeout)
	var lastErr error
	for time.Now().Before(deadline) {
		conn, err := net.DialTimeout("tcp", addr, 500*time.Millisecond)
		if err == nil {
			return &AutomationClient{
				conn:   conn,
				reader: bufio.NewReader(conn),
			}, nil
		}
		lastErr = err
		time.Sleep(150 * time.Millisecond)
	}
	return nil, fmt.Errorf("dial automation endpoint %s: %w", addr, lastErr)
}

// Close closes the underlying TCP connection.
func (c *AutomationClient) Close() {
	if c != nil && c.conn != nil {
		_ = c.conn.Close()
	}
}

// AutomationWindow mirrors one entry from the automation `windows` method.
type AutomationWindow struct {
	ID      int    `json:"id"`
	Title   string `json:"title"`
	Kind    string `json:"kind"`
	Focused bool   `json:"focused"`
	Visible bool   `json:"visible"`
}

// AutomationNode mirrors one element returned by the automation `tree` method.
type AutomationNode struct {
	ID          string          `json:"id"`
	Role        string          `json:"role"`
	Key         json.RawMessage `json:"key,omitempty"`
	Label       string          `json:"label"`
	Value       string          `json:"value"`
	Description string          `json:"description,omitempty"`
	States      []string        `json:"states,omitempty"`
	Actions     []string        `json:"actions,omitempty"`
	Bounds      struct {
		X float64 `json:"x"`
		Y float64 `json:"y"`
		W float64 `json:"width"`
		H float64 `json:"height"`
	} `json:"bounds"`
}

// AutomationNodesToUINodes converts on-screen MyGo automation tree nodes into
// UINodes so the same strict NodeQuery text/bounds matchers apply across both
// UIAutomator and in-process MyGo automation channels. Offscreen or zero-sized
// nodes are excluded so hidden elements cannot produce false positives.
func AutomationNodesToUINodes(nodes []AutomationNode, pkg string) []UINode {
	out := make([]UINode, 0, len(nodes))
	for _, n := range nodes {
		if slices.Contains(n.States, "offscreen") {
			continue
		}
		if n.Bounds.W <= 0 || n.Bounds.H <= 0 {
			continue
		}
		left := int(math.Floor(n.Bounds.X))
		top := int(math.Floor(n.Bounds.Y))
		right := int(math.Ceil(n.Bounds.X + n.Bounds.W))
		bottom := int(math.Ceil(n.Bounds.Y + n.Bounds.H))
		if right <= left {
			right = left + 1
		}
		if bottom <= top {
			bottom = top + 1
		}
		text := strings.TrimSpace(n.Label)
		desc := strings.TrimSpace(n.Description)
		if text == "" {
			text = strings.TrimSpace(n.Value)
		} else if desc == "" && strings.TrimSpace(n.Value) != "" {
			desc = strings.TrimSpace(n.Value)
		}
		clickable := slices.Contains(n.Actions, "press") ||
			n.Role == "button" || n.Role == "tab" || n.Role == "link"
		out = append(out, UINode{
			Text:        text,
			ContentDesc: desc,
			Class:       n.Role,
			Package:     pkg,
			Clickable:   clickable,
			Enabled:     !slices.Contains(n.States, "disabled"),
			Selected:    slices.Contains(n.States, "selected"),
			Checked:     slices.Contains(n.States, "checked"),
			Bounds: Bounds{
				Left:   left,
				Top:    top,
				Right:  right,
				Bottom: bottom,
			},
		})
	}
	return out
}

// FindAutomationNode finds the highest-scoring on-screen AutomationNode matching
// q so callers can invoke AutomationClient.Press(node.ID) without coordinate
// conversion when UIAutomator returns empty trees.
func FindAutomationNode(nodes []AutomationNode, pkg string, q NodeQuery) (AutomationNode, bool) {
	bestScore := -1
	var best AutomationNode
	for _, n := range nodes {
		converted := AutomationNodesToUINodes([]AutomationNode{n}, pkg)
		if len(converted) == 0 {
			continue
		}
		u := converted[0]
		if !u.Bounds.IsValid() {
			continue
		}
		if q.RequireClickable && !u.Clickable {
			continue
		}
		if q.RequireEnabled && !u.Enabled {
			continue
		}
		if q.MinTopY > 0 && u.Bounds.Top < q.MinTopY {
			continue
		}
		if q.MaxBottomY > 0 && u.Bounds.Bottom > q.MaxBottomY {
			continue
		}
		if matchesAnyClass(u.Class, q.ExcludeClasses) {
			continue
		}
		if len(q.Classes) > 0 && !matchesAnyClass(u.Class, q.Classes) {
			continue
		}
		if matchesAnyExcludedText(u, q.ExcludeTexts) {
			continue
		}
		score := matchNodeScore(u, q)
		if score < 0 {
			continue
		}
		if q.PreferClickable && u.Clickable {
			score += 20
		}
		if u.Enabled {
			score += 5
		}
		if score > bestScore {
			bestScore = score
			best = n
		}
	}
	return best, bestScore >= 0
}

// Call invokes a single automation RPC method.
func (c *AutomationClient) Call(method string, params any, out any) error {
	c.nextID++
	req := map[string]any{
		"id":     c.nextID,
		"method": method,
	}
	if params != nil {
		req["params"] = params
	}
	line, err := json.Marshal(req)
	if err != nil {
		return err
	}
	line = append(line, '\n')
	_ = c.conn.SetDeadline(time.Now().Add(10 * time.Second))
	if _, err := c.conn.Write(line); err != nil {
		return err
	}
	respLine, err := c.reader.ReadBytes('\n')
	if err != nil {
		return err
	}
	var env struct {
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(respLine, &env); err != nil {
		return fmt.Errorf("decode automation %s reply: %w", method, err)
	}
	if env.Error != nil {
		return fmt.Errorf("automation %s (%s): %s", method, env.Error.Code, env.Error.Message)
	}
	if out != nil && len(env.Result) > 0 {
		return json.Unmarshal(env.Result, out)
	}
	return nil
}

// Windows returns the active MyGo windows.
func (c *AutomationClient) Windows() ([]AutomationWindow, error) {
	var res struct {
		Windows []AutomationWindow `json:"windows"`
	}
	if err := c.Call("windows", nil, &res); err != nil {
		return nil, err
	}
	return res.Windows, nil
}

// Tree returns the native UI accessibility tree of the focused window.
func (c *AutomationClient) Tree() ([]AutomationNode, error) {
	var res struct {
		Nodes []AutomationNode `json:"nodes"`
	}
	if err := c.Call("tree", map[string]any{"window": 0}, &res); err != nil {
		return nil, err
	}
	return res.Nodes, nil
}

// Press invokes the assistive "press" action on elementID.
func (c *AutomationClient) Press(elementID string) error {
	return c.Call("act", map[string]any{
		"window": 0,
		"id":     elementID,
		"action": "press",
	}, nil)
}

// Idle waits up to timeoutMs for the UI window to settle.
func (c *AutomationClient) Idle(timeoutMs int) error {
	return c.Call("idle", map[string]any{
		"window":  0,
		"timeout": timeoutMs,
	}, nil)
}
