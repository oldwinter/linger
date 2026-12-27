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
