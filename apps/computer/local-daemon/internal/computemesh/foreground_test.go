package computemesh

import (
	"context"
	"testing"
)

func TestParseLSAppInfoFront(t *testing.T) {
	t.Parallel()

	sample := `"Blender" ASN:0x0-0x123456: (in front) 
    bundleID="org.blenderfoundation.blender"
    bundle path=[ NULL ]
`
	name, bundleID := ParseLSAppInfoFront(sample)
	if name != "Blender" || bundleID != "org.blenderfoundation.blender" {
		t.Fatalf("ParseLSAppInfoFront = (%q, %q), want (Blender, org.blenderfoundation.blender)", name, bundleID)
	}
	if !IsHeavyGPUWorkloadApp(name, bundleID) {
		t.Fatalf("expected Blender to be classified as a heavy GPU workload")
	}

	officeSample := `"Notes" ASN:0x0-0x111111: (in front)
    bundleID="com.apple.Notes"
`
	officeName, officeBundle := ParseLSAppInfoFront(officeSample)
	if officeName != "Notes" || officeBundle != "com.apple.Notes" {
		t.Fatalf("ParseLSAppInfoFront = (%q, %q)", officeName, officeBundle)
	}
	if IsHeavyGPUWorkloadApp(officeName, officeBundle) {
		t.Fatalf("expected Notes not to be classified as a heavy GPU workload")
	}
}

func TestProbeForegroundContextRespectsCancelledContext(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	fg := ProbeForegroundContext(ctx)
	if fg.ProcessName != "" || fg.IsFullscreen {
		t.Fatalf("expected empty foreground context on cancelled ctx, got %+v", fg)
	}
}
