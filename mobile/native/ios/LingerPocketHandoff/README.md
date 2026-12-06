# LingerPocketHandoff (iOS SwiftPM Package)

`mobile/native/ios/LingerPocketHandoff` is a standalone SwiftPM library (`swift-tools-version: 5.9`, iOS 17+ / macOS 14+) providing LingerX's zero-secret iOS Live Activity (Dynamic Island + Lock Screen) and Action Button Lock-Screen Intercom (`AppIntents`) layer.

## Architecture

| File                            | Responsibility                                                                                                                                                                                                                                                          |
| :------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PocketHandoffTypes.swift`      | Zero-secret Codable wire models (`StudioAgentState`, `PocketRiskTier`, `PocketHandoffHandle`, `PocketHandoffAttributesPayload`, `PocketHandoffContentState`), `<= 18`-char compact headline formatting, and percent-encoded `lingerx://` deep-link routing.             |
| `LiveActivityCoordinator.swift` | Actor-isolated `LiveActivityCoordinator`, `LiveActivityDriver` protocol, iOS `ActivityKitLiveActivityDriver`, active-only handoff gating, immediate zero-zombie end on Mac unlock, and `apns-la:<lowercase-hex>` token validation/bridging.                             |
| `PocketHandoffWidget.swift`     | Platform-neutral `PocketHandoffThemePalette` (`TownLight` `#F5F4F0` / `TownDark` `#141413` + risk tokens) and iOS `PocketHandoffLiveActivityWidget` covering Lock Screen, Expanded, Compact, and Minimal Dynamic Island views with `accessibilityReduceMotion` support. |
| `TalkToMacIntent.swift`         | Four-beat `TalkToMacController` (`listening` -> `connectingMac` -> `speaking` -> 120s auto-dismiss), `OfflineIntercomQueue` fallback with warm EN / zh-Hans copy, and `TalkToMacAppIntent` + `LingerPocketShortcutsProvider` for iPhone Action Button binding.          |

## APNs Live Activity JSON Contract

All payloads transmitted through Relay and APNs are strictly **zero-secret**: they carry only opaque IDs, short agent status labels, numeric counters, and risk tiers (never prompts, diffs, credentials, or message bodies).

### Push-to-Start (`apns-push-type: liveactivity`)

```json
{
  "aps": {
    "timestamp": 1733400000,
    "event": "start",
    "attributes-type": "PocketHandoffActivityAttributes",
    "attributes": {
      "host_id": "mac-studio-01",
      "host_name": "Studio Mac"
    },
    "content-state": {
      "active_count": 2,
      "primary_agent_label": "Architect",
      "primary_avatar_key": "architect",
      "state": "working",
      "progress_current": 14,
      "progress_total": 18,
      "needs_you_count": 0,
      "risk_tier": "none",
      "handle": {
        "host_id": "mac-studio-01",
        "room_id": "room_abc123",
        "event_id": "evt_987",
        "decision_id": null
      }
    }
  }
}
```

### Content Update & Immediate End

- **Update (`event: "update"`)**: sends the same `content-state` JSON schema to the per-activity `apns-la:<lowercase-hex>` token.
- **End on Mac Unlock (`event: "end"`)**: sets `dismissal-date` to immediate so no stale Live Activity remains on the Lock Screen or Dynamic Island.
- **High-Risk Guardrail**: when `risk_tier == "high"`, Lock Screen and Expanded Dynamic Island CTAs render `"Inspect Diff"` and deep-link to `lingerx://approval/<decision_id>?room_id=...&host_id=...&event_id=...` for full diff inspection and Face ID confirmation. Inline blind approval is strictly forbidden for high-risk decisions.

## Xcode `.appex` & Action Button Wiring

1. **Add SwiftPM Dependency**: link `mobile/native/ios/LingerPocketHandoff` to both the main iOS app target and the WidgetKit extension (`.appex`) target.
2. **Enable Live Activities in `Info.plist`**:
   - Add `NSSupportsLiveActivities = YES` to the main app `Info.plist`.
   - Optionally add `NSSupportsLiveActivitiesFrequentUpdates = YES` for high-cadence progress updates.
3. **Register the Widget in the `.appex` `WidgetBundle`**:

```swift
import LingerPocketHandoff
import SwiftUI
import WidgetKit

@main
struct LingerPocketWidgetBundle: WidgetBundle {
    var body: some Widget {
        PocketHandoffLiveActivityWidget()
    }
}
```

4. **Shared App Group**: enable a shared App Group entitlement (for example `group.dev.oldwinter.lingerx.mobile`) on both the main app and the `.appex` target to share offline queued intercom utterances and latest host metadata.
5. **Bridge APNs Live Activity Tokens**: instantiate `LiveActivityCoordinator(driver: ActivityKitLiveActivityDriver())` in the main app, call `startObservingPushToStartTokens()`, and forward emitted `apns-la:<lowercase-hex>` tokens to Relay.
6. **Action Button Shortcut**: register your live `TalkToMacController` via `TalkToMacIntentRegistry.shared.configure(controller:defaultHostID:)` at launch. Users can then assign **"Talk to LingerX Mac"** from `LingerPocketShortcutsProvider` directly to the iPhone Action Button in **Settings -> Action Button -> Shortcut**.

## Run Swift Unit Tests on macOS

```sh
cd mobile/native/ios/LingerPocketHandoff
swift test
# If running under macOS Command Line Tools without full Xcode and swiftbuild
# reports a missing TestingMacros plugin, pass the CLT testing plugin path:
swift test -Xswiftc -plugin-path -Xswiftc "$(xcode-select -p)/usr/lib/swift/host/plugins/testing"
```
