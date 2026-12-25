// Command corebridge-drift verifies cross-platform CoreBridge contract parity
// across Go (via go/parser + go/ast), iOS Swift, Android Kotlin, and JNI C.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
)

func main() {
	repoRootFlag := flag.String("repo-root", "", "Repository root containing mobile/ (auto-detected when omitted)")
	jsonOut := flag.Bool("json", false, "Emit JSON report")
	flag.Parse()

	repoRoot := *repoRootFlag
	if repoRoot == "" {
		var err error
		repoRoot, err = detectRepoRoot()
		if err != nil {
			fmt.Fprintf(os.Stderr, "ERROR: %v\n", err)
			os.Exit(2)
		}
	}

	report, err := runDriftCheck(repoRoot)
	if err != nil {
		fmt.Fprintf(os.Stderr, "ERROR: corebridge-drift failed: %v\n", err)
		os.Exit(2)
	}

	if *jsonOut {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(report)
	} else {
		s := report.Summary
		fmt.Printf(
			"CoreBridge AST drift check (schema v%d): %d Go actions (%d Swift calls, %d Kotlin calls), "+
				"%d host ops, %d snapshot scopes, %d events, %d C ABI exports, "+
				"%d Swift DTOs & %d Kotlin DTOs verified (%d protocol checks), "+
				"workspaceAction(%d scoped / %d unscoped prefixes)\n",
			s.SchemaVersion,
			s.GoActions, s.SwiftDispatchCalls, s.KotlinDispatchCalls,
			s.GoHostOps, s.GoSnapshotScopes, s.GoEvents, s.GoCExports,
			s.SwiftDTOsChecked, s.KotlinDTOsChecked, s.ProtocolDTOsChecked,
			s.WorkspaceScopedActions, s.WorkspaceUnscopedPrefixes,
		)
		if !report.OK {
			fmt.Fprintf(os.Stderr, "ERROR: Found %d CoreBridge drift violation(s):\n", len(report.Violations))
			for _, v := range report.Violations {
				fmt.Fprintf(os.Stderr, "  - %s\n", v)
			}
		} else {
			fmt.Println("OK: Zero CoreBridge Go <-> Swift/Kotlin/JNI drift detected.")
		}
	}

	if !report.OK {
		os.Exit(1)
	}
}

func detectRepoRoot() (string, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return "", err
	}
	cur := cwd
	for i := 0; i < 6; i++ {
		if _, statErr := os.Stat(filepath.Join(cur, "mobile", "corebridge", "protocol.go")); statErr == nil {
			return cur, nil
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	return "", fmt.Errorf("could not locate mobile/corebridge/protocol.go from %s", cwd)
}
