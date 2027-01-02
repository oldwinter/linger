//go:build windows

package sandbox

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"unsafe"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"golang.org/x/sys/windows"
)

func parseTestSDAndDACL(t *testing.T, sddl string) (*windows.SECURITY_DESCRIPTOR, *windows.ACL) {
	t.Helper()
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		t.Fatalf("SecurityDescriptorFromString(%q): %v", sddl, err)
	}
	dacl, _, err := sd.DACL()
	if err != nil || dacl == nil {
		t.Fatalf("sd.DACL(%q): dacl=%v err=%v", sddl, dacl, err)
	}
	return sd, dacl
}

func parseSDDLACEs(t *testing.T, sddl string) []testACEEntry {
	t.Helper()
	_, dacl := parseTestSDAndDACL(t, sddl)
	aces := make([]testACEEntry, 0, dacl.AceCount)
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			t.Fatalf("GetAce(%q, %d): %v", sddl, i, err)
		}
		aceSID := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		aces = append(aces, testACEEntry{
			AceType:  ace.Header.AceType,
			AceFlags: ace.Header.AceFlags,
			Mask:     uint32(ace.Mask),
			SID:      aceSID.String(),
		})
	}
	return aces
}

func TestCallerIsEffectiveWindowsOwnerTokenRules(t *testing.T) {
	const (
		syntheticUserSID    = "S-1-5-21-3851356507-997882135-1567096220-500"
		builtinAdminsSID    = "S-1-5-32-544"
		builtinUsersSID     = "S-1-5-32-545"
		trustedInstallerSID = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"
	)

	if _, err := callerIsEffectiveWindowsOwner(nil); !errors.Is(err, errNilWindowsSD) {
		t.Fatalf("callerIsEffectiveWindowsOwner(nil) = %v, want errNilWindowsSD", err)
	}

	// Missing Owner SID on descriptor returns false conservatively.
	noOwnerSD, err := windows.SecurityDescriptorFromString("D:P(A;;FA;;;SY)")
	if err != nil {
		t.Fatalf("SecurityDescriptorFromString(no owner): %v", err)
	}
	if ok, err := callerIsEffectiveWindowsOwner(noOwnerSD); err != nil || ok {
		t.Fatalf("callerIsEffectiveWindowsOwner(no owner) = (%v, %v), want (false, nil)", ok, err)
	}

	origTokenFn := currentWindowsTokenOwnerIdentityFn
	t.Cleanup(func() { currentWindowsTokenOwnerIdentityFn = origTokenFn })

	cases := []struct {
		name      string
		ownerSDDL string
		token     windowsTokenOwnerIdentity
		want      bool
	}{
		{
			name:      "current_user_owner",
			ownerSDDL: "O:" + syntheticUserSID + "D:P(A;;FA;;;SY)",
			token: windowsTokenOwnerIdentity{
				UserSID: syntheticUserSID,
				Groups: []windowsTokenGroup{
					{SID: builtinAdminsSID, Attributes: winSEGroupUseForDenyOnly},
				},
			},
			want: true,
		},
		{
			name:      "elevated_builtin_administrators_owner",
			ownerSDDL: "O:BAD:P(A;;FA;;;SY)",
			token: windowsTokenOwnerIdentity{
				UserSID: syntheticUserSID,
				Groups: []windowsTokenGroup{
					{SID: builtinAdminsSID, Attributes: winSEGroupEnabled | winSEGroupOwner},
				},
			},
			want: true,
		},
		{
			name:      "uac_filtered_deny_only_builtin_administrators_owner",
			ownerSDDL: "O:BAD:P(A;;FA;;;SY)",
			token: windowsTokenOwnerIdentity{
				UserSID: syntheticUserSID,
				Groups: []windowsTokenGroup{
					{SID: builtinAdminsSID, Attributes: winSEGroupUseForDenyOnly},
					{SID: builtinUsersSID, Attributes: winSEGroupEnabled},
				},
			},
			want: false,
		},
		{
			name:      "enabled_non_owner_group_builtin_users",
			ownerSDDL: "O:BUD:P(A;;FA;;;SY)",
			token: windowsTokenOwnerIdentity{
				UserSID: syntheticUserSID,
				Groups: []windowsTokenGroup{
					{SID: builtinUsersSID, Attributes: winSEGroupEnabled},
				},
			},
			want: false,
		},
		{
			name:      "unrelated_trusted_installer_owner",
			ownerSDDL: "O:" + trustedInstallerSID + "D:P(A;;FA;;;SY)",
			token: windowsTokenOwnerIdentity{
				UserSID: syntheticUserSID,
				Groups: []windowsTokenGroup{
					{SID: builtinAdminsSID, Attributes: winSEGroupEnabled | winSEGroupOwner},
				},
			},
			want: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			currentWindowsTokenOwnerIdentityFn = func() (windowsTokenOwnerIdentity, error) {
				return tc.token, nil
			}
			sd, err := windows.SecurityDescriptorFromString(tc.ownerSDDL)
			if err != nil {
				t.Fatalf("parse %q: %v", tc.ownerSDDL, err)
			}
			got, err := callerIsEffectiveWindowsOwner(sd)
			if err != nil {
				t.Fatalf("callerIsEffectiveWindowsOwner(%s): %v", tc.name, err)
			}
			if got != tc.want {
				t.Fatalf("callerIsEffectiveWindowsOwner(%s) = %v, want %v", tc.name, got, tc.want)
			}
		})
	}

	// Live process token verification (no mocks).
	currentWindowsTokenOwnerIdentityFn = origTokenFn
	liveToken, err := currentWindowsTokenOwnerIdentity()
	if err != nil {
		t.Fatalf("currentWindowsTokenOwnerIdentity: %v", err)
	}
	liveSID, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	liveUserSD, err := windows.SecurityDescriptorFromString("O:" + liveSID.String() + "D:P(A;;FA;;;SY)")
	if err != nil {
		t.Fatalf("parse live user SD: %v", err)
	}
	if ok, err := callerIsEffectiveWindowsOwner(liveUserSD); err != nil || !ok {
		t.Fatalf("live callerIsEffectiveWindowsOwner(currentUser) = (%v, %v), want (true, nil)", ok, err)
	}
	liveBASD, err := windows.SecurityDescriptorFromString("O:BAD:P(A;;FA;;;SY)")
	if err != nil {
		t.Fatalf("parse live BA SD: %v", err)
	}
	wantBAOwner := isEffectiveWindowsOwnerToken(builtinAdminsSID, liveToken)
	if ok, err := callerIsEffectiveWindowsOwner(liveBASD); err != nil || ok != wantBAOwner {
		t.Fatalf("live callerIsEffectiveWindowsOwner(BA) = (%v, %v), want (%v, nil)", ok, err, wantBAOwner)
	}
	tiSD, err := windows.SecurityDescriptorFromString("O:" + trustedInstallerSID + "D:P(A;;FA;;;SY)")
	if err != nil {
		t.Fatalf("parse TrustedInstaller SD: %v", err)
	}
	if ok, err := callerIsEffectiveWindowsOwner(tiSD); err != nil || ok {
		t.Fatalf("live callerIsEffectiveWindowsOwner(TrustedInstaller) = (%v, %v), want (false, nil)", ok, err)
	}
}

func TestShouldPreserveCallerWriteDACOwnerRightsOverride(t *testing.T) {
	liveSID, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	sidStr := liveSID.String()

	// Applicable OWNER RIGHTS (S-1-3-4 / OW) allow ACE overrides implicit owner
	// WRITE_DAC on Windows, so sealing must retain caller WRITE_DAC even when
	// the caller is the object's owner.
	owSD, owDACL := parseTestSDAndDACL(t, "O:"+sidStr+"D:P(A;;FRFX;;;OW)(A;;FA;;;"+sidStr+")(A;;FA;;;SY)")
	preserve, err := shouldPreserveCallerWriteDAC(owSD, owDACL)
	if err != nil || !preserve {
		t.Fatalf("shouldPreserveCallerWriteDAC(applicable OW) = (%v, %v), want (true, nil)", preserve, err)
	}

	// Inherit-only OWNER RIGHTS ACE does not apply to the directory itself.
	ioOWSD, ioOWDACL := parseTestSDAndDACL(t, "O:"+sidStr+"D:P(A;OICIIO;FRFX;;;OW)(A;OICI;FA;;;"+sidStr+")(A;OICI;FA;;;SY)")
	preserveIO, err := shouldPreserveCallerWriteDAC(ioOWSD, ioOWDACL)
	if err != nil || preserveIO {
		t.Fatalf("shouldPreserveCallerWriteDAC(inherit-only OW) = (%v, %v), want (false, nil)", preserveIO, err)
	}
}

func TestBuildReadOnlySealedSDDLForeignOwnerWriteDAC(t *testing.T) {
	userSID, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	sidStr := userSID.String()
	const (
		codexSandboxSID = "S-1-5-21-111111-222222-333333-1099"
		builtinAdmins   = "S-1-5-32-544"
		builtinUsers    = "S-1-5-32-545"
		systemSID       = "S-1-5-18"
	)

	const forbiddenReadOnlyWriteBits uint32 = windows.FILE_WRITE_DATA |
		windows.FILE_APPEND_DATA |
		windows.FILE_WRITE_EA |
		windows.FILE_WRITE_ATTRIBUTES |
		fileDeleteChild |
		windows.DELETE |
		windows.WRITE_OWNER |
		0x02000000 | // MAXIMUM_ALLOWED
		0x01000000 // ACCESS_SYSTEM_SECURITY

	t.Run("effective_owner_strips_writedac_preserving_existing_behavior", func(t *testing.T) {
		_, dacl := parseTestSDAndDACL(t,
			"D:(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;"+sidStr+")(A;ID;FA;;;"+codexSandboxSID+")",
		)
		sddl, err := buildReadOnlySealedSDDL(dacl, false, false)
		if err != nil {
			t.Fatalf("buildReadOnlySealedSDDL: %v", err)
		}
		if !strings.HasPrefix(sddl, "D:P(") {
			t.Fatalf("expected protected D:P(...) SDDL, got %s", sddl)
		}
		for _, ace := range parseSDDLACEs(t, sddl) {
			if ace.SID == systemSID {
				if ace.Mask != fileAllAccess {
					t.Fatalf("SYSTEM mask = 0x%08x, want 0x%08x", ace.Mask, fileAllAccess)
				}
				continue
			}
			if ace.Mask != windowsReadExecuteMask {
				t.Fatalf("effective-owner non-SYSTEM ACE %s mask = 0x%08x, want 0x%08x", ace.SID, ace.Mask, windowsReadExecuteMask)
			}
		}
	})

	t.Run("foreign_owner_retains_writedac_only_on_caller_ace_that_had_it", func(t *testing.T) {
		_, dacl := parseTestSDAndDACL(t,
			"D:(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;BU)(A;ID;FA;;;"+codexSandboxSID+")(A;ID;FA;;;"+sidStr+")",
		)
		sddl, err := buildReadOnlySealedSDDL(dacl, false, true)
		if err != nil {
			t.Fatalf("buildReadOnlySealedSDDL: %v", err)
		}
		if !strings.HasPrefix(sddl, "D:P(") {
			t.Fatalf("expected protected D:P(...) SDDL, got %s", sddl)
		}
		wantCallerMask := windowsReadExecuteMask | windows.WRITE_DAC
		sawCaller := false
		for _, ace := range parseSDDLACEs(t, sddl) {
			switch ace.SID {
			case systemSID:
				if ace.Mask != fileAllAccess {
					t.Fatalf("SYSTEM mask = 0x%08x, want 0x%08x", ace.Mask, fileAllAccess)
				}
			case sidStr:
				sawCaller = true
				if ace.Mask != wantCallerMask {
					t.Fatalf("caller ACE mask = 0x%08x, want 0x%08x", ace.Mask, wantCallerMask)
				}
				if ace.Mask&forbiddenReadOnlyWriteBits != 0 {
					t.Fatalf("caller ACE retained forbidden write/delete bits: 0x%08x", ace.Mask&forbiddenReadOnlyWriteBits)
				}
			case builtinAdmins, builtinUsers, codexSandboxSID:
				if ace.Mask != windowsReadExecuteMask {
					t.Fatalf("non-caller ACE %s mask = 0x%08x, want 0x%08x (must NOT retain WRITE_DAC)", ace.SID, ace.Mask, windowsReadExecuteMask)
				}
			default:
				t.Fatalf("unexpected ACE SID %s", ace.SID)
			}
		}
		if !sawCaller {
			t.Fatalf("expected caller ACE in %s", sddl)
		}
	})

	t.Run("foreign_owner_handles_generic_all_and_writedac_only_without_escalation", func(t *testing.T) {
		_, gaDACL := parseTestSDAndDACL(t, "D:(A;;GA;;;"+sidStr+")(A;;FA;;;SY)")
		gaSDDL, err := buildReadOnlySealedSDDL(gaDACL, false, true)
		if err != nil {
			t.Fatalf("buildReadOnlySealedSDDL(GA): %v", err)
		}
		if !strings.Contains(gaSDDL, "(A;;0x"+formatHexMask(windowsReadExecuteMask|windows.WRITE_DAC)+";;;"+sidStr+")") {
			t.Fatalf("GA caller ACE did not retain WRITE_DAC: %s", gaSDDL)
		}

		// WRITE_DAC-only ACE retains WRITE_DAC without synthesizing FR or FX.
		_, wdacDACL := parseTestSDAndDACL(t, "D:(A;;0x00040000;;;"+sidStr+")(A;;FA;;;SY)")
		wdacSDDL, err := buildReadOnlySealedSDDL(wdacDACL, false, true)
		if err != nil {
			t.Fatalf("buildReadOnlySealedSDDL(WDAC-only): %v", err)
		}
		if !strings.Contains(wdacSDDL, "(A;;0x00040000;;;"+sidStr+")") {
			t.Fatalf("WDAC-only caller ACE = %s, want exact 0x00040000", wdacSDDL)
		}
	})

	t.Run("foreign_owner_strictly_monotonic_when_caller_lacked_writedac", func(t *testing.T) {
		for _, tc := range []struct {
			name     string
			inMask   string
			wantMask uint32
		}{
			{"rx_only", "FRFX", windowsReadExecuteMask},
			{"fr_only", "FR", windows.FILE_GENERIC_READ},
			// Modify (0x001301bf) has write+delete but NOT WRITE_DAC (0x00040000).
			{"modify_without_writedac", "0x001301bf", windowsReadExecuteMask},
		} {
			t.Run(tc.name, func(t *testing.T) {
				_, dacl := parseTestSDAndDACL(t, "D:(A;;"+tc.inMask+";;;"+sidStr+")(A;;FA;;;SY)")
				sddl, err := buildReadOnlySealedSDDL(dacl, false, true)
				if err != nil {
					t.Fatalf("buildReadOnlySealedSDDL(%s): %v", tc.name, err)
				}
				for _, ace := range parseSDDLACEs(t, sddl) {
					if ace.SID != sidStr {
						continue
					}
					if ace.Mask != tc.wantMask {
						t.Fatalf("%s caller mask = 0x%08x, want 0x%08x (must not add WRITE_DAC)", tc.name, ace.Mask, tc.wantMask)
					}
					if ace.Mask&windows.WRITE_DAC != 0 {
						t.Fatalf("%s escalated caller with WRITE_DAC: 0x%08x", tc.name, ace.Mask)
					}
				}
			})
		}
	})

	t.Run("foreign_owner_directory_does_not_retain_writedac_on_inherit_only_ace", func(t *testing.T) {
		_, dacl := parseTestSDAndDACL(t,
			"D:(A;OICI;FA;;;"+sidStr+")(A;OICIIO;FA;;;"+sidStr+")(A;OICI;FA;;;SY)",
		)
		sddl, err := buildReadOnlySealedSDDL(dacl, true, true)
		if err != nil {
			t.Fatalf("buildReadOnlySealedSDDL(dir IO): %v", err)
		}
		for _, ace := range parseSDDLACEs(t, sddl) {
			if ace.SID != sidStr {
				continue
			}
			if ace.AceFlags&windows.INHERIT_ONLY_ACE != 0 {
				if ace.Mask&windows.WRITE_DAC != 0 {
					t.Fatalf("inherit-only ACE must not retain WRITE_DAC: flags=0x%x mask=0x%08x", ace.AceFlags, ace.Mask)
				}
			} else if ace.Mask != windowsReadExecuteMask|windows.WRITE_DAC {
				t.Fatalf("applicable dir caller ACE mask = 0x%08x, want 0x%08x", ace.Mask, windowsReadExecuteMask|windows.WRITE_DAC)
			}
		}
	})
}

func TestBuildParentPinSealedSDDLForeignOwnerWriteDAC(t *testing.T) {
	userSID, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	sidStr := userSID.String()
	const (
		codexSandboxSID = "S-1-5-21-111111-222222-333333-1099"
		builtinAdmins   = "S-1-5-32-544"
		systemSID       = "S-1-5-18"
	)

	const forbiddenParentPinBits uint32 = fileDeleteChild |
		windows.DELETE |
		windows.WRITE_OWNER |
		0x02000000 | // MAXIMUM_ALLOWED
		0x01000000 // ACCESS_SYSTEM_SECURITY

	t.Run("effective_owner_strips_writedac_preserving_existing_behavior", func(t *testing.T) {
		_, dacl := parseTestSDAndDACL(t,
			"D:(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;"+sidStr+")",
		)
		sddl, err := buildParentPinSealedSDDL(dacl, false)
		if err != nil {
			t.Fatalf("buildParentPinSealedSDDL: %v", err)
		}
		if !strings.Contains(sddl, "(A;;0x001201bf;;;"+sidStr+")") {
			t.Fatalf("expected 0x001201bf caller this-folder ACE, got %s", sddl)
		}
		if strings.Contains(sddl, "(A;;0x001601bf;;;") {
			t.Fatalf("effective owner must not retain WRITE_DAC in %s", sddl)
		}
	})

	t.Run("foreign_owner_retains_writedac_only_on_caller_this_folder_ace", func(t *testing.T) {
		_, dacl := parseTestSDAndDACL(t,
			"D:(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;"+codexSandboxSID+")(A;OICIID;FA;;;"+sidStr+")",
		)
		sddl, err := buildParentPinSealedSDDL(dacl, true)
		if err != nil {
			t.Fatalf("buildParentPinSealedSDDL: %v", err)
		}
		if !strings.HasPrefix(sddl, "D:P(") {
			t.Fatalf("expected protected D:P(...) SDDL, got %s", sddl)
		}
		wantCallerThisMask := windowsParentPinDirMask | windows.WRITE_DAC
		sawCallerThis := false
		for _, ace := range parseSDDLACEs(t, sddl) {
			if ace.AceFlags&windows.INHERIT_ONLY_ACE != 0 || ace.SID == systemSID {
				continue
			}
			switch ace.SID {
			case sidStr:
				sawCallerThis = true
				if ace.Mask != wantCallerThisMask {
					t.Fatalf("caller this-folder mask = 0x%08x, want 0x%08x", ace.Mask, wantCallerThisMask)
				}
				if ace.Mask&forbiddenParentPinBits != 0 {
					t.Fatalf("caller this-folder ACE retained forbidden bits: 0x%08x", ace.Mask&forbiddenParentPinBits)
				}
			case builtinAdmins, codexSandboxSID:
				if ace.Mask != windowsParentPinDirMask {
					t.Fatalf("non-caller this-folder ACE %s mask = 0x%08x, want 0x%08x (no WRITE_DAC)", ace.SID, ace.Mask, windowsParentPinDirMask)
				}
			default:
				t.Fatalf("unexpected this-folder ACE SID %s", ace.SID)
			}
		}
		if !sawCallerThis {
			t.Fatalf("missing caller this-folder ACE in %s", sddl)
		}
	})

	t.Run("foreign_owner_strictly_monotonic_when_preseal_ace_lacked_writedac", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			sddl string
		}{
			{
				name: "explicit_rx_only",
				sddl: "D:(A;OICI;FRFX;;;" + sidStr + ")(A;OICI;FA;;;SY)",
			},
			{
				name: "inherited_rx_without_writedac",
				sddl: "D:AI(A;OICIID;0x001200a9;;;" + sidStr + ")(A;OICIID;FA;;;SY)",
			},
			{
				name: "no_caller_ace_at_all",
				sddl: "D:AI(A;OICIID;FA;;;BA)(A;OICIID;FA;;;SY)",
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				_, dacl := parseTestSDAndDACL(t, tc.sddl)
				sddl, err := buildParentPinSealedSDDL(dacl, true)
				if err != nil {
					t.Fatalf("buildParentPinSealedSDDL(%s): %v", tc.name, err)
				}
				for _, ace := range parseSDDLACEs(t, sddl) {
					if ace.AceFlags&windows.INHERIT_ONLY_ACE != 0 || ace.SID == systemSID {
						continue
					}
					if ace.Mask&windows.WRITE_DAC != 0 {
						t.Fatalf("%s must not add WRITE_DAC on this-folder ACE %s: 0x%08x", tc.name, ace.SID, ace.Mask)
					}
				}
			})
		}
	})

	t.Run("foreign_owner_overlapping_readonly_sweep_inherited_writedac_preserved", func(t *testing.T) {
		// Overlapping ReadOnlySweep on a foreign-owned ancestor propagates
		// 0x001600a9 (RX | WRITE_DAC) to children; ParentPin upgrade must
		// retain WRITE_DAC on this-folder (0x001601bf).
		_, dacl := parseTestSDAndDACL(t,
			"D:AI(A;OICIID;0x001200a9;;;BA)(A;OICIID;0x001600a9;;;"+sidStr+")(A;OICIID;FA;;;SY)",
		)
		sddl, err := buildParentPinSealedSDDL(dacl, true)
		if err != nil {
			t.Fatalf("buildParentPinSealedSDDL: %v", err)
		}
		if !strings.Contains(sddl, "(A;;0x001601bf;;;"+sidStr+")") {
			t.Fatalf("expected upgraded caller this-folder ACE 0x001601bf, got %s", sddl)
		}
		if !strings.Contains(sddl, "(A;OICIIO;0x001f01ff;;;"+sidStr+")") {
			t.Fatalf("expected caller OICIIO FA ACE, got %s", sddl)
		}
	})

	t.Run("foreign_owner_preserves_deny_writedac_order", func(t *testing.T) {
		_, dacl := parseTestSDAndDACL(t,
			"D:AI(A;OICIID;0x001200a9;;;"+sidStr+")(D;OICIID;0x00040000;;;"+sidStr+")(A;OICIID;0x001600a9;;;"+sidStr+")(A;OICIID;FA;;;SY)",
		)
		sddl, err := buildParentPinSealedSDDL(dacl, true)
		if err != nil {
			t.Fatalf("buildParentPinSealedSDDL: %v", err)
		}
		denyIdx := strings.Index(sddl, "(D;OICI;0x00040000;;;"+sidStr+")")
		wdacIdx := strings.Index(sddl, "(A;;0x00040000;;;"+sidStr+")")
		if denyIdx < 0 || wdacIdx < 0 || wdacIdx < denyIdx {
			t.Fatalf("WRITE_DAC allow ACE moved ahead of DENY ACE in %s", sddl)
		}
	})
}

func TestWindowsSandboxForeignOwnerSealUnlockAndParentPinLiveNTFS(t *testing.T) {
	liveSID, err := privatefs.CurrentSID()
	if err != nil {
		t.Fatalf("CurrentSID: %v", err)
	}
	sidStr := liveSID.String()
	const (
		codexSandboxSID = "S-1-5-21-111111-222222-333333-1099"
		builtinAdmins   = "S-1-5-32-544"
	)

	t.Run("owner_rights_suppresses_implicit_writedac_real_ntfs", func(t *testing.T) {
		useIsolatedWindowsJournalDir(t)
		root := t.TempDir()
		agyExe := filepath.Join(root, "bin", "agy.exe")
		copyCurrentBinary(t, agyExe)

		// Apply an OWNER RIGHTS (S-1-3-4 / OW) ACE granting only FRFX so NTFS
		// itself revokes implicit Owner WRITE_DAC even on a non-elevated host.
		// The only source of WRITE_DAC before sealing is the caller's FA ACE,
		// reproducing the exact NTFS self-lockout mechanics of foreign-owned agy.exe.
		seedSDDL := "O:" + sidStr + "D:P(A;;FRFX;;;OW)(A;;FA;;;" + sidStr + ")(A;;FA;;;BA)(A;;FA;;;SY)"
		if err := applyWindowsSDDL(win32SealPath(agyExe), seedSDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
			t.Fatalf("seed OWNER RIGHTS DACL: %v", err)
		}
		t.Cleanup(func() { _ = restoreTestFullControl(agyExe, sidStr, false) })
		origDACL := captureExactDACL(t, agyExe)

		cmd := exec.Command(agyExe, "-test.run=^$")
		applied, err := Apply(cmd, Policy{
			ReadOnlyPaths: []string{agyExe},
		}, ApplyOptions{RequireEnforcement: true})
		if err != nil {
			t.Fatalf("Apply(OW agy.exe): %v", err)
		}

		sealed := captureExactDACL(t, agyExe)
		if !sealed.Protected {
			applied.Cleanup()
			t.Fatalf("expected protected DACL while sealed, got %s", sealed.SDDL)
		}
		for _, ace := range sealed.ACEs {
			if ace.SID == sidStr && ace.Mask != windowsReadExecuteMask|windows.WRITE_DAC {
				applied.Cleanup()
				t.Fatalf("caller ACE mask = 0x%08x, want 0x%08x", ace.Mask, windowsReadExecuteMask|windows.WRITE_DAC)
			}
			if ace.SID == builtinAdmins && ace.Mask != windowsReadExecuteMask {
				applied.Cleanup()
				t.Fatalf("BA ACE mask = 0x%08x, want 0x%08x", ace.Mask, windowsReadExecuteMask)
			}
		}

		if writeErr := os.WriteFile(agyExe, []byte("tampered"), 0o600); writeErr == nil {
			applied.Cleanup()
			t.Fatal("sealed agy.exe accepted writes")
		}
		if out, runErr := cmd.CombinedOutput(); runErr != nil {
			applied.Cleanup()
			t.Fatalf("sealed agy.exe failed to execute: %v (output=%q)", runErr, out)
		}

		// Cleanup must open agy.exe with WRITE_DAC on real NTFS without Access Denied.
		applied.Cleanup()
		assertExactDACLEqual(t, "agy.exe after OW cleanup", origDACL, captureExactDACL(t, agyExe))
		if err := os.WriteFile(agyExe, []byte("restored"), 0o600); err != nil {
			t.Fatalf("expected agy.exe writable after cleanup: %v", err)
		}

		// Simulate post-crash stale journal recovery on the same OW-restricted file:
		// RecoverStaleWindowsACLLeases must also reopen with WRITE_DAC and restore cleanly.
		journalDir := useIsolatedWindowsJournalDir(t)
		appliedCrash, err := Apply(exec.Command(agyExe, "-test.run=^$"), Policy{
			ReadOnlyPaths: []string{agyExe},
		}, ApplyOptions{RequireEnforcement: true})
		if err != nil {
			t.Fatalf("Apply(OW crash setup): %v", err)
		}
		store := openWindowsACLJournalStore(journalDir)
		recs, listErrs := store.listEntries()
		if len(listErrs) != 0 || len(recs) != 1 {
			appliedCrash.Cleanup()
			t.Fatalf("expected 1 OW journal entry, got %d (errs=%v)", len(recs), listErrs)
		}
		// Drop in-memory state and rewrite journal owner to a dead PID.
		windowsSealMu.Lock()
		for _, rec := range recs {
			k := makeWindowsSealKey(rec.entry.CanonicalPath, windowsFileIdentity{
				volumeSerial:  rec.entry.VolumeSerialNumber,
				fileIndexHigh: rec.entry.FileIndexHigh,
				fileIndexLow:  rec.entry.FileIndexLow,
			}, true)
			if st, ok := windowsSealState[k]; ok {
				st.closePinHandle()
				deleteWindowsSealEntryLocked(k, st)
			}
		}
		windowsSealMu.Unlock()
		_ = os.Remove(store.entryPath(recs[0].filename))
		if _, err := store.registerOwner(recs[0].entry, windowsACLLeaseJournalOwner{
			PID:          999996,
			CreationTime: 1,
			InstanceID:   "dead-ow-daemon",
			Mode:         windowsSealModeReadOnly.String(),
		}, nil); err != nil {
			t.Fatalf("reseed dead OW journal: %v", err)
		}
		if err := RecoverStaleWindowsACLLeases(); err != nil {
			t.Fatalf("RecoverStaleWindowsACLLeases(OW): %v", err)
		}
		assertExactDACLEqual(t, "agy.exe after OW crash recovery", origDACL, captureExactDACL(t, agyExe))
	})

	t.Run("uac_filtered_foreign_owner_read_only_parent_pin_and_journal_recovery_live_ntfs", func(t *testing.T) {
		journalDir := useIsolatedWindowsJournalDir(t)
		origTokenFn := currentWindowsTokenOwnerIdentityFn
		currentWindowsTokenOwnerIdentityFn = func() (windowsTokenOwnerIdentity, error) {
			// Simulate a UAC filtered token that is NOT the effective owner of
			// the temp files while keeping liveSID as the caller ACE SID.
			return windowsTokenOwnerIdentity{
				UserSID:        sidStr,
				UserAttributes: winSEGroupUseForDenyOnly,
				Groups: []windowsTokenGroup{
					{SID: builtinAdmins, Attributes: winSEGroupUseForDenyOnly},
				},
			}, nil
		}
		t.Cleanup(func() { currentWindowsTokenOwnerIdentityFn = origTokenFn })

		root := t.TempDir()
		runtimeHome := filepath.Join(root, "runtime-home")
		claudeDir := filepath.Join(runtimeHome, ".claude")
		binDir := filepath.Join(root, "agy", "bin")
		if err := os.MkdirAll(claudeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		agyExe := filepath.Join(binDir, "agy.exe")
		copyCurrentBinary(t, agyExe)
		settings := filepath.Join(claudeDir, "settings.json")
		if err := os.WriteFile(settings, []byte(`{"managed":true}`), 0o600); err != nil {
			t.Fatal(err)
		}

		// Seed realistic inherited/explicit DACLs including BA and CodexSandboxUsers.
		dirSeed := "D:(A;OICI;FA;;;" + sidStr + ")(A;OICI;FA;;;BA)(A;OICI;FA;;;" + codexSandboxSID + ")(A;OICI;FA;;;SY)"
		fileSeed := "D:(A;;FA;;;" + sidStr + ")(A;;FA;;;BA)(A;;FA;;;" + codexSandboxSID + ")(A;;FA;;;SY)"
		for _, d := range []string{runtimeHome, claudeDir} {
			if err := applyWindowsSDDL(win32SealPath(d), dirSeed, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
				t.Fatalf("seed dir %s: %v", d, err)
			}
			t.Cleanup(func() { _ = restoreTestFullControl(d, sidStr, true) })
		}
		for _, f := range []string{agyExe, settings} {
			if err := applyWindowsSDDL(win32SealPath(f), fileSeed, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
				t.Fatalf("seed file %s: %v", f, err)
			}
			t.Cleanup(func() { _ = restoreTestFullControl(f, sidStr, false) })
		}

		origHome := captureExactDACL(t, runtimeHome)
		origClaude := captureExactDACL(t, claudeDir)
		origSettings := captureExactDACL(t, settings)
		origAgy := captureExactDACL(t, agyExe)

		cmd := exec.Command(agyExe, "-test.run=^$")
		applied, err := Apply(cmd, Policy{
			WritablePaths: []string{runtimeHome},
			ReadOnlyPaths: []string{agyExe, settings},
		}, ApplyOptions{RequireEnforcement: true})
		if err != nil {
			t.Fatalf("Apply(foreign owner): %v", err)
		}

		// Verify read-only targets retain WRITE_DAC on caller only, never BA/CodexSandboxUsers.
		for _, f := range []string{agyExe, settings} {
			snap := captureExactDACL(t, f)
			if !snap.Protected {
				applied.Cleanup()
				t.Fatalf("%s not protected while sealed", f)
			}
			for _, ace := range snap.ACEs {
				switch ace.SID {
				case sidStr:
					if ace.Mask != windowsReadExecuteMask|windows.WRITE_DAC {
						applied.Cleanup()
						t.Fatalf("%s caller mask = 0x%08x, want 0x%08x", f, ace.Mask, windowsReadExecuteMask|windows.WRITE_DAC)
					}
				case builtinAdmins, codexSandboxSID:
					if ace.Mask != windowsReadExecuteMask {
						applied.Cleanup()
						t.Fatalf("%s non-caller %s mask = 0x%08x, want 0x%08x", f, ace.SID, ace.Mask, windowsReadExecuteMask)
					}
				}
			}
		}

		// Verify parent-pinned directories retain WRITE_DAC on caller this-folder ACE only.
		for _, d := range []string{runtimeHome, claudeDir} {
			snap := captureExactDACL(t, d)
			if !snap.Protected {
				applied.Cleanup()
				t.Fatalf("%s not protected while parent-pinned", d)
			}
			for _, ace := range snap.ACEs {
				if ace.AceFlags&windows.INHERIT_ONLY_ACE != 0 {
					continue
				}
				switch ace.SID {
				case sidStr:
					if ace.Mask != windowsParentPinDirMask|windows.WRITE_DAC {
						applied.Cleanup()
						t.Fatalf("%s caller this-folder mask = 0x%08x, want 0x%08x", d, ace.Mask, windowsParentPinDirMask|windows.WRITE_DAC)
					}
				case builtinAdmins, codexSandboxSID:
					if ace.Mask != windowsParentPinDirMask {
						applied.Cleanup()
						t.Fatalf("%s non-caller %s this-folder mask = 0x%08x, want 0x%08x", d, ace.SID, ace.Mask, windowsParentPinDirMask)
					}
				}
			}
		}

		// Verify deriveWindowsSealedSDDLsFromHandle (second-process journal join path)
		// also preserves caller WRITE_DAC for both ReadOnly and ParentPin.
		tgt, openErr := openPinnedWindowsTarget(claudeDir, windowsSealModifyAccess)
		if openErr != nil {
			applied.Cleanup()
			t.Fatalf("openPinnedWindowsTarget(claudeDir): %v", openErr)
		}
		roDerived, pinDerived, drvErr := deriveWindowsSealedSDDLsFromHandle(tgt.handle, true)
		tgt.Close()
		if drvErr != nil {
			applied.Cleanup()
			t.Fatalf("deriveWindowsSealedSDDLsFromHandle: %v", drvErr)
		}
		if !strings.Contains(roDerived, "(A;;0x001600a9;;;"+sidStr+")") {
			applied.Cleanup()
			t.Fatalf("derived read-only SDDL lost caller WRITE_DAC: %s", roDerived)
		}
		if !strings.Contains(pinDerived, "(A;;0x001601bf;;;"+sidStr+")") {
			applied.Cleanup()
			t.Fatalf("derived parent-pin SDDL lost caller WRITE_DAC: %s", pinDerived)
		}

		// Verify enforcement: sealed writes, unlinks, and renames are blocked;
		// sibling writes and binary execution continue working.
		if writeErr := os.WriteFile(agyExe, []byte("tampered"), 0o600); writeErr == nil {
			applied.Cleanup()
			t.Fatal("sealed agy.exe accepted writes")
		}
		if writeErr := os.WriteFile(settings, []byte(`{"pwn":true}`), 0o600); writeErr == nil {
			applied.Cleanup()
			t.Fatal("sealed settings.json accepted writes")
		}
		assertRestrictedChildBlockedDeleteAndRename(t, settings)
		sibling := filepath.Join(claudeDir, "history.jsonl")
		if err := os.WriteFile(sibling, []byte("{}\n"), 0o600); err != nil {
			applied.Cleanup()
			t.Fatalf("sibling write inside pinned parent failed: %v", err)
		}
		if out, runErr := cmd.CombinedOutput(); runErr != nil {
			applied.Cleanup()
			t.Fatalf("sealed agy.exe execution failed: %v (output=%q)", runErr, out)
		}

		// Verify clean unlock restores exact pre-seal DACLs (and journal is empty).
		applied.Cleanup()
		assertExactDACLEqual(t, "runtimeHome restored", origHome, captureExactDACL(t, runtimeHome))
		assertExactDACLEqual(t, "claudeDir restored", origClaude, captureExactDACL(t, claudeDir))
		assertExactDACLEqual(t, "settings restored", origSettings, captureExactDACL(t, settings))
		assertExactDACLEqual(t, "agy.exe restored", origAgy, captureExactDACL(t, agyExe))
		if rem, listErrs := openWindowsACLJournalStore(journalDir).listEntries(); len(listErrs) != 0 || len(rem) != 0 {
			t.Fatalf("expected 0 remaining journal entries, got %d (errs=%v)", len(rem), listErrs)
		}

		// Verify baseline verification matches protected origSDDL even though
		// snapshotWindowsDACLFromHandle queried OWNER_SECURITY_INFORMATION|DACL_SECURITY_INFORMATION.
		verifyTarget, err := openPinnedWindowsTarget(agyExe, windowsSealModifyAccess)
		if err != nil {
			t.Fatalf("openPinnedWindowsTarget(verify): %v", err)
		}
		snap, snapErr := snapshotWindowsDACLFromHandle(verifyTarget.handle, false)
		if snapErr != nil {
			verifyTarget.Close()
			t.Fatalf("snapshotWindowsDACLFromHandle: %v", snapErr)
		}
		if verifyErr := verifyHandleMatchesBaseline(verifyTarget.handle, false, snap.origSDDL, snap.wasProtected); verifyErr != nil {
			verifyTarget.Close()
			t.Fatalf("verifyHandleMatchesBaseline failed after OWNER|DACL snapshot: %v (origSDDL=%s)", verifyErr, snap.origSDDL)
		}
		verifyTarget.Close()
	})

	t.Run("real_builtin_administrators_owner_when_elevated", func(t *testing.T) {
		useIsolatedWindowsJournalDir(t)
		root := t.TempDir()
		agyExe := filepath.Join(root, "agy.exe")
		copyCurrentBinary(t, agyExe)

		baSID, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
		if err != nil {
			t.Fatalf("CreateWellKnownSid(BA): %v", err)
		}
		if err := windows.SetNamedSecurityInfo(
			win32SealPath(agyExe),
			windows.SE_FILE_OBJECT,
			windows.OWNER_SECURITY_INFORMATION,
			baSID,
			nil,
			nil,
			nil,
		); err != nil {
			t.Skipf("skipping real O:BA owner subtest on non-elevated token: %v", err)
		}
		// Seed explicit caller + BA + SY ACEs deterministically regardless of runner TEMP inheritance.
		seedBASDDL := "D:P(A;;FA;;;" + sidStr + ")(A;;FA;;;BA)(A;;FA;;;SY)"
		if err := applyWindowsSDDL(win32SealPath(agyExe), seedBASDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
			t.Fatalf("seed real O:BA DACL: %v", err)
		}
		t.Cleanup(func() { _ = restoreTestFullControl(agyExe, sidStr, false) })

		origTokenFn := currentWindowsTokenOwnerIdentityFn
		currentWindowsTokenOwnerIdentityFn = func() (windowsTokenOwnerIdentity, error) {
			return windowsTokenOwnerIdentity{
				UserSID: sidStr,
				Groups: []windowsTokenGroup{
					{SID: builtinAdmins, Attributes: winSEGroupUseForDenyOnly},
				},
			}, nil
		}
		t.Cleanup(func() { currentWindowsTokenOwnerIdentityFn = origTokenFn })

		origDACL := captureExactDACL(t, agyExe)
		applied, err := Apply(exec.Command(agyExe, "-test.run=^$"), Policy{
			ReadOnlyPaths: []string{agyExe},
		}, ApplyOptions{RequireEnforcement: true})
		if err != nil {
			t.Fatalf("Apply(real O:BA agy.exe): %v", err)
		}

		sealed := captureExactDACL(t, agyExe)
		sawCallerWriteDAC := false
		for _, ace := range sealed.ACEs {
			if ace.SID == sidStr && ace.Mask == windowsReadExecuteMask|windows.WRITE_DAC {
				sawCallerWriteDAC = true
			}
			if ace.SID == builtinAdmins && ace.Mask&windows.WRITE_DAC != 0 {
				applied.Cleanup()
				t.Fatalf("BA ACE retained WRITE_DAC: 0x%08x", ace.Mask)
			}
		}
		if !sawCallerWriteDAC {
			applied.Cleanup()
			t.Fatalf("expected caller ACE to retain WRITE_DAC on real O:BA file, got %+v", sealed.ACEs)
		}

		applied.Cleanup()
		assertExactDACLEqual(t, "real O:BA agy.exe restored", origDACL, captureExactDACL(t, agyExe))
	})
}
