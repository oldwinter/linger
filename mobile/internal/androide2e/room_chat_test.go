package androide2e

import (
	"fmt"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/i18n"
)

func TestFindChatComposerNodeSkipsUnclippedDiffEditTextBehindDock(t *testing.T) {
	// Mirrors the exact Run 47655146223 failure hierarchy on 360x720 where the
	// Permission decision card's editor.DiffView emits an unclipped EditText at
	// [34,704][326,720] behind the bottom navigation dock (Work tab at [149,662][211,709])
	// BEFORE the real message composer at [27,535][339,593].
	xmlDump := fmt.Sprintf(`<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node class="android.widget.FrameLayout" package="%s" bounds="[0,128][360,720]">
    <node text="Back" class="android.widget.Button" package="%s" clickable="true" enabled="true" bounds="[8,132][53,176]" />
    <node text="Product Launch" class="android.view.View" package="%s" bounds="[57,144][116,163]" />
    <node text="Ready to review the release checklist." class="android.view.View" package="%s" bounds="[50,423][336,445]" />
    <node text="Permission decision: Run go test in linger-mobile" class="android.view.View" package="%s" bounds="[16,453][344,720]" />
    <node text="package main&#10;// verified by agent&#10;func main() {}&#10;" class="android.widget.EditText" package="%s" clickable="false" enabled="true" bounds="[34,704][326,720]" />
    <node text="" class="android.widget.EditText" package="%s" clickable="false" enabled="true" bounds="[0,0][0,0]" />
    <node text="" class="android.widget.EditText" package="%s" clickable="false" enabled="true" bounds="[27,535][339,593]" />
    <node text="Photo" class="android.widget.Button" package="%s" clickable="true" enabled="true" bounds="[27,597][75,641]" />
    <node text="Send" class="android.widget.Button" package="%s" clickable="false" enabled="false" bounds="[269,597][339,641]" />
    <node text="Navigation" class="android.view.View" package="%s" bounds="[0,654][360,720]" />
    <node text="Rooms" class="android.widget.Button" package="%s" clickable="true" enabled="true" bounds="[21,662][83,709]" />
    <node text="Live" class="android.widget.Button" package="%s" clickable="true" enabled="true" bounds="[85,662][147,709]" />
    <node text="Work" class="android.widget.Button" package="%s" clickable="true" enabled="true" bounds="[149,662][211,709]" />
    <node text="Library" class="android.widget.Button" package="%s" clickable="true" enabled="true" bounds="[213,662][275,709]" />
    <node text="More" class="android.widget.Button" package="%s" clickable="true" enabled="true" bounds="[277,662][339,709]" />
  </node>
</hierarchy>`,
		PackageID, PackageID, PackageID, PackageID, PackageID, PackageID, PackageID, PackageID,
		PackageID, PackageID, PackageID, PackageID, PackageID, PackageID, PackageID, PackageID)

	nodes, err := ParseUIHierarchy(xmlDump)
	if err != nil {
		t.Fatalf("ParseUIHierarchy: %v", err)
	}

	got, ok := FindChatComposerNode(nodes, 720)
	if !ok {
		t.Fatal("expected FindChatComposerNode to locate the real message composer")
	}
	want := Bounds{Left: 27, Top: 535, Right: 339, Bottom: 593}
	if got.Bounds != want {
		t.Fatalf("FindChatComposerNode picked bounds %+v (text=%q), want composer %+v", got.Bounds, got.Text, want)
	}
}

func TestFindChatComposerNodePrefersComposerOverOverlappingInFeedEditTexts(t *testing.T) {
	// Even when an unclipped scrolled DiffView or Question custom-answer EditText
	// inside ui.Scroll falls into the exact same vertical band as the composer
	// (and an in-room search EditText is open near the top), the composer is the
	// last EditText preceding the Send button in tree order.
	xmlDump := fmt.Sprintf(`<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node class="android.widget.FrameLayout" package="%s" bounds="[0,0][390,844]">
    <node text="" class="android.widget.EditText" package="%s" clickable="false" enabled="true" bounds="[16,96][320,136]" />
    <node text="package main" class="android.widget.EditText" package="%s" clickable="false" enabled="true" bounds="[34,630][356,690]" />
    <node text="" class="android.widget.EditText" package="%s" clickable="false" enabled="true" bounds="[32,640][358,684]" />
    <node text="" class="android.widget.EditText" package="%s" clickable="false" enabled="true" bounds="[26,648][364,706]" />
    <node text="Send" class="android.widget.Button" package="%s" clickable="false" enabled="false" bounds="[290,710][364,754]" />
    <node text="Navigation" class="android.view.View" package="%s" bounds="[0,768][390,844]" />
  </node>
</hierarchy>`, PackageID, PackageID, PackageID, PackageID, PackageID, PackageID, PackageID)

	nodes, err := ParseUIHierarchy(xmlDump)
	if err != nil {
		t.Fatalf("ParseUIHierarchy: %v", err)
	}

	got, ok := FindChatComposerNode(nodes, 844)
	if !ok {
		t.Fatal("expected FindChatComposerNode to locate composer")
	}
	want := Bounds{Left: 26, Top: 648, Right: 364, Bottom: 706}
	if got.Bounds != want {
		t.Fatalf("FindChatComposerNode picked %+v, want composer %+v", got.Bounds, want)
	}
}

func TestFindChatComposerNodeWhenKeyboardRaisesComposerAboveMidpoint(t *testing.T) {
	// When the Android software keyboard is visible, viewBottomBar hides the
	// bottom dock and the composer island moves into the upper half of the screen.
	xmlDump := fmt.Sprintf(`<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node class="android.widget.FrameLayout" package="%s" bounds="[0,0][360,720]">
    <node text="package main" class="android.widget.EditText" package="%s" clickable="false" enabled="true" bounds="[34,540][326,620]" />
    <node text="" class="android.widget.EditText" package="%s" clickable="false" enabled="true" bounds="[27,250][339,308]" />
    <node text="Send" class="android.widget.Button" package="%s" clickable="false" enabled="false" bounds="[269,312][339,356]" />
  </node>
</hierarchy>`, PackageID, PackageID, PackageID, PackageID)

	nodes, err := ParseUIHierarchy(xmlDump)
	if err != nil {
		t.Fatalf("ParseUIHierarchy: %v", err)
	}

	got, ok := FindChatComposerNode(nodes, 720)
	if !ok {
		t.Fatal("expected FindChatComposerNode to locate keyboard-elevated composer")
	}
	want := Bounds{Left: 27, Top: 250, Right: 339, Bottom: 308}
	if got.Bounds != want {
		t.Fatalf("FindChatComposerNode picked %+v, want %+v", got.Bounds, want)
	}
}

func TestFindChatComposerNodeLocalizedChineseAndVerticalNavRail(t *testing.T) {
	zhSend := i18n.Tp("zh-Hans", "chat.send", nil)
	zhNav := i18n.Tp("zh-Hans", "nav.navigation", nil)
	zhRooms := i18n.Tp("zh-Hans", "tab.rooms", nil)
	zhMore := i18n.Tp("zh-Hans", "tab.more", nil)

	// Unfolded foldable / tablet layout: vertical left Navigation Rail must NOT
	// be treated as a horizontal bottom dock occluding the right detail pane's
	// composer.
	xmlDump := fmt.Sprintf(`<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node class="android.widget.FrameLayout" package="%s" bounds="[0,0][840,720]">
    <node text="%s" class="android.view.View" package="%s" bounds="[0,0][72,720]" />
    <node text="%s" class="android.widget.Button" package="%s" clickable="true" enabled="true" bounds="[6,80][66,132]" />
    <node text="%s" class="android.widget.Button" package="%s" clickable="true" enabled="true" bounds="[6,620][66,672]" />
    <node text="" class="android.widget.EditText" package="%s" clickable="false" enabled="true" bounds="[360,590][820,648]" />
    <node text="%s" class="android.widget.Button" package="%s" clickable="false" enabled="false" bounds="[740,652][820,696]" />
  </node>
</hierarchy>`, PackageID, zhNav, PackageID, zhRooms, PackageID, zhMore, PackageID, PackageID, zhSend, PackageID)

	nodes, err := ParseUIHierarchy(xmlDump)
	if err != nil {
		t.Fatalf("ParseUIHierarchy: %v", err)
	}

	got, ok := FindChatComposerNode(nodes, 720)
	if !ok {
		t.Fatal("expected FindChatComposerNode to locate composer beside vertical NavRail")
	}
	want := Bounds{Left: 360, Top: 590, Right: 820, Bottom: 648}
	if got.Bounds != want {
		t.Fatalf("FindChatComposerNode picked %+v, want %+v", got.Bounds, want)
	}
}

func TestFindChatComposerNodeRejectsNonChatAndDockOnlyEditTexts(t *testing.T) {
	// Rooms list has a top SearchField and bottom dock, but no chat composer.
	roomsXML := fmt.Sprintf(`<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node class="android.widget.FrameLayout" package="%s" bounds="[0,128][360,720]">
    <node text="" class="android.widget.EditText" package="%s" clickable="false" enabled="true" bounds="[44,200][235,217]" />
    <node text="Navigation" class="android.view.View" package="%s" bounds="[0,654][360,720]" />
    <node text="Rooms" class="android.widget.Button" package="%s" clickable="true" enabled="true" bounds="[21,662][83,709]" />
    <node text="Work" class="android.widget.Button" package="%s" clickable="true" enabled="true" bounds="[149,662][211,709]" />
  </node>
</hierarchy>`, PackageID, PackageID, PackageID, PackageID, PackageID)

	roomsNodes, err := ParseUIHierarchy(roomsXML)
	if err != nil {
		t.Fatalf("ParseUIHierarchy rooms: %v", err)
	}
	if got, ok := FindChatComposerNode(roomsNodes, 720); ok {
		t.Fatalf("expected no composer match on Rooms list search bar, got %+v", got)
	}

	// Only an occluded DiffView EditText exists behind the bottom dock (composer not mounted).
	occludedOnlyXML := fmt.Sprintf(`<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node class="android.widget.FrameLayout" package="%s" bounds="[0,128][360,720]">
    <node text="package main" class="android.widget.EditText" package="%s" clickable="false" enabled="true" bounds="[34,704][326,720]" />
    <node text="Send" class="android.widget.Button" package="%s" clickable="false" enabled="false" bounds="[269,597][339,641]" />
    <node text="Navigation" class="android.view.View" package="%s" bounds="[0,654][360,720]" />
  </node>
</hierarchy>`, PackageID, PackageID, PackageID, PackageID)

	occludedNodes, err := ParseUIHierarchy(occludedOnlyXML)
	if err != nil {
		t.Fatalf("ParseUIHierarchy occluded: %v", err)
	}
	if got, ok := FindChatComposerNode(occludedNodes, 720); ok {
		t.Fatalf("expected occluded DiffView EditText behind dock to be rejected, got %+v", got)
	}
}

func TestFindChatComposerAutomationNodePrefersExplicitComposerLabel(t *testing.T) {
	zhComposer := i18n.Tp("zh-Hans", "chat.composer_a11y", nil)
	autoNodes := []AutomationNode{
		{
			ID:    "diff_1",
			Role:  "textfield",
			Label: "Diff",
			Value: "package main",
			Bounds: struct {
				X float64 `json:"x"`
				Y float64 `json:"y"`
				W float64 `json:"width"`
				H float64 `json:"height"`
			}{X: 16, Y: 480, W: 320, H: 80},
		},
		{
			ID:    "composer_1",
			Role:  "textfield",
			Label: zhComposer,
			Value: "",
			Bounds: struct {
				X float64 `json:"x"`
				Y float64 `json:"y"`
				W float64 `json:"width"`
				H float64 `json:"height"`
			}{X: 24, Y: 530, W: 312, H: 58},
		},
	}

	got, ok := FindChatComposerAutomationNode(autoNodes, PackageID)
	if !ok {
		t.Fatal("expected FindChatComposerAutomationNode to find localized composer node")
	}
	if got.ID != "composer_1" {
		t.Fatalf("FindChatComposerAutomationNode picked %q, want composer_1", got.ID)
	}
}
