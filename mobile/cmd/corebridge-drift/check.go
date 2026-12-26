package main

import (
	"fmt"
	"sort"
	"strings"
)

// Summary reports counts verified across Go, Swift, and Kotlin CoreBridge surfaces.
type Summary struct {
	GoActions                 int `json:"go_actions"`
	SwiftDispatchCalls        int `json:"swift_dispatch_calls"`
	KotlinDispatchCalls       int `json:"kotlin_dispatch_calls"`
	GoHostOps                 int `json:"go_host_ops"`
	GoSnapshotScopes          int `json:"go_snapshot_scopes"`
	GoEvents                  int `json:"go_events"`
	GoCExports                int `json:"go_c_exports"`
	SwiftDTOsChecked          int `json:"swift_dtos_checked"`
	KotlinDTOsChecked         int `json:"kotlin_dtos_checked"`
	ProtocolDTOsChecked       int `json:"protocol_dtos_checked"`
	WorkspaceScopedActions    int `json:"workspace_scoped_actions"`
	WorkspaceUnscopedPrefixes int `json:"workspace_unscoped_prefixes"`
	SchemaVersion             int `json:"schema_version"`
}

// Report is the output of a complete cross-platform CoreBridge drift check.
type Report struct {
	OK         bool     `json:"ok"`
	Summary    Summary  `json:"summary"`
	Violations []string `json:"violations,omitempty"`
}

func runDriftCheck(repoRoot string) (*Report, error) {
	goC, err := extractGoContract(repoRoot)
	if err != nil {
		return nil, err
	}
	swC, err := extractSwiftContract(repoRoot)
	if err != nil {
		return nil, err
	}
	ktC, err := extractKotlinContract(repoRoot)
	if err != nil {
		return nil, err
	}

	var violations []string

	// Sanity floor checks so parser bugs can never pass silently on empty extracts.
	if len(goC.Actions) == 0 {
		violations = append(violations, "go/actions: extracted 0 CoreBridge actions from mobile/corebridge/*.go")
	}
	if len(goC.HostOps) == 0 {
		violations = append(violations, "go/hostops: extracted 0 invokeHostOp operations from mobile/corebridge/*.go")
	}
	if len(goC.CExports) == 0 {
		violations = append(violations, "go/c-abi: extracted 0 //export symbols from mobile/cmd/liblingercore/*.go")
	}

	// 1. Go duplicate actions & Swift/Kotlin dispatch calls against Go Action Registry.
	for _, dup := range goC.DuplicateActions {
		violations = append(violations, fmt.Sprintf("go/actions: duplicate CoreBridge action handler: %s", dup))
	}
	for _, call := range swC.DispatchCalls {
		if _, ok := goC.Actions[call.Value]; !ok {
			violations = append(violations, fmt.Sprintf("swift/actions: unknown CoreBridge action %q at %s:%d", call.Value, call.File, call.Line))
		}
	}
	for _, call := range ktC.DispatchCalls {
		if _, ok := goC.Actions[call.Value]; !ok {
			violations = append(violations, fmt.Sprintf("kotlin/actions: unknown CoreBridge action %q at %s:%d", call.Value, call.File, call.Line))
		}
	}

	// 2. HostBridge op bidirectional parity: Go invokeHostOp <-> Swift HostBridgeRouter <-> Kotlin HostBridge.
	for _, op := range sortedKeys(goC.HostOps) {
		if _, ok := swC.HostOps[op]; !ok {
			violations = append(violations, fmt.Sprintf("swift/hostops: HostBridgeRouter.swift is missing Go host op %q (defined at %s)", op, goC.HostOps[op]))
		}
		if _, ok := ktC.HostOps[op]; !ok {
			violations = append(violations, fmt.Sprintf("kotlin/hostops: HostBridge.kt is missing Go host op %q (defined at %s)", op, goC.HostOps[op]))
		}
	}
	for _, op := range sortedKeys(swC.HostOps) {
		if _, ok := goC.HostOps[op]; !ok {
			violations = append(violations, fmt.Sprintf("swift/hostops: HostBridgeRouter.swift handles unknown host op %q at %s", op, swC.HostOps[op]))
		}
	}
	for _, op := range sortedKeys(ktC.HostOps) {
		if _, ok := goC.HostOps[op]; !ok {
			violations = append(violations, fmt.Sprintf("kotlin/hostops: HostBridge.kt handles unknown host op %q at %s", op, ktC.HostOps[op]))
		}
	}

	// 3. Snapshot scopes parity: Go Runtime.Snapshot <-> Swift & Kotlin snapshot calls.
	for _, call := range swC.SnapshotCalls {
		if !isValidSnapshotScope(call.Value, goC) {
			violations = append(violations, fmt.Sprintf("swift/snapshot: unknown snapshot scope %q at %s:%d", call.Value, call.File, call.Line))
		}
	}
	for _, call := range ktC.SnapshotCalls {
		if !isValidSnapshotScope(call.Value, goC) {
			violations = append(violations, fmt.Sprintf("kotlin/snapshot: unknown snapshot scope %q at %s:%d", call.Value, call.File, call.Line))
		}
	}

	// 4. EventEnvelope type parity: Go EventEnvelope <-> Swift & Kotlin event switches.
	for _, ev := range swC.EventHandlers {
		if _, ok := goC.Events[ev.Value]; !ok {
			violations = append(violations, fmt.Sprintf("swift/events: LingerAppStore.swift handles unknown event %q at %s:%d", ev.Value, ev.File, ev.Line))
		}
	}
	for _, ev := range ktC.EventHandlers {
		if _, ok := goC.Events[ev.Value]; !ok {
			violations = append(violations, fmt.Sprintf("kotlin/events: LingerAppViewModel.kt handles unknown event %q at %s:%d", ev.Value, ev.File, ev.Line))
		}
	}

	// 5. C ABI //export parity + Kotlin external fun <-> JNI exports parity.
	for _, sym := range sortedKeys(goC.CExports) {
		if !swC.CExportsUsed[sym] {
			violations = append(violations, fmt.Sprintf("swift/c-abi: CoreBridgeRuntime.swift does not reference Go //export %q (defined at %s)", sym, goC.CExports[sym]))
		}
		if !ktC.CExportsUsed[sym] {
			violations = append(violations, fmt.Sprintf("kotlin/c-abi: lingercore_jni.c does not reference Go //export %q (defined at %s)", sym, goC.CExports[sym]))
		}
	}
	for _, extMethod := range sortStringsMapKeys(ktC.ExternalNatives) {
		if !ktC.JNIExports[extMethod] {
			violations = append(violations, fmt.Sprintf("kotlin/jni: CoreBridge.kt external fun %q missing JNIEXPORT in lingercore_jni.c", extMethod))
		}
	}
	for _, jniMethod := range sortStringsMapKeys(ktC.JNIExports) {
		if !ktC.ExternalNatives[jniMethod] {
			violations = append(violations, fmt.Sprintf("kotlin/jni: lingercore_jni.c exports %q with no matching external fun in CoreBridge.kt", jniMethod))
		}
	}

	// 6. Workspace security boundary parity: Go workspaceAction <-> Kotlin workspaceAction.
	for _, act := range sortStringsMapKeys(goC.WorkspaceScopedActions) {
		if _, ok := goC.Actions[act]; !ok {
			violations = append(violations, fmt.Sprintf("go/workspaceAction: scoped action override %q is not a registered CoreBridge action", act))
		}
		if !ktC.WorkspaceScopedActions[act] {
			violations = append(violations, fmt.Sprintf("kotlin/workspaceAction: WorkspaceRequest.kt missing scoped action override %q present in Go corebridge", act))
		}
	}
	for _, act := range sortStringsMapKeys(ktC.WorkspaceScopedActions) {
		if !goC.WorkspaceScopedActions[act] {
			violations = append(violations, fmt.Sprintf("kotlin/workspaceAction: WorkspaceRequest.kt has extra scoped action override %q absent in Go corebridge", act))
		}
	}
	for _, pfx := range sortStringsMapKeys(goC.WorkspaceUnscopedPrefixes) {
		if !ktC.WorkspaceUnscopedPrefixes[pfx] {
			violations = append(violations, fmt.Sprintf("kotlin/workspaceAction: WorkspaceRequest.kt missing unscoped prefix %q present in Go corebridge", pfx))
		}
	}
	for _, pfx := range sortStringsMapKeys(ktC.WorkspaceUnscopedPrefixes) {
		if !goC.WorkspaceUnscopedPrefixes[pfx] {
			violations = append(violations, fmt.Sprintf("kotlin/workspaceAction: WorkspaceRequest.kt has extra unscoped prefix %q absent in Go corebridge", pfx))
		}
	}

	// 7. SchemaVersion parity across Go, Swift, and Kotlin.
	if goC.SchemaVersion <= 0 {
		violations = append(violations, fmt.Sprintf("go/schema: invalid SchemaVersion=%d in mobile/corebridge/protocol.go", goC.SchemaVersion))
	}
	if swC.SchemaVersion != goC.SchemaVersion {
		violations = append(violations, fmt.Sprintf("swift/schema: CoreBridgeConstants.schemaVersion=%d != Go SchemaVersion=%d", swC.SchemaVersion, goC.SchemaVersion))
	}
	if ktC.SchemaVersion != goC.SchemaVersion {
		violations = append(violations, fmt.Sprintf("kotlin/schema: CORE_SCHEMA_VERSION=%d != Go SchemaVersion=%d", ktC.SchemaVersion, goC.SchemaVersion))
	}

	// 8. DTO JSON wire-field parity across Go <-> Swift & Go <-> Kotlin.
	protoChecked := 0
	swChecked := checkClientDTOs("swift", swC.DTOs, goC, &protoChecked, &violations)
	ktChecked := checkClientDTOs("kotlin", ktC.DTOs, goC, &protoChecked, &violations)

	sort.Strings(violations)
	return &Report{
		OK: len(violations) == 0,
		Summary: Summary{
			GoActions:                 len(goC.Actions),
			SwiftDispatchCalls:        len(swC.DispatchCalls),
			KotlinDispatchCalls:       len(ktC.DispatchCalls),
			GoHostOps:                 len(goC.HostOps),
			GoSnapshotScopes:          len(goC.SnapshotScopes),
			GoEvents:                  len(goC.Events),
			GoCExports:                len(goC.CExports),
			SwiftDTOsChecked:          swChecked,
			KotlinDTOsChecked:         ktChecked,
			ProtocolDTOsChecked:       protoChecked,
			WorkspaceScopedActions:    len(goC.WorkspaceScopedActions),
			WorkspaceUnscopedPrefixes: len(goC.WorkspaceUnscopedPrefixes),
			SchemaVersion:             goC.SchemaVersion,
		},
		Violations: violations,
	}, nil
}

func checkClientDTOs(lang string, dtos []ClientDTO, goC *GoContract, protoChecked *int, violations *[]string) int {
	checked := 0
	for _, dto := range dtos {
		key := canonicalDTOName(dto.Name)
		candidates := goC.AllStructsByKey[key]
		if len(candidates) == 0 {
			continue
		}

		// Protocol DTOs are authoritative 1:1 envelopes and scopes; match them strictly.
		if protoFields, isProto := findProtocolStruct(dto.Name, goC.ProtocolStructs); isProto {
			*protoChecked++
			checked++
			bad := diffUnknownKeys(dto.Keys, protoFields)
			if len(bad) > 0 {
				*violations = append(*violations, fmt.Sprintf("%s/dto: %s (%s:%d) has wire key(s) %v not in Go protocol struct", lang, dto.Name, dto.File, dto.Line, bad))
			}
			continue
		}

		// Only enforce DTOs owned by mobile/corebridge or non-api internal domain
		// packages. Pure internal/api structs are often enriched with ad-hoc
		// corebridge map[string]any keys (e.g. "demo") or client-local UI fields;
		// internal/api structs still participate as fallback candidates when a
		// same-named corebridge wrapper struct exists (e.g. TenantUsageSummaryDTO).
		hasCoreBridgeOwned := false
		for _, cand := range candidates {
			if cand.Package != "api" {
				hasCoreBridgeOwned = true
				break
			}
		}
		if !hasCoreBridgeOwned {
			continue
		}

		// For CoreBridge-owned DTOs, find the best matching Go struct candidate
		// (same canonical name). Only enforce when at least one candidate shares
		// >= 1 wire key with the client DTO (avoiding unrelated helper types that
		// happen to share a generic name).
		bestOverlap := 0
		bestBad := []string(nil)
		bestCandidate := ""
		matchedClean := false
		for _, cand := range candidates {
			overlap := countOverlap(dto.Keys, cand.Fields)
			bad := diffUnknownKeys(dto.Keys, cand.Fields)
			if len(bad) == 0 && overlap > 0 {
				matchedClean = true
				break
			}
			if overlap > bestOverlap || (overlap == bestOverlap && (bestBad == nil || len(bad) < len(bestBad))) {
				bestOverlap = overlap
				bestBad = bad
				bestCandidate = cand.Package + "." + cand.Name + " (" + cand.File + ")"
			}
		}
		if matchedClean {
			checked++
			continue
		}
		if bestOverlap > 0 && len(bestBad) > 0 {
			checked++
			*violations = append(*violations, fmt.Sprintf("%s/dto: %s (%s:%d) has wire key(s) %v not in Go %s", lang, dto.Name, dto.File, dto.Line, bestBad, bestCandidate))
		}
	}
	return checked
}

func findProtocolStruct(clientName string, proto map[string]map[string]bool) (map[string]bool, bool) {
	want := canonicalDTOName(clientName)
	for goName, fields := range proto {
		if canonicalDTOName(goName) == want {
			return fields, true
		}
	}
	return nil, false
}

func diffUnknownKeys(clientKeys, goFields map[string]bool) []string {
	var bad []string
	for k := range clientKeys {
		if !goFields[k] {
			bad = append(bad, k)
		}
	}
	sort.Strings(bad)
	return bad
}

func countOverlap(a, b map[string]bool) int {
	n := 0
	for k := range a {
		if b[k] {
			n++
		}
	}
	return n
}

func isValidSnapshotScope(scope string, goC *GoContract) bool {
	if goC.SnapshotScopes[scope] {
		return true
	}
	for pfx := range goC.SnapshotPrefixes {
		if strings.HasPrefix(scope, pfx) {
			return true
		}
	}
	return false
}

func sortedKeys(m map[string]string) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
