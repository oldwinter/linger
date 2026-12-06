package androide2e

import (
	"bufio"
	"encoding/json"
	"net"
	"testing"
	"time"
)

func TestAutomationClientTCP(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()

	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		sc := bufio.NewScanner(conn)
		for sc.Scan() {
			var req struct {
				ID     int            `json:"id"`
				Method string         `json:"method"`
				Params map[string]any `json:"params"`
			}
			_ = json.Unmarshal(sc.Bytes(), &req)
			var resp map[string]any
			switch req.Method {
			case "windows":
				resp = map[string]any{
					"id": req.ID,
					"result": map[string]any{
						"windows": []map[string]any{
							{"id": 1, "title": "LingerX Mobile", "kind": "content", "focused": true, "visible": true},
						},
					},
				}
			case "tree":
				resp = map[string]any{
					"id": req.ID,
					"result": map[string]any{
						"window": 1,
						"nodes": []map[string]any{
							{"id": "42", "role": "button", "label": "Scan QR Code"},
						},
					},
				}
			case "act", "idle":
				resp = map[string]any{"id": req.ID, "result": map[string]any{}}
			default:
				resp = map[string]any{
					"id":    req.ID,
					"error": map[string]any{"code": "unknown_method", "message": "unknown " + req.Method},
				}
			}
			b, _ := json.Marshal(resp)
			_, _ = conn.Write(append(b, '\n'))
		}
	}()

	client, err := DialAutomationTCP(ln.Addr().String(), 3*time.Second)
	if err != nil {
		t.Fatalf("DialAutomationTCP: %v", err)
	}
	defer client.Close()

	wins, err := client.Windows()
	if err != nil || len(wins) != 1 || wins[0].Title != "LingerX Mobile" {
		t.Fatalf("Windows = (%+v, %v)", wins, err)
	}
	nodes, err := client.Tree()
	if err != nil || len(nodes) != 1 || nodes[0].ID != "42" {
		t.Fatalf("Tree = (%+v, %v)", nodes, err)
	}
	if err := client.Press("42"); err != nil {
		t.Fatalf("Press: %v", err)
	}
	if err := client.Idle(500); err != nil {
		t.Fatalf("Idle: %v", err)
	}
	if err := client.Call("bogus", nil, nil); err == nil {
		t.Fatal("expected error for unknown method")
	}
}

func TestAutomationNodesToUINodesFiltersOffscreenAndDecodesIntegerKeys(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()

	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		sc := bufio.NewScanner(conn)
		for sc.Scan() {
			var req struct {
				ID     int    `json:"id"`
				Method string `json:"method"`
			}
			_ = json.Unmarshal(sc.Bytes(), &req)
			resp := map[string]any{
				"id": req.ID,
				"result": map[string]any{
					"window": 1,
					"nodes": []map[string]any{
						{
							"id":      "1",
							"role":    "group",
							"key":     4, // Integer key emitted by shell.go c.Key(activeTab).
							"label":   "More",
							"bounds":  map[string]any{"x": 0, "y": 0, "width": 360, "height": 720},
							"states":  []string{},
							"actions": []string{},
						},
						{
							"id":      "2",
							"role":    "button",
							"key":     "more.manage_hosts",
							"label":   "Manage Hosts / Pair New Desktop",
							"bounds":  map[string]any{"x": 16, "y": 240, "width": 328, "height": 48},
							"actions": []string{"press"},
						},
						{
							"id":          "3",
							"role":        "text",
							"label":       "",
							"value":       GatewayHostName,
							"description": "Active host",
							"bounds":      map[string]any{"x": 16, "y": 140, "width": 200, "height": 24},
						},
						{
							"id":     "4",
							"role":   "button",
							"label":  "Offscreen Secret Label",
							"bounds": map[string]any{"x": 16, "y": 900, "width": 200, "height": 44},
							"states": []string{"offscreen"},
						},
						{
							"id":     "5",
							"role":   "text",
							"label":  "Zero Bounds Label",
							"bounds": map[string]any{"x": 16, "y": 300, "width": 0, "height": 0},
						},
						{
							"id":     "6",
							"role":   "tab",
							"label":  "More",
							"bounds": map[string]any{"x": 288, "y": 660, "width": 72, "height": 60},
							"states": []string{"selected", "disabled"},
						},
					},
				},
			}
			b, _ := json.Marshal(resp)
			_, _ = conn.Write(append(b, '\n'))
		}
	}()

	client, err := DialAutomationTCP(ln.Addr().String(), 3*time.Second)
	if err != nil {
		t.Fatalf("DialAutomationTCP: %v", err)
	}
	defer client.Close()

	nodes, err := client.Tree()
	if err != nil {
		t.Fatalf("Tree failed to decode integer key / extended fields: %v", err)
	}
	if len(nodes) != 6 {
		t.Fatalf("expected 6 raw nodes, got %d", len(nodes))
	}

	uiNodes := AutomationNodesToUINodes(nodes, PackageID)
	if len(uiNodes) != 4 {
		t.Fatalf("expected 4 on-screen non-zero nodes after filtering offscreen/zero-bounds, got %d: %+v", len(uiNodes), uiNodes)
	}
	if _, ok := FindNode(uiNodes, NodeQuery{ContainsTexts: []string{"Offscreen Secret Label"}}); ok {
		t.Fatal("offscreen automation node must not match FindNode")
	}
	if _, ok := FindNode(uiNodes, NodeQuery{ContainsTexts: []string{"Zero Bounds Label"}}); ok {
		t.Fatal("zero-bounds automation node must not match FindNode")
	}
	hostNode, ok := FindNode(uiNodes, NodeQuery{ContainsTexts: []string{GatewayHostName}})
	if !ok || hostNode.Package != PackageID {
		t.Fatalf("expected Value fallback node for %q with package %q, got (%+v, %v)", GatewayHostName, PackageID, hostNode, ok)
	}
	btnNode, ok := FindNode(uiNodes, NodeQuery{ContainsTexts: []string{"Manage Hosts / Pair New Desktop"}, PreferClickable: true})
	if !ok || !btnNode.Clickable || !btnNode.Enabled {
		t.Fatalf("expected clickable enabled button node, got (%+v, %v)", btnNode, ok)
	}
}
