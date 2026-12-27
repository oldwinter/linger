package uiruntime

import "testing"

func TestTakeoverPaymentCardBounds(t *testing.T) {
	t.Parallel()

	detected := TakeoverPrivacyDecision{Sensitive: true, Reason: "payment_card_detected"}
	for _, tc := range []struct {
		name string
		text string
		want TakeoverPrivacyDecision
	}{
		{name: "ordinary text", text: "Inventory summary"},
		{name: "below minimum", text: "000000000018"},
		{name: "minimum", text: "0000000000018", want: detected},
		{name: "maximum with separators", text: "0000-0000 0000-0000 018", want: detected},
		{name: "above maximum", text: "00000000000000000018"},
		{name: "invalid checksum", text: "0000-0000 0000-0000 019"},
		{name: "later match", text: "0000000000019 and 0000000000018", want: detected},
		{
			name: "ninth match after eight luhn-invalid numbers (P2-2)",
			text: "0000000000019 0000000000029 0000000000039 0000000000049 " +
				"0000000000059 0000000000069 0000000000079 0000000000089 " +
				"4532-0151-1283-0366",
			want: detected,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := EvaluateTakeoverTextPrivacy(tc.text); got != tc.want {
				t.Fatalf("privacy decision = %+v, want %+v", got, tc.want)
			}
		})
	}
}

func TestHumanTakeoverPrivacy_P1_3_VaultAppsPasswordTitlesPrivateSuffixAndLabels(t *testing.T) {
	t.Parallel()

	sensitiveCases := []struct {
		name string
		snap TakeoverBoundarySnapshot
	}{
		{
			name: "chrome_1password_title",
			snap: TakeoverBoundarySnapshot{
				AppBundleID: "com.google.chrome",
				AppName:     "Google Chrome",
				WindowTitle: "1Password - Sign in",
			},
		},
		{
			name: "strongbox_vault_app",
			snap: TakeoverBoundarySnapshot{
				AppBundleID: "com.strongboxsafe.Strongbox",
				AppName:     "Strongbox",
				WindowTitle: "Main Vault",
			},
		},
		{
			name: "enter_your_password_title",
			snap: TakeoverBoundarySnapshot{
				AppBundleID: "com.google.chrome",
				AppName:     "Google Chrome",
				WindowTitle: "Enter your password",
			},
		},
		{
			name: "em_dash_private_suffix_title",
			snap: TakeoverBoundarySnapshot{
				AppBundleID: "com.apple.safari",
				AppName:     "Safari",
				WindowTitle: "Billing \u2014 Private",
			},
		},
		{
			name: "en_dash_and_parenthesized_private_suffix",
			snap: TakeoverBoundarySnapshot{
				AppBundleID: "org.mozilla.firefox",
				AppName:     "Firefox",
				WindowTitle: "Portal (Private)",
			},
		},
		{
			name: "safari_private_browsing_element_label",
			snap: TakeoverBoundarySnapshot{
				AppBundleID: "com.apple.safari",
				AppName:     "Safari",
				WindowTitle: "Start Page",
				Elements: []TakeoverAXElementSummary{
					{Role: "AXStaticText", Title: "Private Browsing"},
				},
			},
		},
		{
			name: "mirrored_point_chat_vault_apps_keeweb",
			snap: TakeoverBoundarySnapshot{
				AppBundleID: "net.antelle.keeweb",
				AppName:     "KeeWeb",
				WindowTitle: "Entries",
			},
		},
		{
			name: "mirrored_point_chat_vault_apps_macpass",
			snap: TakeoverBoundarySnapshot{
				AppBundleID: "com.hicknhacksoftware.macpass",
				AppName:     "MacPass",
				WindowTitle: "Database",
			},
		},
		{
			name: "mirrored_point_chat_vault_apps_keeper",
			snap: TakeoverBoundarySnapshot{
				AppBundleID: "com.keepersecurity.desktop",
				AppName:     "Keeper",
				WindowTitle: "Records",
			},
		},
		{
			name: "mirrored_point_chat_linux_seahorse_kwallet_cn_passwords",
			snap: TakeoverBoundarySnapshot{
				AppBundleID: "org.gnome.seahorse",
				AppName:     "Seahorse",
				WindowTitle: "Login",
			},
		},
		{
			name: "mirrored_point_chat_kwallet",
			snap: TakeoverBoundarySnapshot{
				AppBundleID: "org.kde.kwalletmanager5",
				AppName:     "KWalletManager",
				WindowTitle: "Wallets",
			},
		},
		{
			name: "mirrored_point_chat_cn_passwords_app",
			snap: TakeoverBoundarySnapshot{
				AppBundleID: "com.example.local",
				AppName:     "\u5bc6\u7801",
				WindowTitle: "All",
			},
		},
	}

	for _, tc := range sensitiveCases {
		t.Run("sensitive/"+tc.name, func(t *testing.T) {
			t.Parallel()
			snap := SanitizeTakeoverBoundarySnapshot(tc.snap)
			if d := EvaluateTakeoverSnapshotPrivacy(&snap, nil); !d.Sensitive {
				t.Fatalf("expected Sensitive=true for %s, got %+v", tc.name, d)
			}
		})
	}

	benignCases := []struct {
		name string
		snap TakeoverBoundarySnapshot
	}{
		{
			name: "analytics_dashboard",
			snap: TakeoverBoundarySnapshot{
				AppBundleID: "com.google.chrome",
				AppName:     "Google Chrome",
				WindowTitle: "Analytics Dashboard",
				Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Refresh"}},
			},
		},
		{
			name: "private_equity_benign_prose",
			snap: TakeoverBoundarySnapshot{
				AppBundleID: "com.google.chrome",
				AppName:     "Google Chrome",
				WindowTitle: "Private Equity Quarterly Overview",
				Elements:    []TakeoverAXElementSummary{{Role: "AXButton", Title: "Export CSV"}},
			},
		},
	}

	for _, tc := range benignCases {
		t.Run("benign/"+tc.name, func(t *testing.T) {
			t.Parallel()
			snap := SanitizeTakeoverBoundarySnapshot(tc.snap)
			if d := EvaluateTakeoverSnapshotPrivacy(&snap, nil); d.Sensitive {
				t.Fatalf("expected Sensitive=false for benign %s, got %+v", tc.name, d)
			}
		})
	}
}

func TestTakeoverPrivacyPrefilterParity(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name       string
		text       string
		wantReason string
	}{
		{name: "brand_proton_pass", text: "Open Proton Pass extension", wantReason: "sensitive_app"},
		{name: "brand_ledger_live", text: "Ledger Live Portfolio", wantReason: "sensitive_app"},
		{name: "brand_cn_keychain", text: "\u94a5\u5319\u4e32\u8bbf\u95ee", wantReason: "sensitive_app"},
		{name: "private_tor_browser", text: "Tor Browser Settings", wantReason: "private_window"},
		{name: "private_cn_incognito", text: "\u65e0\u75d5\u6d4f\u89c8", wantReason: "private_window"},
		{name: "secure_label_cvv", text: "Card CVV", wantReason: "secure_field_label"},
		{name: "secure_label_seed", text: "Backup seed phrase", wantReason: "secure_field_label"},
		{name: "secure_label_cn", text: "\u8f93\u5165\u53e3\u4ee4", wantReason: "secure_field_label"},
		{name: "otp_totp", text: "Enter TOTP value", wantReason: "otp_verification_element"},
		{name: "otp_cn", text: "\u52a8\u6001\u7801\u9a8c\u8bc1", wantReason: "otp_verification_element"},
		{name: "banking_wire_transfer", text: "Confirm wire transfer", wantReason: "payment_or_banking"},
		{name: "banking_cn_alipay", text: "\u652f\u4ed8\u5b9d\u6536\u94f6\u53f0", wantReason: "payment_or_banking"},
		{name: "secret_github_pat", text: "token ghp_1234567890abcdef1234", wantReason: "secret_token_detected"},
		{name: "secret_aws_key", text: "AKIAIOSFODNN7EXAMPLE", wantReason: "secret_token_detected"},
		{name: "secret_private_key_pem", text: "-----BEGIN RSA PRIVATE KEY-----", wantReason: "secure_field_label"},
		{name: "secret_kv_assignment", text: "passwd=mysecretvalue", wantReason: "secret_token_detected"},
		{name: "unicode_simplefold_long_s", text: "Enter pa\u017fsword", wantReason: "secure_field_label"},
		{name: "unicode_simplefold_kelvin", text: "Enter pass\u212aey", wantReason: "otp_verification_element"},
		{name: "benign_toolbar", text: "Toolbar Item 42", wantReason: ""},
		{name: "benign_export", text: "Export Quarterly Report CSV", wantReason: ""},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			snap := TakeoverBoundarySnapshot{
				AppBundleID: "com.acme.bi",
				AppName:     "BI Studio",
				WindowTitle: "Dashboard",
				Elements:    []TakeoverAXElementSummary{{Role: "AXStaticText", Title: tc.text}},
			}
			got := EvaluateTakeoverSnapshotPrivacy(&snap, nil)
			if (tc.wantReason != "") != got.Sensitive || got.Reason != tc.wantReason {
				t.Fatalf("EvaluateTakeoverSnapshotPrivacy(%q) = %+v, want sensitive=%v reason=%q", tc.text, got, tc.wantReason != "", tc.wantReason)
			}
			sanitized, singlePass := SanitizeAndEvaluateTakeoverSnapshot(snap, nil)
			if singlePass != got {
				t.Fatalf("SanitizeAndEvaluateTakeoverSnapshot(%q) = %+v, want %+v", tc.text, singlePass, got)
			}
			if again := EvaluateTakeoverSnapshotPrivacy(&sanitized, nil); again.Sensitive != got.Sensitive {
				t.Fatalf("re-evaluating sanitized snapshot(%q) = %+v, want sensitive=%v", tc.text, again, got.Sensitive)
			}
		})
	}
}

func TestHumanTakeoverPrivacy_SensitiveAppIdentityWindowsPathsTrailingDotsAndADS(t *testing.T) {
	t.Parallel()

	sensitiveIdentities := []struct {
		name  string
		value string
	}{
		{name: "win_full_path_authenticator", value: `C:\Program Files\Authenticator\Authenticator.exe`},
		{name: "win_full_path_passwords", value: `C:\Program Files\Passwords\Passwords.exe`},
		{name: "trailing_dot_authenticator", value: "Authenticator.exe."},
		{name: "trailing_dot_wallet", value: "Wallet.exe."},
		{name: "quoted_win_full_path_authenticator", value: `"C:\Program Files\Authenticator\Authenticator.exe."`},
		{name: "single_quoted_wallet_spaces_dots", value: `'Wallet.exe. .'`},
		{name: "ntfs_ads_default_data_wallet", value: `C:\Program Files\Wallet\Wallet.exe::$DATA`},
		{name: "ntfs_ads_zone_identifier_passwords", value: `C:\Program Files\Passwords\Passwords.exe:Zone.Identifier`},
		{name: "drive_relative_authenticator", value: "C:Authenticator.exe."},
		{name: "extended_win32_path_keeper", value: `\\?\C:\Tools\Keeper\Keeper.exe. `},
		{name: "forward_slash_win_path_keychain", value: "C:/Program Files/Keychain/Keychain.exe."},
		{name: "macos_app_bundle_trailing_slash", value: "/Applications/Passwords.app/"},
		{name: "macos_app_bundle_trailing_dot", value: "/Applications/Keychain.app."},
		{name: "unix_full_path_authenticator", value: "/usr/bin/authenticator"},
		{name: "uppercase_exe_trailing_dot", value: "AUTHENTICATOR.EXE."},
		{name: "control_char_obfuscated_wallet", value: "Wallet\x00.exe."},
		{name: "localized_cn_passwords_win_path", value: `C:\Program Files\Tool\` + "\u5bc6\u7801" + `.exe.`},
	}

	for _, tc := range sensitiveIdentities {
		t.Run("sensitive/app_name/"+tc.name, func(t *testing.T) {
			t.Parallel()
			snap := TakeoverBoundarySnapshot{
				AppBundleID: "com.example.host",
				AppName:     tc.value,
				WindowTitle: "Main Window",
			}
			got := EvaluateTakeoverSnapshotPrivacy(&snap, nil)
			if !got.Sensitive || got.Reason != "sensitive_app" {
				t.Fatalf("EvaluateTakeoverSnapshotPrivacy(AppName=%q) = %+v, want sensitive_app", tc.value, got)
			}
			_, singlePass := SanitizeAndEvaluateTakeoverSnapshot(snap, nil)
			if !singlePass.Sensitive || singlePass.Reason != "sensitive_app" {
				t.Fatalf("SanitizeAndEvaluateTakeoverSnapshot(AppName=%q) = %+v, want sensitive_app", tc.value, singlePass)
			}
		})

		t.Run("sensitive/bundle_id/"+tc.name, func(t *testing.T) {
			t.Parallel()
			snap := TakeoverBoundarySnapshot{
				AppBundleID: tc.value,
				AppName:     "Desktop Utility",
				WindowTitle: "Main Window",
			}
			got := EvaluateTakeoverSnapshotPrivacy(&snap, nil)
			if !got.Sensitive || got.Reason != "sensitive_app" {
				t.Fatalf("EvaluateTakeoverSnapshotPrivacy(AppBundleID=%q) = %+v, want sensitive_app", tc.value, got)
			}

			wsDir := t.TempDir()
			store := NewCUAHintsStore(wsDir)
			if _, err := store.Remember(CUAHintEntry{
				AppBundleID:        tc.value,
				AppName:            "Desktop Utility",
				WindowTitlePattern: "Main Window",
				ConciseHint:        "Click Save",
			}, nil); err == nil {
				t.Fatalf("CUAHintsStore.Remember unexpectedly persisted hint for sensitive app %q", tc.value)
			}
		})
	}

	benignIdentities := []struct {
		name     string
		bundleID string
		appName  string
	}{
		{name: "win_chrome_full_path", bundleID: `C:\Program Files\Google\Chrome\Application\chrome.exe`, appName: "Google Chrome"},
		{name: "win_vscode_full_path", bundleID: `C:\Program Files\Microsoft VS Code\Code.exe`, appName: "Visual Studio Code"},
		{name: "win_notepad_trailing_dot", bundleID: `C:\Windows\System32\notepad.exe.`, appName: "Notepad.exe."},
		{name: "benign_app_inside_passwords_folder", bundleID: `C:\Users\alice\Documents\Passwords\Notes.exe`, appName: "Notes"},
		{name: "benign_wallet_helper", bundleID: "com.acme.wallethelper", appName: "WalletHelper.exe"},
		{name: "benign_password_guide", bundleID: "com.acme.docs", appName: "Password Guide.app"},
		{name: "benign_bi_studio", bundleID: "com.acme.bi", appName: "BI Studio"},
	}

	for _, tc := range benignIdentities {
		t.Run("benign/"+tc.name, func(t *testing.T) {
			t.Parallel()
			snap := TakeoverBoundarySnapshot{
				AppBundleID: tc.bundleID,
				AppName:     tc.appName,
				WindowTitle: "Quarterly Dashboard",
			}
			if got := EvaluateTakeoverSnapshotPrivacy(&snap, nil); got.Sensitive {
				t.Fatalf("EvaluateTakeoverSnapshotPrivacy(%q, %q) = %+v, want Sensitive=false", tc.bundleID, tc.appName, got)
			}
		})
	}
}
