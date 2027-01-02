package sandbox

import "testing"

func TestIsEffectiveWindowsOwnerToken(t *testing.T) {
	const (
		userSID             = "S-1-5-21-3851356507-997882135-1567096220-500"
		builtinAdminsSID    = "S-1-5-32-544"
		builtinUsersSID     = "S-1-5-32-545"
		trustedInstallerSID = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"
		otherUserSID        = "S-1-5-21-3851356507-997882135-1567096220-1001"
	)

	uacFilteredAdminToken := windowsTokenOwnerIdentity{
		UserSID: userSID,
		Groups: []windowsTokenGroup{
			{SID: builtinAdminsSID, Attributes: winSEGroupUseForDenyOnly},
			{SID: builtinUsersSID, Attributes: winSEGroupEnabled},
		},
	}

	elevatedAdminToken := windowsTokenOwnerIdentity{
		UserSID: userSID,
		Groups: []windowsTokenGroup{
			{SID: builtinAdminsSID, Attributes: winSEGroupEnabled | winSEGroupOwner | 0x00000003},
			{SID: builtinUsersSID, Attributes: winSEGroupEnabled},
		},
	}

	standardUserToken := windowsTokenOwnerIdentity{
		UserSID: userSID,
		Groups: []windowsTokenGroup{
			{SID: builtinUsersSID, Attributes: winSEGroupEnabled},
		},
	}

	tests := []struct {
		name     string
		ownerSID string
		token    windowsTokenOwnerIdentity
		want     bool
	}{
		{
			name:     "current_user_owner_under_uac_filtered_token",
			ownerSID: userSID,
			token:    uacFilteredAdminToken,
			want:     true,
		},
		{
			name:     "current_user_owner_case_insensitive",
			ownerSID: "s-1-5-21-3851356507-997882135-1567096220-500",
			token:    standardUserToken,
			want:     true,
		},
		{
			name:     "current_user_marked_deny_only_is_not_effective_owner",
			ownerSID: userSID,
			token: windowsTokenOwnerIdentity{
				UserSID:        userSID,
				UserAttributes: winSEGroupUseForDenyOnly,
			},
			want: false,
		},
		{
			name:     "elevated_enabled_owner_group_administrators",
			ownerSID: builtinAdminsSID,
			token:    elevatedAdminToken,
			want:     true,
		},
		{
			name:     "uac_filtered_deny_only_administrators_is_not_effective_owner",
			ownerSID: builtinAdminsSID,
			token:    uacFilteredAdminToken,
			want:     false,
		},
		{
			name:     "deny_only_bit_overrides_enabled_and_owner_bits",
			ownerSID: builtinAdminsSID,
			token: windowsTokenOwnerIdentity{
				UserSID: userSID,
				Groups: []windowsTokenGroup{
					{SID: builtinAdminsSID, Attributes: winSEGroupEnabled | winSEGroupOwner | winSEGroupUseForDenyOnly},
				},
			},
			want: false,
		},
		{
			name:     "owner_group_disabled_is_not_effective_owner",
			ownerSID: builtinAdminsSID,
			token: windowsTokenOwnerIdentity{
				UserSID: userSID,
				Groups: []windowsTokenGroup{
					{SID: builtinAdminsSID, Attributes: winSEGroupOwner},
				},
			},
			want: false,
		},
		{
			name:     "enabled_group_without_se_group_owner_is_not_effective_owner",
			ownerSID: builtinUsersSID,
			token:    elevatedAdminToken,
			want:     false,
		},
		{
			name:     "standard_user_with_administrators_owner",
			ownerSID: builtinAdminsSID,
			token:    standardUserToken,
			want:     false,
		},
		{
			name:     "unrelated_trusted_installer_owner",
			ownerSID: trustedInstallerSID,
			token:    elevatedAdminToken,
			want:     false,
		},
		{
			name:     "unrelated_other_user_owner",
			ownerSID: otherUserSID,
			token:    elevatedAdminToken,
			want:     false,
		},
		{
			name:     "empty_owner_sid",
			ownerSID: "",
			token:    elevatedAdminToken,
			want:     false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := isEffectiveWindowsOwnerToken(tc.ownerSID, tc.token); got != tc.want {
				t.Fatalf("isEffectiveWindowsOwnerToken(%q, %+v) = %v, want %v", tc.ownerSID, tc.token, got, tc.want)
			}
		})
	}
}

func TestExtractWindowsSDDLDACLSection(t *testing.T) {
	tests := []struct {
		name string
		in   string
		want string
	}{
		{
			name: "dacl_only",
			in:   "D:P(A;;FA;;;SY)",
			want: "D:P(A;;FA;;;SY)",
		},
		{
			name: "owner_and_group_prefix",
			in:   "O:BAG:S-1-5-21-1-2-3-513D:P(A;;FA;;;SY)(A;;FA;;;LA)",
			want: "D:P(A;;FA;;;SY)(A;;FA;;;LA)",
		},
		{
			name: "owner_dacl_and_sacl",
			in:   "O:LAD:P(A;;FA;;;SY)S:(AU;SAFA;FA;;;WD)",
			want: "D:P(A;;FA;;;SY)",
		},
		{
			name: "ignores_markers_inside_ace_parens",
			in:   "O:LAD:P(XA;;FA;;;SY;(Exists WIN://S:D:TEST))S:(AU;SAFA;FA;;;WD)",
			want: "D:P(XA;;FA;;;SY;(Exists WIN://S:D:TEST))",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := extractWindowsSDDLDACLSection(tc.in); got != tc.want {
				t.Fatalf("extractWindowsSDDLDACLSection(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}
