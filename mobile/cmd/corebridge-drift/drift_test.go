package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRealRepoCoreBridgeZeroDrift(t *testing.T) {
	repoRoot, err := detectRepoRoot()
	if err != nil {
		t.Fatalf("detectRepoRoot: %v", err)
	}
	report, err := runDriftCheck(repoRoot)
	if err != nil {
		t.Fatalf("runDriftCheck: %v", err)
	}
	if !report.OK {
		t.Fatalf("expected zero CoreBridge drift on live repo, got %d violation(s):\n%s",
			len(report.Violations), strings.Join(report.Violations, "\n"))
	}
	s := report.Summary
	if s.GoActions < 250 {
		t.Fatalf("expected >= 250 Go CoreBridge actions, got %d", s.GoActions)
	}
	if s.SwiftDispatchCalls < 150 {
		t.Fatalf("expected >= 150 Swift dispatch calls, got %d", s.SwiftDispatchCalls)
	}
	if s.KotlinDispatchCalls < 180 {
		t.Fatalf("expected >= 180 Kotlin dispatch calls, got %d", s.KotlinDispatchCalls)
	}
	if s.GoHostOps < 14 {
		t.Fatalf("expected >= 14 Go host ops, got %d", s.GoHostOps)
	}
	if s.GoSnapshotScopes < 12 {
		t.Fatalf("expected >= 12 Go snapshot scopes, got %d", s.GoSnapshotScopes)
	}
	if s.GoEvents < 5 {
		t.Fatalf("expected >= 5 Go events, got %d", s.GoEvents)
	}
	if s.GoCExports < 5 {
		t.Fatalf("expected >= 5 Go C ABI exports, got %d", s.GoCExports)
	}
	if s.ProtocolDTOsChecked < 40 {
		t.Fatalf("expected >= 40 protocol DTO checks across Swift+Kotlin, got %d", s.ProtocolDTOsChecked)
	}
	if s.SwiftDTOsChecked < 100 || s.KotlinDTOsChecked < 100 {
		t.Fatalf("expected >= 100 Swift and Kotlin DTOs checked, got swift=%d kotlin=%d",
			s.SwiftDTOsChecked, s.KotlinDTOsChecked)
	}
	if s.WorkspaceScopedActions < 6 || s.WorkspaceUnscopedPrefixes < 10 {
		t.Fatalf("expected workspaceAction security parity sets populated, got scoped=%d unscoped=%d",
			s.WorkspaceScopedActions, s.WorkspaceUnscopedPrefixes)
	}
	if s.SchemaVersion != 1 {
		t.Fatalf("expected SchemaVersion == 1, got %d", s.SchemaVersion)
	}
}

// writeSyntheticRepo creates a minimal valid cross-platform Go/Swift/Kotlin/JNI
// CoreBridge fixture that passes runDriftCheck cleanly before targeted mutation.
func writeSyntheticRepo(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	files := map[string]string{
		"mobile/corebridge/protocol.go": `package corebridge

const SchemaVersion = 1

type StartConfig struct {
	V        int    ` + "`json:\"v,omitempty\"`" + `
	Platform string ` + "`json:\"platform,omitempty\"`" + `
	DemoMode bool   ` + "`json:\"demo_mode,omitempty\"`" + `
}

type ActionRequest struct {
	V    int    ` + "`json:\"v,omitempty\"`" + `
	Type string ` + "`json:\"type\"`" + `
}
`,
		"mobile/corebridge/bridge.go": `package corebridge

import (
	"context"
	"encoding/json"
	"strings"
)

type Runtime struct{}

func (r *Runtime) dispatchAction(ctx context.Context, actionType string, payload json.RawMessage) (any, string, error) {
	switch actionType {
	case "rooms.sendMessage":
		return nil, "", nil
	case "host.rotateToken":
		return nil, "", nil
	case "prefs.setTheme":
		return nil, "", nil
	default:
		return nil, "UNKNOWN_ACTION", nil
	}
}

func (r *Runtime) Snapshot(scopeJSON []byte) ([]byte, error) {
	sc := ""
	switch {
	case sc == "core":
	case sc == "rooms":
	case sc == "room" || strings.HasPrefix(sc, "room:"):
	}
	return nil, nil
}

func (r *Runtime) emit() {
	_ = EventEnvelope{Type: "snapshot.changed"}
	_ = EventEnvelope{Type: "route.changed"}
}
`,
		"mobile/corebridge/host_adapters.go": `package corebridge

func callSecrets(h any) {
	_, _ = invokeHostOp(h, "secrets.get", nil, nil)
	_, _ = invokeHostOp(h, "shell.openUrl", nil, nil)
}
`,
		"mobile/corebridge/media.go": `package corebridge

import "strings"

func workspaceAction(action string) bool {
	switch action {
	case "host.rotateToken":
		return true
	}
	switch strings.SplitN(action, ".", 2)[0] {
	case "host", "prefs":
		return false
	}
	return true
}
`,
		"mobile/cmd/liblingercore/exports.go": `package main

//export linger_start
func linger_start() int32 { return 0 }

//export linger_dispatch
func linger_dispatch() {}

//export linger_free
func linger_free() {}
`,
		"mobile/ios/Packages/LingerCoreBridge/Sources/LingerCoreBridge/CoreBridgeModels.swift": `import Foundation

public enum CoreBridgeConstants {
    public static let schemaVersion: Int = 1
}

public struct StartConfigDTO: Codable, Sendable {
    public var v: Int
    public var platform: String
    public var demoMode: Bool

    enum CodingKeys: String, CodingKey {
        case v
        case platform
        case demoMode = "demo_mode"
    }
}
`,
		"mobile/ios/Packages/LingerCoreBridge/Sources/LingerCoreBridge/HostBridgeRouter.swift": `import Foundation

public final class HostBridgeRouter {
    public func handle(_ req: HostCallRequestDTO) {
        switch req.op {
        case "secrets.get":
            break
        case "shell.openUrl":
            break
        default:
            break
        }
    }
}
`,
		"mobile/ios/Packages/LingerCoreBridge/Sources/LingerCoreBridge/CoreBridgeRuntime.swift": `import Foundation

func bindCABI() {
    _ = linger_start
    _ = linger_dispatch
    _ = linger_free
}
`,
		"mobile/ios/Packages/LingerFeatures/Sources/LingerFeatures/AppState/LingerAppStore.swift": `import Foundation

func runStore() async {
    _ = await bridge.dispatch(type: "rooms.sendMessage", payload: nil)
    _ = await bridge.snapshot(scopes: ["core", "rooms", "room:r1"])
    switch envelope.type {
    case "snapshot.changed":
        break
    case "route.changed":
        break
    default:
        break
    }
}
`,
		"mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/CoreModels.kt": `package dev.oldwinter.lingerx.core

const val CORE_SCHEMA_VERSION: Int = 1

@Serializable
data class StartConfigDto(
    val v: Int = CORE_SCHEMA_VERSION,
    val platform: String = "android",
    @SerialName("demo_mode") val demoMode: Boolean = false,
)
`,
		"mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/CoreBridge.kt": `package dev.oldwinter.lingerx.core

object CoreBridge {
    fun run() {
        CoreBridge.dispatch("rooms.sendMessage", null)
        CoreBridge.snapshot(scopes = listOf("core", "rooms"))
    }
    private external fun nativeStart(): ByteArray?
    private external fun nativeDispatch(): ByteArray?
}
`,
		"mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/HostBridge.kt": `package dev.oldwinter.lingerx.core

class HostBridge {
    private fun handleOp(req: HostCallRequestDto) {
        when (req.op) {
            "secrets.get" -> Unit
            "shell.openUrl" -> Unit
            else -> Unit
        }
    }
}
`,
		"mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/LingerAppViewModel.kt": `package dev.oldwinter.lingerx.core

class LingerAppViewModel {
    private fun handleCoreEvent(event: EventEnvelopeDto) {
        when (event.type) {
            "snapshot.changed" -> Unit
            "route.changed" -> Unit
        }
    }
}
`,
		"mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/WorkspaceRequest.kt": `package dev.oldwinter.lingerx.core

internal fun workspaceAction(type: String): Boolean {
    when (type) {
        "host.rotateToken" -> return true
    }
    return when (type.substringBefore('.')) {
        "host", "prefs" -> false
        else -> true
    }
}
`,
		"mobile/android/app/src/main/cpp/lingercore_jni.c": `#include <jni.h>
JNIEXPORT jbyteArray JNICALL Java_dev_oldwinter_lingerx_core_CoreBridge_nativeStart(JNIEnv* e) {
    linger_start();
    linger_free();
    return 0;
}
JNIEXPORT jbyteArray JNICALL Java_dev_oldwinter_lingerx_core_CoreBridge_nativeDispatch(JNIEnv* e) {
    linger_dispatch();
    return 0;
}
`,
	}

	for rel, content := range files {
		full := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", rel, err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}

	rep, err := runDriftCheck(root)
	if err != nil {
		t.Fatalf("baseline synthetic repo failed: %v", err)
	}
	if !rep.OK {
		t.Fatalf("baseline synthetic repo unexpectedly had violations: %v", rep.Violations)
	}
	return root
}

func mutateFile(t *testing.T, root, rel, oldStr, newStr string) {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(rel))
	raw, err := os.ReadFile(full)
	if err != nil {
		t.Fatalf("read %s: %v", rel, err)
	}
	if !strings.Contains(string(raw), oldStr) {
		t.Fatalf("pattern %q not found in %s", oldStr, rel)
	}
	updated := strings.Replace(string(raw), oldStr, newStr, 1)
	if err := os.WriteFile(full, []byte(updated), 0o644); err != nil {
		t.Fatalf("write %s: %v", rel, err)
	}
}

func assertViolationContains(t *testing.T, root, substr string) {
	t.Helper()
	rep, err := runDriftCheck(root)
	if err != nil {
		t.Fatalf("runDriftCheck: %v", err)
	}
	if rep.OK {
		t.Fatalf("expected drift violation containing %q, but check passed", substr)
	}
	for _, v := range rep.Violations {
		if strings.Contains(v, substr) {
			return
		}
	}
	t.Fatalf("expected violation containing %q, got: %v", substr, rep.Violations)
}

func TestNegativeUnknownSwiftAction(t *testing.T) {
	root := writeSyntheticRepo(t)
	mutateFile(t, root,
		"mobile/ios/Packages/LingerFeatures/Sources/LingerFeatures/AppState/LingerAppStore.swift",
		`"rooms.sendMessage"`,
		`"rooms.sendMesageTypo"`,
	)
	assertViolationContains(t, root, `swift/actions: unknown CoreBridge action "rooms.sendMesageTypo"`)
}

func TestNegativeUnknownKotlinAction(t *testing.T) {
	root := writeSyntheticRepo(t)
	mutateFile(t, root,
		"mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/CoreBridge.kt",
		`"rooms.sendMessage"`,
		`"rooms.deletedAction"`,
	)
	assertViolationContains(t, root, `kotlin/actions: unknown CoreBridge action "rooms.deletedAction"`)
}

func TestNegativeMalformedKotlinDispatchLiteral(t *testing.T) {
	for _, call := range []string{
		`CoreBridge.dispatch("rooms-sendMessage", null)`,
		`CoreBridge.dispatch(type = "rooms-sendMessage", payload = null)`,
		`CoreBridge.dispatch(visit, "rooms-sendMessage", null)`,
	} {
		t.Run(call, func(t *testing.T) {
			root := writeSyntheticRepo(t)
			mutateFile(t, root,
				"mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/CoreBridge.kt",
				`CoreBridge.dispatch("rooms.sendMessage", null)`, call)
			assertViolationContains(t, root, `kotlin/actions: unknown CoreBridge action "rooms-sendMessage"`)
		})
	}
}

func TestKotlinDispatchLiteralValues(t *testing.T) {
	for _, tc := range []struct{ call, want string }{
		{`CoreBridge.dispatch("", null)`, ""},
		{`dispatch(type = "", payload = null)`, ""},
		{`dispatch(visit, "", null)`, ""},
		{`dispatch(payload = null, type = "   ")`, "   "},
		{`dispatchTeardown(owner, type = "\t", payload = null)`, "\t"},
		{`dispatch("rooms.\$name", null)`, "rooms.$name"},
		{`dispatch(visit, "rooms.\u0024name", null)`, "rooms.$name"},
		{`dispatch(type = "rooms.\\(name)")`, `rooms.\(name)`},
		{`dispatch("rooms.$", null)`, "rooms.$"},
		{`dispatch("""rooms\u002esendMessage""", null)`, `rooms\u002esendMessage`},
	} {
		t.Run(tc.call, func(t *testing.T) {
			root := writeSyntheticRepo(t)
			mutateFile(t, root,
				"mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/CoreBridge.kt",
				`CoreBridge.dispatch("rooms.sendMessage", null)`, tc.call)
			assertViolationContains(t, root, fmt.Sprintf("kotlin/actions: unknown CoreBridge action %q at ", tc.want))
		})
	}
}

func TestKotlinDispatchEscapesAndTemplates(t *testing.T) {
	root := writeSyntheticRepo(t)
	mutateFile(t, root,
		"mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/CoreBridge.kt",
		`CoreBridge.dispatch("rooms.sendMessage", null)`,
		`CoreBridge.dispatch("rooms\u002esendMessage", null)
        dispatch(visit, type = "\u0072ooms\u002EsendMessage", payload = null)
        dispatch("""rooms.sendMessage""", null)
        dispatch("rooms.$name", null)
        dispatch(payload = null, type = "rooms.${name}")
        dispatchTeardown(owner, "rooms.\\$name", null)
        dispatch("""rooms.\$name""", null)`)
	report, err := runDriftCheck(root)
	if err != nil {
		t.Fatal(err)
	}
	if !report.OK || report.Summary.KotlinDispatchCalls != 3 {
		t.Fatalf("expected exactly three registered literals, got %+v", report)
	}
}

func TestSwiftDispatchInterpolation(t *testing.T) {
	var c SwiftContract
	extractSwiftCalls(lexCLike(`bridge.dispatch(type: "rooms.\(name)")
        bridge.dispatch(type: #"rooms.sendMessage"#)`, true), "Fixture.swift", &c)
	if len(c.DispatchCalls) != 1 || c.DispatchCalls[0].Value != "rooms.sendMessage" {
		t.Fatalf("unexpected Swift dispatch calls: %+v", c.DispatchCalls)
	}
}

func TestNegativeMissingHostOpInSwiftAndKotlin(t *testing.T) {
	root := writeSyntheticRepo(t)
	mutateFile(t, root,
		"mobile/corebridge/host_adapters.go",
		`_, _ = invokeHostOp(h, "shell.openUrl", nil, nil)`,
		`_, _ = invokeHostOp(h, "shell.openUrl", nil, nil)
	_, _ = invokeHostOp(h, "biometrics.prompt", nil, nil)`,
	)
	assertViolationContains(t, root, `swift/hostops: HostBridgeRouter.swift is missing Go host op "biometrics.prompt"`)
	assertViolationContains(t, root, `kotlin/hostops: HostBridge.kt is missing Go host op "biometrics.prompt"`)
}

func TestNegativeSnapshotScopeDrift(t *testing.T) {
	root := writeSyntheticRepo(t)
	mutateFile(t, root,
		"mobile/ios/Packages/LingerFeatures/Sources/LingerFeatures/AppState/LingerAppStore.swift",
		`"rooms"`,
		`"nonexistent_scope"`,
	)
	assertViolationContains(t, root, `swift/snapshot: unknown snapshot scope "nonexistent_scope"`)
}

func TestNegativeEventTypeDrift(t *testing.T) {
	root := writeSyntheticRepo(t)
	mutateFile(t, root,
		"mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/LingerAppViewModel.kt",
		`"route.changed"`,
		`"route.renamed"`,
	)
	assertViolationContains(t, root, `kotlin/events: LingerAppViewModel.kt handles unknown event "route.renamed"`)
}

func TestNegativeCABIExportMismatch(t *testing.T) {
	root := writeSyntheticRepo(t)
	mutateFile(t, root,
		"mobile/cmd/liblingercore/exports.go",
		`func linger_free() {}`,
		`func linger_free() {}

//export linger_ping
func linger_ping() {}`,
	)
	assertViolationContains(t, root, `swift/c-abi: CoreBridgeRuntime.swift does not reference Go //export "linger_ping"`)
	assertViolationContains(t, root, `kotlin/c-abi: lingercore_jni.c does not reference Go //export "linger_ping"`)
}

func TestNegativeWorkspaceActionBoundaryDrift(t *testing.T) {
	root := writeSyntheticRepo(t)
	mutateFile(t, root,
		"mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/WorkspaceRequest.kt",
		`"host", "prefs"`,
		`"host", "prefs", "rooms"`,
	)
	assertViolationContains(t, root, `kotlin/workspaceAction: WorkspaceRequest.kt has extra unscoped prefix "rooms"`)
}

func TestNegativeSchemaVersionDrift(t *testing.T) {
	root := writeSyntheticRepo(t)
	mutateFile(t, root,
		"mobile/ios/Packages/LingerCoreBridge/Sources/LingerCoreBridge/CoreBridgeModels.swift",
		`schemaVersion: Int = 1`,
		`schemaVersion: Int = 2`,
	)
	assertViolationContains(t, root, `swift/schema: CoreBridgeConstants.schemaVersion=2 != Go SchemaVersion=1`)
}

func TestNegativeDTOWireFieldDrift(t *testing.T) {
	root := writeSyntheticRepo(t)
	mutateFile(t, root,
		"mobile/ios/Packages/LingerCoreBridge/Sources/LingerCoreBridge/CoreBridgeModels.swift",
		`case demoMode = "demo_mode"`,
		`case demoMode = "demo_mode_typo"`,
	)
	mutateFile(t, root,
		"mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/CoreModels.kt",
		`@SerialName("demo_mode")`,
		`@SerialName("demo_mode_renamed")`,
	)
	assertViolationContains(t, root, `swift/dto: StartConfigDTO`)
	assertViolationContains(t, root, `demo_mode_typo`)
	assertViolationContains(t, root, `kotlin/dto: StartConfigDto`)
	assertViolationContains(t, root, `demo_mode_renamed`)
}
