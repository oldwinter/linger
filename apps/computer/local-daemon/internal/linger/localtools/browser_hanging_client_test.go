package localtools

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// Signal readiness from the hanging child itself. This keeps the inherited
// pipes open and, unlike macOS /bin/sleep, allows its ownership to be checked.
func TestInUseMCPCallChild(t *testing.T) {
	marker := os.Getenv("HANG_MCP_CALLED")
	if marker == "" {
		return
	}
	if err := os.WriteFile(marker, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	time.Sleep(30 * time.Second)
}

func hangingMCPClient(t *testing.T, workDir, calledMarker string) *mcpClient {
	t.Helper()
	script := filepath.Join(t.TempDir(), "hang-mcp.sh")
	body := `#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2025-03-26","capabilities":{}}}\n' "$id"
      ;;
    *'"method":"tools/call"'*)
      "$HANG_MCP_CHILD" -test.run='^TestInUseMCPCallChild$'
      ;;
  esac
done
`
	if err := os.WriteFile(script, []byte(body), 0o700); err != nil {
		t.Fatal(err)
	}
	child, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	client, err := startClient(t.Context(), "/bin/sh", []string{script}, workDir, []string{
		"PATH=/usr/bin:/bin", "HANG_MCP_CHILD=" + child, "HANG_MCP_CALLED=" + calledMarker,
	})
	if err != nil {
		t.Fatalf("startClient: %v", err)
	}
	t.Cleanup(func() { _ = client.close() })
	return client
}
