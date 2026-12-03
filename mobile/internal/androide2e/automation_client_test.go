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
