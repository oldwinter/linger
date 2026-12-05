package androide2e

import (
	"fmt"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/i18n"
)

func TestParseBoundsAndCenter(t *testing.T) {
	b, err := ParseBounds("[100,200][500,320]")
	if err != nil {
		t.Fatalf("ParseBounds: %v", err)
	}
	if !b.IsValid() || b.Width() != 400 || b.Height() != 120 {
		t.Fatalf("unexpected bounds: %+v", b)
	}
	cx, cy := b.Center()
	if cx != 300 || cy != 260 {
		t.Fatalf("Center = (%d, %d), want (300, 260)", cx, cy)
	}
	if _, err := ParseBounds("bad"); err == nil {
		t.Fatal("expected error on invalid bounds")
	}
}

func TestParseUIHierarchyAndBilingualLookup(t *testing.T) {
	zhScan := i18n.Tp("zh-Hans", "connect.scan_qr", nil)
	zhMore := i18n.Tp("zh-Hans", "tab.more", nil)

	xmlDump := fmt.Sprintf(`<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" class="android.widget.FrameLayout" package="%s" bounds="[0,0][1080,2400]">
    <node index="0" text="%s" class="android.widget.Button" package="%s" clickable="true" enabled="true" bounds="[60,500][1020,640]" />
    <node index="1" text="%s" class="android.view.View" package="%s" clickable="false" enabled="true" bounds="[60,200][300,260]" />
    <node index="2" text="%s" class="android.widget.Button" package="%s" clickable="true" enabled="true" bounds="[864,2180][1080,2340]" />
  </node>
</hierarchy>`, PackageID, zhScan, PackageID, zhMore, PackageID, zhMore, PackageID)

	nodes, err := ParseUIHierarchy(xmlDump)
	if err != nil {
		t.Fatalf("ParseUIHierarchy: %v", err)
	}
	if len(nodes) != 4 {
		t.Fatalf("expected 4 flattened nodes, got %d", len(nodes))
	}

	scanLabels := LocalizedLabels("connect.scan_qr")
	btn, ok := FindNode(nodes, NodeQuery{ExactTexts: scanLabels, PreferClickable: true})
	if !ok {
		t.Fatalf("expected LocalizedLabels(%v) to match Chinese Scan QR button", scanLabels)
	}
	if cx, cy := btn.Bounds.Center(); cx != 540 || cy != 570 {
		t.Fatalf("unexpected Scan QR center: (%d, %d)", cx, cy)
	}

	// Bottom-region filter must pick the bottom dock More tab, not the header text.
	moreTab, ok := FindNode(nodes, NodeQuery{
		ExactTexts:      LocalizedLabels("tab.more"),
		PreferClickable: true,
		MinTopY:         2400 * 80 / 100,
	})
	if !ok {
		t.Fatal("expected bottom dock More tab match")
	}
	if moreTab.Bounds.Top != 2180 {
		t.Fatalf("expected bottom dock node (top=2180), got top=%d", moreTab.Bounds.Top)
	}
}

func TestPermissionDialogDetection(t *testing.T) {
	xmlDump := `<hierarchy rotation="0">
  <node text="Allow LingerX to take pictures and record video?" package="com.google.android.permissioncontroller" class="android.widget.TextView" bounds="[80,900][1000,1040]" />
  <node text="While using the app" resource-id="com.android.permissioncontroller:id/permission_allow_foreground_only_button" package="com.google.android.permissioncontroller" class="android.widget.Button" clickable="true" enabled="true" bounds="[120,1100][960,1220]" />
  <node text="Don't allow" resource-id="com.android.permissioncontroller:id/permission_deny_button" package="com.android.permissioncontroller" class="android.widget.Button" clickable="true" enabled="true" bounds="[120,1260][960,1380]" />
</hierarchy>`

	nodes, err := ParseUIHierarchy(xmlDump)
	if err != nil {
		t.Fatalf("ParseUIHierarchy: %v", err)
	}
	if !IsPermissionDialogVisible(nodes) {
		t.Fatal("expected permission dialog to be detected")
	}
	if allow, ok := FindPermissionAllowButton(nodes); !ok || allow.Bounds.Top != 1100 {
		t.Fatalf("unexpected allow button: ok=%v node=%+v", ok, allow)
	}
	if deny, ok := FindPermissionDenyButton(nodes); !ok || deny.Bounds.Top != 1260 {
		t.Fatalf("unexpected deny button: ok=%v node=%+v", ok, deny)
	}
}

func TestANRDialogDetection(t *testing.T) {
	xmlDump := `<hierarchy rotation="0">
  <node text="LingerX isn't responding" resource-id="android:id/alertTitle" package="android" class="android.widget.TextView" bounds="[133,1033][947,1104]" />
  <node text="Close app" resource-id="android:id/aerr_close" package="android" class="android.widget.Button" clickable="true" enabled="true" bounds="[70,1143][1010,1269]" />
  <node text="Wait" resource-id="android:id/aerr_wait" package="android" class="android.widget.Button" clickable="true" enabled="true" bounds="[70,1269][1010,1395]" />
</hierarchy>`

	nodes, err := ParseUIHierarchy(xmlDump)
	if err != nil {
		t.Fatalf("ParseUIHierarchy: %v", err)
	}
	if !IsANRDialogVisible(nodes) {
		t.Fatal("expected ANR dialog to be detected")
	}
}

func TestFindNodeRequireClickableAndOffscreenSkipped(t *testing.T) {
	xmlDump := `<hierarchy rotation="0">
  <node text="Camera ready; scan Desktop's QR code or paste a lingerx://pair link." package="dev.oldwinter.lingerx.mobile" class="android.view.View" clickable="false" enabled="true" bounds="[24,207][516,299]" />
  <node text="Pair Link" package="dev.oldwinter.lingerx.mobile" class="android.widget.Button" clickable="true" enabled="true" bounds="[0,0][0,0]" />
</hierarchy>`

	nodes, err := ParseUIHierarchy(xmlDump)
	if err != nil {
		t.Fatalf("ParseUIHierarchy: %v", err)
	}
	if _, ok := FindNode(nodes, NodeQuery{
		ExactTexts:       []string{"Pair Link"},
		PreferClickable:  true,
		RequireClickable: true,
		MaxBottomY:       950,
	}); ok {
		t.Fatal("expected offscreen [0,0][0,0] button and non-clickable banner to be skipped")
	}
}

func TestHasVisibleContentAndPackageHelpers(t *testing.T) {
	emptyAppTransitionXML := `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node text="" class="android.widget.FrameLayout" package="dev.oldwinter.lingerx.mobile" bounds="[0,128][360,720]">
    <node text="" class="android.view.View" package="dev.oldwinter.lingerx.mobile" bounds="[0,128][360,720]" />
  </node>
</hierarchy>`
	emptyNodes, err := ParseUIHierarchy(emptyAppTransitionXML)
	if err != nil {
		t.Fatalf("ParseUIHierarchy empty transition: %v", err)
	}
	if HasVisibleContent(emptyNodes) {
		t.Fatal("expected unnamed wrapper-only transition tree to have HasVisibleContent=false")
	}
	if !HasPackage(emptyNodes, PackageID) {
		t.Fatalf("expected HasPackage(%q)=true", PackageID)
	}
	if pkgs := VisiblePackages(emptyNodes, 5); len(pkgs) != 1 || pkgs[0] != PackageID {
		t.Fatalf("unexpected VisiblePackages: %v", pkgs)
	}

	homeLauncherXML := `<hierarchy rotation="0">
  <node text="" class="android.widget.FrameLayout" package="com.android.fakesystemapp" bounds="[0,0][360,720]" />
</hierarchy>`
	homeNodes, err := ParseUIHierarchy(homeLauncherXML)
	if err != nil {
		t.Fatalf("ParseUIHierarchy home launcher: %v", err)
	}
	if HasVisibleContent(homeNodes) {
		t.Fatal("expected empty home launcher tree to have HasVisibleContent=false")
	}
	if HasPackage(homeNodes, PackageID) {
		t.Fatalf("expected HasPackage(%q)=false on home launcher", PackageID)
	}
	if pkgs := VisiblePackages(homeNodes, 5); len(pkgs) != 1 || pkgs[0] != "com.android.fakesystemapp" {
		t.Fatalf("unexpected launcher packages: %v", pkgs)
	}

	offscreenOnlyXML := `<hierarchy rotation="0">
  <node text="Hidden" class="android.view.View" package="dev.oldwinter.lingerx.mobile" bounds="[0,0][0,0]" />
</hierarchy>`
	offscreenNodes, err := ParseUIHierarchy(offscreenOnlyXML)
	if err != nil {
		t.Fatalf("ParseUIHierarchy offscreen: %v", err)
	}
	if HasVisibleContent(offscreenNodes) {
		t.Fatal("expected zero-area offscreen nodes to have HasVisibleContent=false")
	}

	visibleXML := `<hierarchy rotation="0">
  <node text="Scan QR Code" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" bounds="[32,443][327,491]" />
</hierarchy>`
	visibleNodes, err := ParseUIHierarchy(visibleXML)
	if err != nil {
		t.Fatalf("ParseUIHierarchy visible: %v", err)
	}
	if !HasVisibleContent(visibleNodes) {
		t.Fatal("expected visible button node to have HasVisibleContent=true")
	}
}

func TestFindNodeClassesExcludesAndRequireEnabledForRoomChat(t *testing.T) {
	xmlDump := `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node text="" class="android.widget.FrameLayout" package="dev.oldwinter.lingerx.mobile" bounds="[0,128][360,720]">
    <node text="Room actions for Product Launch" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[302,584][346,628]" />
    <node text="Room Product Launch, 1 unread" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[14,561][302,652]" />
    <node text="android-e2e-ping-0001" class="android.widget.EditText" package="dev.oldwinter.lingerx.mobile" clickable="false" enabled="true" bounds="[26,568][334,602]" />
    <node text="Send" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="false" bounds="[270,610][340,654]" />
    <node text="Send" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[270,610][340,654]" />
  </node>
</hierarchy>`
	nodes, err := ParseUIHierarchy(xmlDump)
	if err != nil {
		t.Fatalf("ParseUIHierarchy: %v", err)
	}

	// Room row query must skip the overflow "Room actions for Product Launch" button.
	rowNode, ok := FindNode(nodes, roomRowNodeQuery(SeededRoomName))
	if !ok || rowNode.Text != "Room Product Launch, 1 unread" {
		t.Fatalf("expected room row node, got (%+v, %v)", rowNode, ok)
	}

	// Composer query matches EditText by class alone.
	compNode, ok := FindNode(nodes, NodeQuery{Classes: textFieldClasses, RequireEnabled: true, MinTopY: 360})
	if !ok || compNode.Class != "android.widget.EditText" {
		t.Fatalf("expected EditText composer node, got (%+v, %v)", compNode, ok)
	}

	// Message echo query MUST NOT false-positive on unsent text inside EditText.
	if _, ok := FindNode(nodes, NodeQuery{
		ContainsTexts:  []string{"android-e2e-ping-0001"},
		ExcludeClasses: textFieldClasses,
	}); ok {
		t.Fatal("expected EditText node to be excluded from message feed echo query")
	}

	// RequireEnabled must skip disabled Send button and pick the enabled one.
	sendNode, ok := FindNode(nodes, NodeQuery{
		ExactTexts:       LocalizedLabels("chat.send"),
		RequireClickable: true,
		RequireEnabled:   true,
	})
	if !ok || !sendNode.Enabled {
		t.Fatalf("expected enabled Send button, got (%+v, %v)", sendNode, ok)
	}

	// LocalizedFormattedLabels resolves nested sort mode labels in both EN and zh-Hans.
	orgQ := organizeButtonQuery()
	if len(orgQ.ExactTexts) < 6 {
		t.Fatalf("expected bilingual organize labels for all 3 sort modes, got %v", orgQ.ExactTexts)
	}
}
