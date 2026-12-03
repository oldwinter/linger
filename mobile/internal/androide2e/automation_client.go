package androide2e

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net"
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
	ID     string `json:"id"`
	Role   string `json:"role"`
	Key    string `json:"key"`
	Label  string `json:"label"`
	Value  string `json:"value"`
	Bounds struct {
		X float64 `json:"x"`
		Y float64 `json:"y"`
		W float64 `json:"width"`
		H float64 `json:"height"`
	} `json:"bounds"`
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
