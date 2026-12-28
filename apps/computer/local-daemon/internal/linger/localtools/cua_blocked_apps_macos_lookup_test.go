package localtools

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func TestMacOSBlockedAppsNameLookupDeduplication(t *testing.T) {
	origStart := lookupPIDStart
	origInfo := lookupPIDAppInfo
	origWinOwner := lookupWindowOwnerPID
	origByName := lookupAppBundleByName
	t.Cleanup(func() {
		lookupPIDStart = origStart
		lookupPIDAppInfo = origInfo
		lookupWindowOwnerPID = origWinOwner
		lookupAppBundleByName = origByName
		pidAppCacheMu.Lock()
		clear(pidAppCache)
		pidAppCacheMu.Unlock()
		windowOwnerCacheMu.Lock()
		clear(windowOwnerCache)
		windowOwnerCacheMu.Unlock()
	})

	lookupPIDStart = func(context.Context, int) (string, error) { return "t-mac-dedup", nil }
	lookupPIDAppInfo = func(_ context.Context, pid int) (string, string, bool) {
		switch pid {
		case 101:
			return "com.1password.1password", "1Password", true
		case 102:
			return "com.apple.Safari", "Safari", true
		default:
			return "", "", false
		}
	}
	lookupWindowOwnerPID = func(_ context.Context, wid int) (int, bool, error) {
		switch wid {
		case 201:
			return 101, true, nil
		case 202:
			return 102, true, nil
		default:
			return 0, false, nil
		}
	}

	var lookupCalls []string
	lookupAppBundleByName = func(_ context.Context, name string) (string, string, bool) {
		lookupCalls = append(lookupCalls, name)
		switch strings.ToLower(strings.TrimSpace(name)) {
		case "safari":
			return "com.apple.Safari", "Safari", true
		case "1password":
			return "com.1password.1password", "1Password", true
		default:
			return "", "", false
		}
	}

	store := permission.NewCuaBlockedAppsStore("")
	if _, err := store.Save([]permission.CuaBlockedAppEntry{
		{ID: "mac-1pw", Label: "1Password", MatchKind: permission.CuaMatchKindBundleID, Pattern: "com.1password.1password", Source: permission.CuaBlockedSourcePreset},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}
	op := &operation{manager: &Manager{goos: "darwin", cuaBlockedApps: store}}

	// 1. Allowed launch_app: at most 1 lookup across both resolveDarwinAppTargetForBlock
	// and resolveAppTarget for hits, .app suffixes, bundle paths, duplicate fields, and misses.
	allowedLaunchCases := []struct {
		name       string
		args       string
		wantBundle string
		wantQuery  string
		maxLookups int
	}{
		{name: "Safari hit", args: `{"name":"Safari"}`, wantBundle: "com.apple.Safari", wantQuery: "Safari", maxLookups: 1},
		{name: "Safari bundle_id only zero lookups", args: `{"bundle_id":"com.apple.Safari"}`, wantBundle: "com.apple.Safari", maxLookups: 0},
		{name: "Safari bundle_id and name hit", args: `{"bundle_id":"com.apple.Safari","name":"Safari"}`, wantBundle: "com.apple.Safari", wantQuery: "Safari", maxLookups: 1},
		{name: "Safari.app suffix hit", args: `{"name":"Safari.app"}`, wantBundle: "com.apple.Safari", wantQuery: "Safari", maxLookups: 1},
		{name: "Safari uppercase .APP suffix hit", args: `{"name":"Safari.APP"}`, wantBundle: "com.apple.Safari", wantQuery: "Safari", maxLookups: 1},
		{name: "Safari bundle path hit in name", args: `{"name":"/Applications/Safari.app"}`, wantBundle: "com.apple.Safari", wantQuery: "Safari", maxLookups: 1},
		{name: "Safari bundle path trailing slash hit", args: `{"name":"/Applications/Safari.app/"}`, wantBundle: "com.apple.Safari", wantQuery: "Safari", maxLookups: 1},
		{name: "duplicate case-variant app and name hit", args: `{"app":"safari","name":"Safari"}`, wantBundle: "com.apple.Safari", wantQuery: "safari", maxLookups: 1},
		{name: "mixed bare app and .app name hit", args: `{"app":"Safari","name":"Safari.app"}`, wantBundle: "com.apple.Safari", wantQuery: "Safari", maxLookups: 1},
		{name: "bare name miss", args: `{"name":"R2Missing"}`, wantBundle: "", wantQuery: "R2Missing", maxLookups: 1},
		{name: "bare app miss", args: `{"app":"R2Missing"}`, wantBundle: "", wantQuery: "R2Missing", maxLookups: 1},
		{name: "suffix .app name miss", args: `{"name":"R2Missing.app"}`, wantBundle: "", wantQuery: "R2Missing", maxLookups: 1},
		{name: "suffix .app app miss", args: `{"app":"R2Missing.app"}`, wantBundle: "", wantQuery: "R2Missing", maxLookups: 1},
		{name: "uppercase .APP suffix miss", args: `{"name":"R2Missing.APP"}`, wantBundle: "", wantQuery: "R2Missing", maxLookups: 1},
		{name: "bundle path .app miss in path", args: `{"path":"/Applications/R2Missing.app"}`, wantBundle: "", wantQuery: "R2Missing", maxLookups: 1},
		{name: "bundle path .app miss in name", args: `{"name":"/Applications/R2Missing.app"}`, wantBundle: "", wantQuery: "R2Missing", maxLookups: 1},
		{name: "bundle path trailing slash miss", args: `{"path":"/Applications/R2Missing.app/"}`, wantBundle: "", wantQuery: "R2Missing", maxLookups: 1},
		{name: "mixed bare and .app and path miss", args: `{"app":"R2Missing","name":"R2Missing.app","path":"/Applications/R2Missing.app"}`, wantBundle: "", wantQuery: "R2Missing", maxLookups: 1},
		{name: "duplicate case-variant unknown app miss", args: `{"app":"nonexistentapp","name":"NonExistentApp"}`, wantBundle: "", wantQuery: "nonexistentapp", maxLookups: 1},
		{name: "bare dot-app empty stem zero lookups", args: `{"name":".app"}`, wantBundle: "", maxLookups: 0},
	}
	for _, tc := range allowedLaunchCases {
		t.Run("launch_app/"+tc.name, func(t *testing.T) {
			lookupCalls = nil
			target := op.resolveCrossOSAppTarget(context.Background(), "launch_app", json.RawMessage(tc.args))
			if tc.wantBundle != "" {
				if target == nil || target.BundleID != tc.wantBundle {
					t.Fatalf("resolveCrossOSAppTarget(%s) = %+v, want bundle %q", tc.args, target, tc.wantBundle)
				}
			} else if target != nil {
				t.Fatalf("resolveCrossOSAppTarget(%s) = %+v, want nil", tc.args, target)
			}
			if len(lookupCalls) > tc.maxLookups {
				t.Fatalf("resolveCrossOSAppTarget(launch_app, %s) performed %d bundle lookups (%v), want <= %d", tc.args, len(lookupCalls), lookupCalls, tc.maxLookups)
			}
			if tc.wantQuery != "" && len(lookupCalls) == 1 && !strings.EqualFold(lookupCalls[0], tc.wantQuery) {
				t.Fatalf("resolveCrossOSAppTarget(launch_app, %s) queried %q, want canonical %q", tc.args, lookupCalls[0], tc.wantQuery)
			}

			lookupCalls = nil
			if err := op.checkBlockedComputerCall(context.Background(), "launch_app", json.RawMessage(tc.args)); err != nil {
				t.Fatalf("checkBlockedComputerCall(launch_app, %s) unexpected err: %v", tc.args, err)
			}
			if len(lookupCalls) > tc.maxLookups {
				t.Fatalf("checkBlockedComputerCall(launch_app, %s) performed %d lookups (%v), want <= %d", tc.args, len(lookupCalls), lookupCalls, tc.maxLookups)
			}
			if tc.wantQuery != "" && len(lookupCalls) == 1 && !strings.EqualFold(lookupCalls[0], tc.wantQuery) {
				t.Fatalf("checkBlockedComputerCall(launch_app, %s) queried %q, want canonical %q", tc.args, lookupCalls[0], tc.wantQuery)
			}
		})
	}

	// 2. Direct resolveAppTarget handles bare and .app suffix with 1 canonical lookup and cache reuse.
	t.Run("resolveAppTarget/direct_suffix_hit_and_miss", func(t *testing.T) {
		ctx := withDarwinAppBundleLookupCache(context.Background())

		lookupCalls = nil
		gotHit := op.resolveAppTarget(ctx, "launch_app", json.RawMessage(`{"name":"Safari.app"}`))
		if gotHit == nil || gotHit.BundleID != "com.apple.Safari" {
			t.Fatalf("resolveAppTarget(Safari.app) = %+v, want com.apple.Safari", gotHit)
		}
		gotHit2 := op.resolveAppTarget(ctx, "launch_app", json.RawMessage(`{"name":"Safari"}`))
		if gotHit2 == nil || gotHit2.BundleID != "com.apple.Safari" {
			t.Fatalf("resolveAppTarget(Safari) = %+v, want com.apple.Safari", gotHit2)
		}
		if len(lookupCalls) != 1 || lookupCalls[0] != "Safari" {
			t.Fatalf("direct Safari.app + Safari lookups = %v, want [Safari]", lookupCalls)
		}

		lookupCalls = nil
		if gotMiss := op.resolveAppTarget(ctx, "launch_app", json.RawMessage(`{"name":"R2Missing.app"}`)); gotMiss != nil {
			t.Fatalf("resolveAppTarget(R2Missing.app) = %+v, want nil", gotMiss)
		}
		if gotMiss2 := op.resolveAppTarget(ctx, "launch_app", json.RawMessage(`{"name":"R2Missing"}`)); gotMiss2 != nil {
			t.Fatalf("resolveAppTarget(R2Missing) = %+v, want nil", gotMiss2)
		}
		if len(lookupCalls) != 1 || lookupCalls[0] != "R2Missing" {
			t.Fatalf("direct R2Missing.app + R2Missing lookups = %v, want [R2Missing]", lookupCalls)
		}
	})

	// 3. Allowed click (including element names with .app suffix) performs 0 name lookups.
	allowedClickCases := []struct {
		name string
		tool string
		args string
	}{
		{name: "click with pid window_id and button name", tool: "click", args: `{"pid":102,"window_id":202,"name":"UnknownButton"}`},
		{name: "click with bare button name miss", tool: "click", args: `{"name":"UnknownButton"}`},
		{name: "click with .app button name miss", tool: "click", args: `{"name":"R2Missing.app"}`},
		{name: "click with unseen element_token and button name miss", tool: "click", args: `{"element_token":"unseen:1","name":"UnknownButton"}`},
		{name: "click with coords and button name miss", tool: "click", args: `{"x":100,"y":200,"name":"UnknownButton"}`},
		{name: "run_actions click with bare button name miss", tool: "run_actions", args: `{"actions":[{"tool":"click","name":"UnknownButton"}]}`},
	}
	for _, tc := range allowedClickCases {
		t.Run("click/"+tc.name, func(t *testing.T) {
			lookupCalls = nil
			if err := op.checkBlockedComputerCall(context.Background(), tc.tool, json.RawMessage(tc.args)); err != nil {
				t.Fatalf("checkBlockedComputerCall(%s, %s) unexpected err: %v", tc.tool, tc.args, err)
			}
			if len(lookupCalls) != 0 {
				t.Fatalf("%s(%s) performed %d redundant bundle lookups (%v), want 0", tc.tool, tc.args, len(lookupCalls), lookupCalls)
			}
		})
	}

	// 4. Blocked decoy-field launch_app/click remain hard-denied with deduped lookups.
	blockedDecoyCases := []struct {
		name       string
		tool       string
		args       string
		maxLookups int
	}{
		{name: "decoy bundle_id with blocked name", tool: "launch_app", args: `{"bundle_id":"com.apple.Safari","name":"1Password"}`, maxLookups: 1},
		{name: "decoy bundle_id with blocked .app name", tool: "launch_app", args: `{"bundle_id":"com.apple.Safari","name":"1Password.app"}`, maxLookups: 1},
		{name: "decoy name with blocked path", tool: "launch_app", args: `{"name":"Safari","path":"/Applications/1Password.app"}`, maxLookups: 1},
		{name: "decoy name with blocked trailing-slash path", tool: "launch_app", args: `{"name":"Safari","path":"/Applications/1Password.app/"}`, maxLookups: 1},
		{name: "decoy pid with blocked window_id", tool: "click", args: `{"pid":102,"window_id":201}`, maxLookups: 0},
		{name: "decoy pid with blocked bundle_id", tool: "click", args: `{"pid":102,"bundle_id":"com.1password.1password"}`, maxLookups: 0},
		{name: "decoy pid with blocked app", tool: "click", args: `{"pid":102,"app":"1Password"}`, maxLookups: 1},
		{name: "decoy pid with blocked .app app", tool: "click", args: `{"pid":102,"app":"1Password.app"}`, maxLookups: 1},
	}
	for _, tc := range blockedDecoyCases {
		t.Run("blocked/"+tc.name, func(t *testing.T) {
			lookupCalls = nil
			err := op.checkBlockedComputerCall(context.Background(), tc.tool, json.RawMessage(tc.args))
			if err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
				t.Fatalf("%s(%s) = %v, want %s", tc.tool, tc.args, err, permission.CodeCuaAppBlockedByUser)
			}
			if len(lookupCalls) > tc.maxLookups {
				t.Fatalf("%s(%s) performed %d lookups (%v), want <= %d", tc.tool, tc.args, len(lookupCalls), lookupCalls, tc.maxLookups)
			}
		})
	}

	// 5. run_script deduplicates repeated bare and .app app references across args and script body.
	for _, tc := range []struct {
		name string
		args string
	}{
		{name: "hit", args: `{"args":{"app":"Safari.app"},"script":"const a = cua.getApp('Safari'); const b = cua.getApp('safari');"}`},
		{name: "bare_miss", args: `{"args":{"app":"UnknownApp"},"script":"const a = cua.getApp('UnknownApp'); const b = cua.getApp('unknownapp');"}`},
		{name: "suffix_miss", args: `{"args":{"app":"R2Missing.app"},"script":"const a = cua.getApp('R2Missing'); const b = cua.getApp('R2Missing.app');"}`},
	} {
		t.Run("run_script/"+tc.name, func(t *testing.T) {
			lookupCalls = nil
			if err := op.checkBlockedComputerCall(context.Background(), "run_script", json.RawMessage(tc.args)); err != nil {
				t.Fatalf("checkBlockedComputerCall(run_script, %s) unexpected err: %v", tc.args, err)
			}
			if len(lookupCalls) > 1 {
				t.Fatalf("run_script(%s) performed %d lookups (%v), want <= 1", tc.args, len(lookupCalls), lookupCalls)
			}
		})
	}
}
