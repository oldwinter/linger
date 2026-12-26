/* global window, document, navigator, fetch, localStorage, URLSearchParams, setTimeout, clearTimeout */
"use strict";

(function () {
  var I18N = {
    en: {
      pageTitle: "LingerX \u2014 Your agents. Your machine. Your rules.",
      skipToMain: "Skip to main content",
      badgeOpenSource: "Open-Source",
      navFeatures: "Features",
      navBenchmarks: "Benchmarks",
      navDownloads: "Downloads",
      navSecurity: "Security",
      navDocs: "Docs",
      ariaLanguage: "Language",
      ariaThemeToggle: "Toggle color theme",
      ariaInstallTabs: "Installer platform",
      ariaCopyCmd: "Copy install command",
      langZhLabel: "\u4e2d\u6587",
      heroBadgeSuffix: "Ed25519 Signed Desktop Release",
      heroTitle: "Your agents. Your machine. Your rules.",
      heroSubtitle:
        "An open-source personal AI workspace with Claude-class local models, multi-agent rooms, and a plaintext memory wiki \u2014 installed in one command with zero token fees.",
      previewScriptBtn: "Preview script",
      viewScriptLinkUnix: "View install.sh",
      viewScriptLinkWin: "View install.ps1",
      copyBtn: "Copy",
      copiedBtn: "Copied",
      closeBtn: "Close",
      installNoteUnix:
        "Zero sudo \u00b7 Mandatory SHA-256 verification \u00b7 Preserves ~/.lingerx on upgrade",
      installNoteWin:
        "No UAC prompt \u00b7 Mandatory SHA-256 verification \u00b7 Registers lingerx CLI & Start Menu",
      detectedMac: "Detected: macOS",
      detectedWin: "Detected: Windows",
      detectedLinux: "Detected: Linux",
      primaryCtaMobile: "Get the Mobile App",
      primaryCtaChoose: "Choose a package",
      primaryCtaMac: "Download for macOS (Apple Silicon)",
      primaryCtaWin: "Download for Windows (x64)",
      primaryCtaLinux: "Download for Linux (x86_64)",
      secondaryCta: "All platforms & checksums",
      releaseNotesLink: "Release notes",
      showcaseTabAgents: "Agent Rooms & Chrome",
      showcaseTabAutopilot: "Model Autopilot",
      showcaseTabWiki: "Memory Wiki",
      showcaseTabComputer: "Privacy Airlock",
      showcaseTabVoice: "Voice & Meetings",
      showcaseCapAgents:
        "Agents coordinate in one Room, work inside your everyday apps and signed-in Chrome, and pause for your approval before sending or posting.",
      showcaseCapAutopilot:
        "One command detects your GPU, VRAM, and RAM, ranks the smartest 64K+ context local model by SimplexAI score, and verifies it against a real prompt.",
      showcaseCapWiki:
        "Tell one agent and every agent knows. Another Me turns mail, chats, and meetings into local Markdown wiki pages every night \u2014 95% on LoCoMo.",
      showcaseCapComputer:
        "Desktop apps, browser automation, and shell commands stay on your own machine behind rule-based and LLM approval guardrails.",
      showcaseCapVoice:
        "Live speaker-by-speaker meeting transcripts, mid-call questions, and automatic handoff of action items into Another Me and your Wiki.",
      featuresEyebrow: "Built for local autonomy",
      featuresTitle: "One desktop app. Full local AI stack.",
      pillar1Tag: "PolyStrata + BasinKV",
      pillar1Title: "Claude-class local models on consumer hardware",
      pillar1Body:
        "PolyStrata keeps active MoE experts on your GPU and cold experts in RAM, running a 125B model on a 12 GB GPU. BasinKV stretches Qwen4-35B-A3B to 128K\u2013256K context within everyday VRAM budgets \u2014 with zero token fees.",
      pillar2Tag: "95% LoCoMo",
      pillar2Title: "Multi-agent Rooms & plaintext Memory Wiki",
      pillar2Body:
        "Tell one agent and every agent knows. Another Me distills mail, chats, and meetings each night into inspectable Markdown wiki pages on your own disk \u2014 shared across specialist rooms under one team.md plan.",
      pillar3Tag: "Approval Guardrails",
      pillar3Title: "Privacy airlock & offline execution",
      pillar3Body:
        "Agents drive your real desktop apps, terminal, and signed-in Chrome without uploading credentials to a cloud sandbox. Every state-changing action passes rule-based and LLM guardrails with one-tap approval.",
      pillar4Tag: "Mobile + BYO Runtime",
      pillar4Title: "Phone companion & open-source ecosystem",
      pillar4Body:
        "Pair Android or iOS over LAN Wi-Fi or end-to-end encrypted Relay for chat, approvals, and live voice. Bring Claude Code, Codex, Pi, or Antigravity on local models or your existing subscription.",
      benchEyebrow: "Measured hardware tiers",
      benchTitle: "What your machine runs out of the box",
      benchTabTiers: "Model Autopilot",
      benchTabQwen4: "Qwen4 128K\u2013256K",
      thHardware: "Hardware",
      thModel: "Recommended model",
      thSpeed: "Writing (tok/s)",
      thScore: "SimplexAI",
      thCompares: "Compares with",
      thQuant: "Quant & config",
      thContext: "Context",
      thDecode: "Decode (tok/s)",
      benchFootnoteTiers:
        "Source: LingerX README hardware tiers (64K+ context). Full methodology at",
      benchFootnoteQwen4:
        "PolyStrata v0.2.20-poly.10 with Qwen4-35B-A3B native vision & zero-thinking mode. Install directly in Settings \u203a Models.",
      downloadsEyebrow: "Direct downloads",
      downloadsTitle: "All platforms & packages",
      latestVerifiedLabel: "Latest verified:",
      dlMacDesc:
        "macOS 14.0+ on M1 / M2 / M3 / M4 / M5. Intel Macs can run LingerX via Docker Compose.",
      dlMacDmg: "Disk Image (.dmg)",
      dlMacTar: "App Archive (.app.tar.gz)",
      dlWinDesc:
        "Windows 10 & 11 (x64). Includes bundled PowerShell & Git Bash for agent tools \u2014 no WSL required.",
      dlWinSetup: "Installer (setup.exe)",
      dlWinPortable: "Portable Archive (.zip)",
      dlLinuxDesc:
        "Ubuntu 22.04+, Debian 12+, Fedora & Arch (glibc 2.35+). Zero-sudo XDG desktop & icon setup.",
      dlLinuxTar: "Desktop Archive (.tar.gz)",
      dlDocker: "Docker Compose (Self-Host)",
      dlMobileTitle: "Mobile",
      dlMobileDesc:
        "Pairs directly with your desktop over Wi-Fi or encrypted Relay for chat, approvals, and live voice.",
      dlAndroidApk: "Android Package (.apk)",
      dlIosTestflight: "iOS TestFlight Beta",
      securityEyebrow: "Verifiable supply chain",
      securityTitle: "Signed manifests. Fail-closed installs.",
      trust1Title: "Edge Ed25519 signature verification",
      trust1Body:
        "Before serving /latest.json or redirecting downloads, our Cloudflare Worker verifies manifest.json.sig with Web Crypto Ed25519 against LingerX's pinned release key. Unverified or tampered payloads fail closed.",
      trust2Title: "Mandatory SHA-256 & traversal checks",
      trust2Body:
        "Both install.sh and install.ps1 verify the archive SHA-256 digest and reject path-traversal entries before extraction, then swap atomically without touching ~/.lingerx user data.",
      trust3Title: "Dry-run inspection & HTTPS mirrors",
      trust3Body:
        "Set LINGERX_DRY_RUN=1 to inspect version, URL, size, SHA-256, and destination before writing anything to disk. Optional LINGERX_MIRROR_URL strictly requires HTTPS.",
      ledgerPubKey: "Pinned Ed25519 Public Key (SPKI)",
      ledgerFingerprint: "Key Fingerprint (SHA-256)",
      ledgerDryRun: "Preview before installing",
      footerDocs: "Documentation",
      footerSecurity: "Security Policy",
      footerUpstream: "Upstream Linger",
      footerLegal:
        "LingerX is licensed under the Linger Open Source License (Modified Apache 2.0), based on upstream Linger (\u00a9 2026 SIMPLEX AI TECHNOLOGIES PTE. LTD.). One-line installer UX inspired by Herdr (Apache-2.0).",
    },
    zh: {
      pageTitle:
        "LingerX \u2014 \u4f60\u7684\u667a\u80fd\u4f53\uff0c\u4f60\u7684\u7535\u8111\uff0c\u4f60\u7684\u89c4\u5219",
      skipToMain: "\u8df3\u5230\u4e3b\u8981\u5185\u5bb9",
      badgeOpenSource: "\u5f00\u6e90\u672c\u5730",
      navFeatures: "\u6838\u5fc3\u80fd\u529b",
      navBenchmarks: "\u5b9e\u6d4b\u6027\u80fd",
      navDownloads: "\u4e0b\u8f7d",
      navSecurity: "\u5b89\u5168\u9a8c\u7b7e",
      navDocs: "\u6587\u6863",
      ariaLanguage: "\u8bed\u8a00\u5207\u6362",
      ariaThemeToggle: "\u5207\u6362\u660e\u6697\u4e3b\u9898",
      ariaInstallTabs: "\u9009\u62e9\u5b89\u88c5\u5e73\u53f0",
      ariaCopyCmd: "\u590d\u5236\u5b89\u88c5\u547d\u4ee4",
      langZhLabel: "\u4e2d\u6587",
      heroBadgeSuffix: "Ed25519 \u7b7e\u540d\u684c\u9762\u6b63\u5f0f\u7248",
      heroTitle:
        "\u4f60\u7684\u667a\u80fd\u4f53\uff0c\u4f60\u7684\u7535\u8111\uff0c\u4f60\u7684\u89c4\u5219",
      heroSubtitle:
        "\u5728\u4f60\u7684 Mac\u3001Windows \u6216 Linux \u7535\u8111\u672c\u5730\u8fd0\u884c Claude \u7ea7\u5927\u6a21\u578b\u3001\u591a\u52a9\u624b\u623f\u95f4\u4e0e\u660e\u6587\u8bb0\u5fc6 Wiki \u2014\u2014 \u4e00\u6761\u547d\u4ee4\u5b89\u88c5\uff0c\u96f6 Token \u8d26\u5355\uff0c\u6570\u636e\u59cb\u7ec8\u7559\u5728\u4f60\u7684\u8bbe\u5907\u3002",
      previewScriptBtn: "\u9884\u89c8\u811a\u672c",
      viewScriptLinkUnix: "\u67e5\u770b install.sh",
      viewScriptLinkWin: "\u67e5\u770b install.ps1",
      copyBtn: "\u590d\u5236",
      copiedBtn: "\u5df2\u590d\u5236",
      closeBtn: "\u6536\u8d77",
      installNoteUnix:
        "\u65e0\u9700 sudo \u00b7 \u5f3a\u5236 SHA-256 \u6821\u9a8c \u00b7 \u5347\u7ea7\u4fdd\u7559 ~/.lingerx \u7528\u6237\u6570\u636e",
      installNoteWin:
        "\u65e0\u9700 UAC \u63d0\u6743 \u00b7 \u5f3a\u5236 SHA-256 \u6821\u9a8c \u00b7 \u81ea\u52a8\u6ce8\u518c lingerx \u547d\u4ee4\u4e0e\u5f00\u59cb\u83dc\u5355",
      detectedMac: "\u5df2\u8bc6\u522b\uff1amacOS",
      detectedWin: "\u5df2\u8bc6\u522b\uff1aWindows",
      detectedLinux: "\u5df2\u8bc6\u522b\uff1aLinux",
      primaryCtaMobile: "\u4e0b\u8f7d\u79fb\u52a8\u7aef\u4f34\u4fa3",
      primaryCtaChoose: "\u9009\u62e9\u5b89\u88c5\u5305",
      primaryCtaMac: "\u4e0b\u8f7d macOS \u7248 (Apple Silicon)",
      primaryCtaWin: "\u4e0b\u8f7d Windows \u5b89\u88c5\u5305 (x64)",
      primaryCtaLinux: "\u4e0b\u8f7d Linux \u684c\u9762\u7248 (x86_64)",
      secondaryCta: "\u5168\u90e8\u5e73\u53f0\u4e0e\u6821\u9a8c\u548c",
      releaseNotesLink: "\u66f4\u65b0\u65e5\u5fd7",
      showcaseTabAgents: "\u591a\u52a9\u624b\u623f\u95f4\u4e0e Chrome",
      showcaseTabAutopilot: "\u6a21\u578b\u81ea\u52a8\u9a7e\u9a76",
      showcaseTabWiki: "\u660e\u6587\u8bb0\u5fc6 Wiki",
      showcaseTabComputer: "\u9690\u79c1\u6c14\u95f8",
      showcaseTabVoice: "\u5b9e\u65f6\u8bed\u97f3\u4e0e\u4f1a\u8bae",
      showcaseCapAgents:
        "\u591a\u4f4d\u52a9\u624b\u5728\u540c\u4e00\u623f\u95f4\u534f\u540c\u63a8\u8fdb\u4efb\u52a1\uff0c\u76f4\u63a5\u64cd\u4f5c\u4f60\u65e5\u5e38\u4f7f\u7528\u7684\u684c\u9762\u8f6f\u4ef6\u4e0e\u5df2\u767b\u5f55\u7684 Chrome\uff0c\u53d1\u9001\u6216\u53d1\u5e03\u524d\u6682\u505c\u7b49\u5f85\u4f60\u786e\u8ba4\u3002",
      showcaseCapAutopilot:
        "\u4e00\u6761\u547d\u4ee4\u81ea\u52a8\u63a2\u6d4b\u4f60\u7684\u663e\u5361\u3001\u663e\u5b58\u4e0e\u5185\u5b58\uff0c\u6309 SimplexAI \u7efc\u5408\u5f97\u5206\u5339\u914d 64K+ \u4e0a\u4e0b\u6587\u6700\u4f73\u672c\u5730\u6a21\u578b\uff0c\u5b9e\u6d4b\u901a\u8fc7\u624d\u7b97\u5b89\u88c5\u5b8c\u6210\u3002",
      showcaseCapWiki:
        "\u544a\u8bc9\u4e00\u4e2a\u52a9\u624b\uff0c\u6240\u6709\u52a9\u624b\u90fd\u77e5\u9053\u3002Another Me \u6bcf\u665a\u5c06\u90ae\u4ef6\u3001\u804a\u5929\u4e0e\u4f1a\u8bae\u6574\u7406\u4e3a\u672c\u5730\u53ef\u8bfb\u7684 Markdown Wiki\uff0c\u5728 LoCoMo \u8bb0\u5fc6\u8bc4\u6d4b\u8fbe 95%\u3002",
      showcaseCapComputer:
        "\u6240\u6709\u684c\u9762\u3001\u6d4f\u89c8\u5668\u4e0e Shell \u64cd\u4f5c\u90fd\u5728\u672c\u673a\u5b8c\u6210\uff0c\u4e0d\u5411\u4e91\u7aef\u6c99\u7bb1\u4e0a\u4f20\u8d26\u53f7\u51ed\u636e\uff1b\u6bcf\u6b21\u5199\u64cd\u4f5c\u5747\u7ecf\u8fc7\u89c4\u5219\u4e0e\u6a21\u578b\u53cc\u91cd\u62a4\u680f\u5ba1\u6279\u3002",
      showcaseCapVoice:
        "\u5b9e\u65f6\u8f6c\u5199\u4f1a\u8bae\u5185\u5bb9\u3001\u4f1a\u4e2d\u968f\u65f6\u63d0\u95ee\uff0c\u7ed3\u675f\u540e\u81ea\u52a8\u628a\u5f85\u529e\u4e0e\u7eaa\u8981\u4ea4\u63a5\u7ed9 Another Me \u5e76\u6c89\u6dc0\u81f3\u4e2a\u4eba Wiki\u3002",
      featuresEyebrow: "\u4e3a\u672c\u5730\u81ea\u4e3b\u800c\u9020",
      featuresTitle:
        "\u4e00\u4e2a\u684c\u9762\u5e94\u7528\uff0c\u6574\u5957\u672c\u5730 AI \u5de5\u4f5c\u53f0",
      pillar1Tag: "PolyStrata + BasinKV",
      pillar1Title:
        "\u6d88\u8d39\u7ea7\u786c\u4ef6\u8dd1\u51fa Claude \u7ea7\u672c\u5730\u6a21\u578b",
      pillar1Body:
        "PolyStrata \u5c06\u9ad8\u9891 MoE \u4e13\u5bb6\u9a7b\u7559\u663e\u5b58\u3001\u51b7\u4e13\u5bb6\u653e\u5165\u5185\u5b58\uff0c\u5728 12 GB \u663e\u5361\u5373\u53ef\u6d41\u7545\u8fd0\u884c 125B \u6a21\u578b\uff1bBasinKV \u7a00\u758f offload \u8ba9 Qwen4-35B-A3B \u5728\u65e5\u5e38\u663e\u5b58\u5185\u8dd1\u901a 128K\u2013256K \u957f\u4e0a\u4e0b\u6587\uff0c\u5f7b\u5e95\u544a\u522b\u4e91\u7aef Token \u8d26\u5355\u3002",
      pillar2Tag: "LoCoMo 95%",
      pillar2Title:
        "\u591a\u52a9\u624b\u623f\u95f4\u4e0e\u660e\u6587\u8bb0\u5fc6 Wiki",
      pillar2Body:
        "\u544a\u8bc9\u4e00\u4e2a\u52a9\u624b\uff0c\u6240\u6709\u52a9\u624b\u90fd\u80fd\u5171\u4eab\u4e0a\u4e0b\u6587\u3002Another Me \u6bcf\u665a\u628a\u90ae\u4ef6\u3001\u804a\u5929\u4e0e\u4f1a\u8bae\u63d0\u70bc\u4e3a\u78c1\u76d8\u4e0a\u6e05\u6670\u53ef\u8bfb\u7684 Markdown Wiki\uff0c\u5e76\u7531\u7edf\u4e00 team.md \u8ba1\u5212\u534f\u8c03\u591a\u4f4d\u4e13\u5bb6\u5e76\u884c\u534f\u4f5c\u3002",
      pillar3Tag: "\u53cc\u91cd\u62a4\u680f\u5ba1\u6279",
      pillar3Title:
        "\u9690\u79c1\u6c14\u95f8\u4e0e\u5b8c\u5168\u79bb\u7ebf\u6267\u884c",
      pillar3Body:
        "\u667a\u80fd\u4f53\u76f4\u63a5\u9a71\u52a8\u4f60\u7684\u771f\u5b9e\u5e94\u7528\u3001\u7ec8\u7aef\u4e0e\u5df2\u767b\u5f55\u7684 Chrome\uff0c\u65e0\u9700\u628a\u5bc6\u7801\u548c\u672c\u5730\u6587\u4ef6\u4ea4\u5230\u4e91\u7aef\u6c99\u7bb1\u3002\u6bcf\u6b21\u9ad8\u98ce\u9669\u64cd\u4f5c\u90fd\u4f1a\u89e6\u53d1\u89c4\u5219 + \u6a21\u578b\u53cc\u91cd\u62a4\u680f\uff0c\u4e00\u952e\u786e\u8ba4\u540e\u624d\u6267\u884c\u3002",
      pillar4Tag: "\u624b\u673a\u4f34\u4fa3 + \u81ea\u5e26\u8fd0\u884c\u65f6",
      pillar4Title:
        "\u624b\u673a\u4f34\u4fa3\u4e0e\u5f00\u653e\u5f00\u6e90\u751f\u6001",
      pillar4Body:
        "\u901a\u8fc7\u5c40\u57df\u7f51 Wi-Fi \u6216\u7aef\u5230\u7aef\u52a0\u5bc6 Relay \u8fde\u63a5 Android \u4e0e iOS\uff0c\u968f\u65f6\u804a\u5929\u3001\u5ba1\u6279\u4e0e\u5b9e\u65f6\u8bed\u97f3\u901a\u8bdd\uff1b\u540c\u65f6\u652f\u6301\u63a5\u5165 Claude Code\u3001Codex\u3001Pi \u4e0e Antigravity\uff0c\u672c\u5730\u6a21\u578b\u4e0e\u73b0\u6709\u8ba2\u9605\u81ea\u7531\u5207\u6362\u3002",
      benchEyebrow: "\u771f\u5b9e\u786c\u4ef6\u5b9e\u6d4b\u6863\u4f4d",
      benchTitle:
        "\u5f00\u7bb1\u5373\u5f97\u7684\u672c\u5730\u6a21\u578b\u63a8\u8350\u4e0e\u901f\u5ea6",
      benchTabTiers: "\u6a21\u578b\u81ea\u52a8\u9a7e\u9a76\u6863\u4f4d",
      benchTabQwen4: "Qwen4 128K\u2013256K \u5b9e\u6d4b",
      thHardware: "\u786c\u4ef6\u914d\u7f6e",
      thModel: "\u63a8\u8350\u672c\u5730\u6a21\u578b",
      thSpeed: "\u751f\u6210\u901f\u5ea6 (tok/s)",
      thScore: "SimplexAI \u8bc4\u5206",
      thCompares: "\u5bf9\u6807\u4e91\u7aef\u6a21\u578b",
      thQuant: "\u91cf\u5316\u4e0e\u914d\u7f6e",
      thContext: "\u4e0a\u4e0b\u6587\u957f\u5ea6",
      thDecode: "\u89e3\u7801\u901f\u5ea6 (tok/s)",
      benchFootnoteTiers:
        "\u6570\u636e\u6765\u6e90\uff1aLingerX README \u5b9e\u6d4b\u786c\u4ef6\u6863\u4f4d\u8868\uff08\u5747\u4fdd\u6301 64K+ \u4e0a\u4e0b\u6587\uff09\uff0c\u5b8c\u6574\u8bc4\u6d4b\u65b9\u6cd5\u89c1",
      benchFootnoteQwen4:
        "\u57fa\u4e8e PolyStrata v0.2.20-poly.10\uff0c\u652f\u6301 Qwen4-35B-A3B \u539f\u751f\u89c6\u89c9\u4e0e\u96f6\u601d\u8003\u6a21\u5f0f\uff0c\u53ef\u5728\u300c\u8bbe\u7f6e \u203a \u6a21\u578b\u300d\u4e00\u952e\u5b89\u88c5\u3002",
      downloadsEyebrow: "\u76f4\u8fde\u4e0b\u8f7d\u77e9\u9635",
      downloadsTitle:
        "\u5168\u90e8\u5e73\u53f0\u4e0e\u5b98\u65b9\u6821\u9a8c\u5305",
      latestVerifiedLabel: "\u5f53\u524d\u5df2\u9a8c\u7b7e\u7248\u672c\uff1a",
      dlMacDesc:
        "\u652f\u6301 macOS 14.0+ Apple Silicon\uff08M1\u2013M5\uff09\u3002Intel Mac \u8bf7\u901a\u8fc7 Docker Compose \u8fd0\u884c\u3002",
      dlMacDmg: "\u78c1\u76d8\u955c\u50cf (.dmg)",
      dlMacTar: "\u5e94\u7528\u5f52\u6863 (.app.tar.gz)",
      dlWinDesc:
        "\u652f\u6301 Windows 10 / 11 (x64)\uff0c\u5185\u7f6e\u4fbf\u643a PowerShell \u4e0e Git Bash \u5de5\u5177\u94fe\uff0c\u65e0\u9700\u914d\u7f6e WSL\u3002",
      dlWinSetup: "\u6807\u51c6\u5b89\u88c5\u7a0b\u5e8f (setup.exe)",
      dlWinPortable: "\u514d UAC \u4fbf\u643a\u5f52\u6863 (.zip)",
      dlLinuxDesc:
        "\u652f\u6301 Ubuntu 22.04+\u3001Debian 12+\u3001Fedora\u3001Arch\uff08glibc 2.35+\uff09\uff0cinstall.sh \u81ea\u52a8\u5b8c\u6210\u514d sudo \u684c\u9762\u4e0e\u56fe\u6807\u96c6\u6210\u3002",
      dlLinuxTar: "\u684c\u9762\u5f52\u6863 (.tar.gz)",
      dlDocker: "Docker Compose \u81ea\u6258\u7ba1\u6307\u5357",
      dlMobileTitle: "\u79fb\u52a8\u7aef\u4f34\u4fa3",
      dlMobileDesc:
        "\u76f4\u8fde\u7535\u8111\u672c\u5730\u670d\u52a1\u6216\u7ecf\u7aef\u5230\u7aef\u52a0\u5bc6 Relay \u4e2d\u7ee7\uff0c\u968f\u65f6\u6536\u53d1\u6d88\u606f\u3001\u4e00\u952e\u5ba1\u6279\u4e0e\u8bed\u97f3\u901a\u8bdd\u3002",
      dlAndroidApk: "Android \u5b89\u88c5\u5305 (.apk)",
      dlIosTestflight: "iOS TestFlight \u516c\u6d4b",
      securityEyebrow: "\u7aef\u5230\u7aef\u53ef\u9a8c\u8bc1\u4f9b\u5e94\u94fe",
      securityTitle:
        "\u7b7e\u540d\u6e05\u5355\u9a8c\u7b7e\uff0c\u5931\u8d25\u5373\u62d2\u7edd\u5b89\u88c5",
      trust1Title: "\u8fb9\u7f18\u8282\u70b9\u5f3a\u5236 Ed25519 \u9a8c\u7b7e",
      trust1Body:
        "Cloudflare Worker \u5728\u4ea7\u51fa /latest.json \u6216\u4e0b\u53d1\u4e0b\u8f7d\u8df3\u8f6c\u524d\uff0c\u4f1a\u4f7f\u7528 Web Crypto Ed25519 \u5bf9\u539f\u59cb manifest.json.sig \u9010\u5b57\u8282\u9a8c\u7b7e\uff1b\u9a8c\u7b7e\u4e0d\u901a\u8fc7\u7acb\u5373 fail-closed \u62e6\u622a\uff0c\u7edd\u4e0d\u8fd4\u56de\u7be1\u6539\u6e05\u5355\u3002",
      trust2Title:
        "\u5f3a\u5236 SHA-256 \u4e0e\u8def\u5f84\u7a7f\u8d8a\u9632\u62a4",
      trust2Body:
        "install.sh \u4e0e install.ps1 \u5728\u89e3\u538b\u524d\u5f3a\u5236\u6821\u9a8c\u4e0b\u8f7d\u5f52\u6863\u7684 SHA-256 \u54c8\u5e0c\u5e76\u62d2\u7edd\u4efb\u4f55\u8def\u5f84\u7a7f\u8d8a\u6761\u76ee\uff0c\u968f\u540e\u539f\u5b50\u66ff\u6362\u7a0b\u5e8f\u76ee\u5f55\uff0c\u5168\u7a0b\u4e0d\u89e6\u78b0 ~/.lingerx \u7528\u6237\u6570\u636e\u3002",
      trust3Title:
        "\u652f\u6301\u5e72\u8dd1\u9884\u89c8\u4e0e HTTPS \u955c\u50cf\u52a0\u901f",
      trust3Body:
        "\u8bbe\u7f6e LINGERX_DRY_RUN=1 \u5373\u53ef\u5728\u96f6\u5199\u5165\u524d\u63d0\u4e0b\u9884\u89c8\u7248\u672c\u3001\u4e0b\u8f7d\u5730\u5740\u3001\u4f53\u79ef\u3001SHA-256 \u4e0e\u5b89\u88c5\u8def\u5f84\uff1b\u53ef\u9009 LINGERX_MIRROR_URL \u4e25\u683c\u9650\u5b9a HTTPS \u534f\u8bae\u3002",
      ledgerPubKey: "\u5185\u7f6e Ed25519 \u516c\u94a5 (SPKI)",
      ledgerFingerprint: "\u516c\u94a5\u6307\u7eb9 (SHA-256)",
      ledgerDryRun: "\u5b89\u88c5\u524d\u5e72\u8dd1\u9884\u89c8\u547d\u4ee4",
      footerDocs: "\u5b98\u65b9\u6587\u6863",
      footerSecurity: "\u5b89\u5168\u7b56\u7565",
      footerUpstream: "\u4e0a\u6e38 Linger",
      footerLegal:
        "LingerX \u57fa\u4e8e\u4e0a\u6e38 Linger\uff08\u00a9 2026 SIMPLEX AI TECHNOLOGIES PTE. LTD.\uff09\uff0c\u9075\u5faa Linger Open Source License\uff08Modified Apache 2.0\uff09\u3002\u4e00\u952e\u547d\u4ee4\u884c\u5b89\u88c5\u4ea4\u4e92\u601d\u8def\u81f4\u8c22 Herdr\uff08Apache-2.0\uff09\u3002",
    },
  };

  var INSTALL_COMMANDS = {
    unix: {
      prompt: "$",
      command: "curl -fsSL https://lingerx.oldwinter.top/install.sh | sh",
      scriptPath: "/install.sh",
      noteKey: "installNoteUnix",
      viewLinkKey: "viewScriptLinkUnix",
    },
    windows: {
      prompt: "PS>",
      command:
        'powershell -c "irm https://lingerx.oldwinter.top/install.ps1 | iex"',
      scriptPath: "/install.ps1",
      noteKey: "installNoteWin",
      viewLinkKey: "viewScriptLinkWin",
    },
  };

  var SHOWCASE_VIEWS = {
    agents: {
      src: "/assets/showcase-agents.webp",
      captionKey: "showcaseCapAgents",
      alt: "LingerX multi-agent room collaborating across desktop apps and signed-in Chrome.",
    },
    autopilot: {
      src: "/assets/showcase-autopilot.webp",
      captionKey: "showcaseCapAutopilot",
      alt: "LingerX Model Autopilot matching hardware tiers to local models.",
    },
    wiki: {
      src: "/assets/showcase-wiki.webp",
      captionKey: "showcaseCapWiki",
      alt: "LingerX plaintext Markdown memory wiki graph and structured entity pages.",
    },
    computer: {
      src: "/assets/showcase-computer.webp",
      captionKey: "showcaseCapComputer",
      alt: "LingerX local computer daemon architecture with approval guardrails.",
    },
    voice: {
      src: "/assets/showcase-voice.webp",
      captionKey: "showcaseCapVoice",
      alt: "LingerX live voice meeting transcription and automatic follow-up handoff.",
    },
  };

  var state = {
    lang: "en",
    theme: "light",
    detectedPlatform: "unknown",
    osTab: "unix",
    showcase: "agents",
    version: "0.13.0",
    tag: "v0.13.0",
    copyTimer: null,
    copyRequest: 0,
    previewRequest: 0,
    scriptCache: {},
  };

  function safeStorageGet(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function safeStorageSet(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Ignore private-mode storage restrictions.
    }
  }

  function detectPlatform() {
    var hints = navigator.userAgentData;
    var signals = [
      hints && hints.platform,
      navigator.platform,
      navigator.userAgent,
    ]
      .join(" ")
      .toLowerCase();
    var windows = /\b(?:windows|win32|win64)\b/.test(signals);
    var apple =
      /\b(?:macos|mac os|macintel|macintosh|iphone|ipad|ipod|ios)\b/.test(
        signals,
      );
    var linux = /\b(?:linux|android)\b/.test(signals);

    // Mobile UAs often include a desktop OS. Conflicting families are ambiguous.
    if ([windows, apple, linux].filter(Boolean).length !== 1) return "unknown";
    if (
      /\b(?:android|iphone|ipad|ipod|ios)\b/.test(signals) ||
      (apple && navigator.maxTouchPoints > 1)
    ) {
      return "mobile";
    }
    if (hints && hints.mobile) return "unknown";
    if (linux) {
      return /\b(?:arm\w*|aarch64|i[3-6]86|x86(?!-64)|x86_32|riscv\w*|ppc\w*|powerpc\w*|s390x?|mips\w*|loongarch\w*|sparc\w*|cros|chrome os)\b/.test(
        signals,
      )
        ? "unknown"
        : "linux";
    }
    return windows ? "windows" : "macos";
  }

  function detectInitialLang() {
    var params = new URLSearchParams(window.location.search);
    var queryLang = (params.get("lang") || "").toLowerCase();
    if (queryLang === "zh" || queryLang === "zh-cn") return "zh";
    if (queryLang === "en") return "en";
    var saved = safeStorageGet("lingerx-lang");
    if (saved === "zh" || saved === "en") return saved;
    var browserLang = (navigator.language || "").toLowerCase();
    return browserLang.indexOf("zh") === 0 ? "zh" : "en";
  }

  function detectInitialTheme() {
    var params = new URLSearchParams(window.location.search);
    var queryTheme = (params.get("theme") || "").toLowerCase();
    if (queryTheme === "dark" || queryTheme === "light") return queryTheme;
    var saved = safeStorageGet("lingerx-theme");
    if (saved === "dark" || saved === "light") return saved;
    if (
      window.matchMedia &&
      window.matchMedia("(prefers-color-scheme: dark)").matches
    ) {
      return "dark";
    }
    return "light";
  }

  function t(key) {
    var dict = I18N[state.lang] || I18N.en;
    return dict[key] || I18N.en[key] || key;
  }

  function formatBytes(bytes) {
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) {
      return "";
    }
    var mb = bytes / (1024 * 1024);
    if (mb >= 100) return mb.toFixed(0) + " MB";
    return mb.toFixed(1) + " MB";
  }

  function applyTheme(theme) {
    state.theme = theme === "dark" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", state.theme);
    var metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute(
        "content",
        state.theme === "dark" ? "#07080A" : "#FDFDFC",
      );
    }
    safeStorageSet("lingerx-theme", state.theme);
  }

  function applyPlatformCta() {
    var primaryBtn = document.getElementById("primary-download-btn");
    var primaryLabel = document.getElementById("primary-download-label");
    var detectedLabel = document.getElementById("detected-os-label");
    var cards = document.querySelectorAll("[data-platform-card]");
    cards.forEach(function (card) {
      card.classList.toggle(
        "is-recommended",
        card.getAttribute("data-platform-card") === state.detectedPlatform,
      );
    });

    if (
      state.detectedPlatform === "mobile" ||
      state.detectedPlatform === "unknown"
    ) {
      var mobile = state.detectedPlatform === "mobile";
      if (primaryBtn)
        primaryBtn.setAttribute(
          "href",
          mobile ? "#mobile-downloads" : "#downloads",
        );
      if (primaryLabel)
        primaryLabel.textContent = t(
          mobile ? "primaryCtaMobile" : "primaryCtaChoose",
        );
      var version = document.getElementById("primary-download-ver");
      if (version) version.hidden = true;
      var allDownloads = document.getElementById("all-downloads-btn");
      if (allDownloads) allDownloads.hidden = !mobile;
    } else if (state.detectedPlatform === "windows") {
      if (primaryBtn)
        primaryBtn.setAttribute("href", "/download/windows-x64-setup.exe");
      if (primaryLabel) primaryLabel.textContent = t("primaryCtaWin");
      if (detectedLabel) detectedLabel.textContent = t("detectedWin");
    } else if (state.detectedPlatform === "linux") {
      if (primaryBtn)
        primaryBtn.setAttribute("href", "/download/linux-x64.tar.gz");
      if (primaryLabel) primaryLabel.textContent = t("primaryCtaLinux");
      if (detectedLabel) detectedLabel.textContent = t("detectedLinux");
    } else {
      if (primaryBtn)
        primaryBtn.setAttribute("href", "/download/macos-arm64.dmg");
      if (primaryLabel) primaryLabel.textContent = t("primaryCtaMac");
      if (detectedLabel) detectedLabel.textContent = t("detectedMac");
    }
  }

  function applyOsTab(tab) {
    if (tab !== state.osTab) {
      state.copyRequest++;
      if (state.copyTimer) clearTimeout(state.copyTimer);
      var copyBtn = document.getElementById("copy-cmd-btn");
      var label = document.getElementById("copy-cmd-label");
      if (copyBtn) copyBtn.classList.remove("is-copied");
      if (label) label.textContent = t("copyBtn");
    }
    state.osTab = tab === "windows" ? "windows" : "unix";
    var cfg = INSTALL_COMMANDS[state.osTab];
    var tabButtons = document.querySelectorAll("[data-os-tab]");
    tabButtons.forEach(function (btn) {
      var active = btn.getAttribute("data-os-tab") === state.osTab;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });

    var promptEl = document.getElementById("install-prompt");
    var cmdEl = document.getElementById("install-command");
    var noteEl = document.getElementById("install-meta-note");
    var viewLink = document.getElementById("view-script-link");
    var cmdBox = document.getElementById("install-cmd-box");

    if (promptEl) promptEl.textContent = cfg.prompt;
    if (cmdEl) cmdEl.textContent = cfg.command;
    if (noteEl) noteEl.textContent = t(cfg.noteKey);
    if (cmdBox) {
      cmdBox.setAttribute(
        "aria-labelledby",
        state.osTab === "windows" ? "tab-windows" : "tab-unix",
      );
    }
    if (viewLink) {
      viewLink.setAttribute("href", cfg.scriptPath);
      var span = viewLink.querySelector("span");
      if (span) span.textContent = t(cfg.viewLinkKey);
    }

    var drawer = document.getElementById("script-preview-drawer");
    if (drawer && !drawer.hidden) {
      loadScriptPreview(cfg.scriptPath);
    }
  }

  function applyShowcase(key) {
    var view = SHOWCASE_VIEWS[key] || SHOWCASE_VIEWS.agents;
    state.showcase = SHOWCASE_VIEWS[key] ? key : "agents";
    document.querySelectorAll("[data-showcase]").forEach(function (btn) {
      var active = btn.getAttribute("data-showcase") === state.showcase;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    var img = document.getElementById("showcase-img");
    var cap = document.getElementById("showcase-caption");
    if (img) {
      img.setAttribute("src", view.src);
      img.setAttribute("alt", view.alt);
    }
    if (cap) cap.textContent = t(view.captionKey);
  }

  function applyLanguage(lang) {
    state.lang = lang === "zh" ? "zh" : "en";
    document.documentElement.setAttribute(
      "lang",
      state.lang === "zh" ? "zh-CN" : "en",
    );
    document.title = t("pageTitle");

    document.querySelectorAll("[data-i18n]").forEach(function (el) {
      var key = el.getAttribute("data-i18n");
      if (key) el.textContent = t(key);
    });

    document.querySelectorAll("[data-i18n-aria]").forEach(function (el) {
      var key = el.getAttribute("data-i18n-aria");
      if (key) el.setAttribute("aria-label", t(key));
    });

    document.querySelectorAll("[data-lang-btn]").forEach(function (btn) {
      var active = btn.getAttribute("data-lang-btn") === state.lang;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });

    applyOsTab(state.osTab);
    applyPlatformCta();
    applyShowcase(state.showcase);
    safeStorageSet("lingerx-lang", state.lang);
  }

  function copyInstallCommand() {
    var request = ++state.copyRequest;
    var cmd = INSTALL_COMMANDS[state.osTab].command;
    var btn = document.getElementById("copy-cmd-btn");
    var label = document.getElementById("copy-cmd-label");

    function showCopied() {
      if (request !== state.copyRequest || !btn || !label) return;
      btn.classList.add("is-copied");
      label.textContent = t("copiedBtn");
      if (state.copyTimer) clearTimeout(state.copyTimer);
      state.copyTimer = setTimeout(function () {
        btn.classList.remove("is-copied");
        label.textContent = t("copyBtn");
      }, 2000);
    }

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(cmd).then(showCopied, fallbackCopy);
    } else {
      fallbackCopy();
    }

    function fallbackCopy() {
      if (request !== state.copyRequest) return;
      var area = document.createElement("textarea");
      area.value = cmd;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      try {
        if (document.execCommand("copy")) showCopied();
      } catch {
        // Ignore clipboard failure in locked-down contexts.
      } finally {
        document.body.removeChild(area);
      }
    }
  }

  function loadScriptPreview(scriptPath) {
    var request = ++state.previewRequest;
    var titleEl = document.getElementById("script-preview-title");
    var codeEl = document.getElementById("script-preview-code");
    if (titleEl) titleEl.textContent = scriptPath;
    if (!codeEl) return;

    if (state.scriptCache[scriptPath]) {
      codeEl.textContent = state.scriptCache[scriptPath];
      return;
    }
    codeEl.textContent = "Loading " + scriptPath + " ...";
    fetch(scriptPath, { headers: { Accept: "text/plain" } })
      .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.text();
      })
      .then(function (text) {
        if (request !== state.previewRequest) return;
        state.scriptCache[scriptPath] = text;
        codeEl.textContent = text;
      })
      .catch(function () {
        if (request !== state.previewRequest) return;
        codeEl.textContent =
          "Unable to preview inline. Open " + scriptPath + " directly.";
      });
  }

  function hydrateLatestRelease() {
    fetch("/latest.json", { headers: { Accept: "application/json" } })
      .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .then(function (data) {
        if (!data || typeof data.tag !== "string") return;
        state.tag = data.tag;
        state.version = data.version || data.tag.replace(/^v/, "");

        var pillVer = document.getElementById("release-pill-version");
        var primaryVer = document.getElementById("primary-download-ver");
        var matrixVer = document.getElementById("matrix-version");
        var notesLink = document.getElementById("hero-release-notes-link");
        var fpEl = document.getElementById("ledger-key-fp");

        if (pillVer) pillVer.textContent = state.tag;
        if (primaryVer) primaryVer.textContent = state.tag;
        if (matrixVer) matrixVer.textContent = state.tag;
        if (notesLink && typeof data.release_url === "string") {
          notesLink.setAttribute("href", data.release_url);
        }
        if (fpEl && typeof data.public_key_sha256 === "string") {
          fpEl.textContent = data.public_key_sha256;
        }

        var midDot = " \u00b7 ";

        function setMeta(id, prefix, urlValue, sizeValue) {
          var el = document.getElementById(id);
          if (!el || typeof urlValue !== "string" || !urlValue) return;
          var sizeStr = formatBytes(sizeValue);
          el.textContent = sizeStr ? prefix + midDot + sizeStr : prefix;
        }

        setMeta(
          "meta-macos-dmg",
          state.tag + midDot + "DMG",
          data.direct_macos_dmg_url,
          data.direct_macos_dmg_size,
        );
        setMeta(
          "meta-macos-tar",
          "install.sh",
          data.macos_aarch64_url,
          data.macos_aarch64_size,
        );
        setMeta(
          "meta-win-setup",
          "NSIS",
          data.direct_windows_setup_url,
          data.direct_windows_setup_size,
        );
        setMeta(
          "meta-win-portable",
          "No UAC",
          data.windows_x86_64_url,
          data.windows_x86_64_size,
        );
        setMeta(
          "meta-linux-tar",
          "x86_64",
          data.linux_x86_64_url,
          data.linux_x86_64_size,
        );
        setMeta(
          "meta-android-apk",
          state.tag + midDot + "arm64",
          data.direct_android_apk_url,
          data.direct_android_apk_size,
        );
      })
      .catch(function () {
        // Keep static defaults cleanly if offline or metadata fetch fails.
      });
  }

  function bindEvents() {
    document.querySelectorAll("[data-lang-btn]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        applyLanguage(btn.getAttribute("data-lang-btn"));
      });
    });

    var themeBtn = document.getElementById("theme-toggle");
    if (themeBtn) {
      themeBtn.addEventListener("click", function () {
        applyTheme(state.theme === "dark" ? "light" : "dark");
      });
    }

    document.querySelectorAll("[data-os-tab]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        applyOsTab(btn.getAttribute("data-os-tab"));
      });
    });

    var copyBtn = document.getElementById("copy-cmd-btn");
    if (copyBtn) {
      copyBtn.addEventListener("click", copyInstallCommand);
    }

    var previewBtn = document.getElementById("preview-script-btn");
    var closeBtn = document.getElementById("close-preview-btn");
    var drawer = document.getElementById("script-preview-drawer");
    if (previewBtn && drawer) {
      previewBtn.addEventListener("click", function () {
        var willOpen = drawer.hidden;
        drawer.hidden = !willOpen;
        previewBtn.setAttribute("aria-expanded", willOpen ? "true" : "false");
        if (willOpen) {
          loadScriptPreview(INSTALL_COMMANDS[state.osTab].scriptPath);
        }
      });
    }
    if (closeBtn && drawer && previewBtn) {
      closeBtn.addEventListener("click", function () {
        drawer.hidden = true;
        previewBtn.setAttribute("aria-expanded", "false");
      });
    }

    document.querySelectorAll("[data-showcase]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        applyShowcase(btn.getAttribute("data-showcase"));
      });
    });

    document.querySelectorAll("[data-bench-tab]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var selected = btn.getAttribute("data-bench-tab");
        document.querySelectorAll("[data-bench-tab]").forEach(function (other) {
          var active = other.getAttribute("data-bench-tab") === selected;
          other.classList.toggle("is-active", active);
          other.setAttribute("aria-selected", active ? "true" : "false");
        });
        var tiersPanel = document.getElementById("bench-panel-tiers");
        var qwen4Panel = document.getElementById("bench-panel-qwen4");
        if (tiersPanel) tiersPanel.hidden = selected !== "tiers";
        if (qwen4Panel) qwen4Panel.hidden = selected !== "qwen4";
      });
    });
  }

  function init() {
    state.detectedPlatform = detectPlatform();
    state.osTab = state.detectedPlatform === "windows" ? "windows" : "unix";
    applyTheme(detectInitialTheme());
    applyLanguage(detectInitialLang());
    bindEvents();
    hydrateLatestRelease();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
