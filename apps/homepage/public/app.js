/* global window, document, navigator, fetch, localStorage, URLSearchParams, setTimeout, clearTimeout */
"use strict";

(function () {
  var I18N = {
    en: {
      pageTitle: "LingerX \u2014 Your private AI team, on your computer",
      skipToMain: "Skip to main content",
      navOverview: "Overview",
      navRoomDemo: "Room Demo",
      navFeatures: "Features",
      navDownloads: "Downloads",
      navFaq: "FAQ",
      navDocs: "Docs",
      ariaBrandHome: "LingerX Home",
      ariaGithubRepo: "LingerX on GitHub",
      ariaLanguage: "Language",
      ariaPrimaryNav: "Primary navigation",
      ariaMenuToggle: "Toggle navigation menu",
      ariaShowcaseSection: "Product showcase",
      ariaShowcaseTabs: "Product views",
      ariaBenchTabs: "Benchmark view",
      ariaInstallTabs: "Installer platform",
      ariaCopyCmd: "Copy install command",
      ariaSceneControls: "Hero landscape scene",
      ariaPrevScene: "Previous landscape",
      ariaNextScene: "Next landscape",
      ariaExplore: "Scroll to room collaboration demo",
      ariaBackTop: "Back to top",
      langZhLabel: "\u4e2d\u6587",
      latestFallback: "Latest",
      heroBadgeSuffix: "Ed25519 Signed Desktop Release",
      heroHeadline: "Your private AI team, on your computer.",
      heroSubtitle:
        "Run local models on your own machine. Give your agents shared memory, a room to collaborate, and one-tap approval from your phone.",
      primaryCtaMobile: "Get the Mobile App",
      primaryCtaChoose: "Choose a package",
      primaryCtaMac: "Download for macOS (Apple Silicon)",
      primaryCtaWin: "Download for Windows (x64)",
      primaryCtaLinux: "Download for Linux (x86_64)",
      secondaryCta: "One-line install",
      heroDemoCta: "Watch demo",
      releaseNotesLink: "Release notes",
      sceneLake: "Lake",
      sceneDunes: "Dunes",
      sceneValley: "Valley",
      sceneLakeFull: "Blue hour at the lake",
      sceneDunesFull: "Dunes at dusk",
      sceneValleyFull: "The valley at dawn",
      soundLabel: "Ambient sound",
      soundOnLabel: "Ambient sound on",
      roomKicker: "LingerX in action",
      roomHeading: "One request.\nA team at work.",
      roomTab1Short: "Teamwork",
      roomTab2Short: "Memory",
      roomTab3Short: "Mobile",
      roomStep1Title: "Work together in a Room",
      roomStep1Body:
        "Bring agents with different skills into one conversation. They divide the work and follow each other\u2019s progress.",
      roomStep2Title: "Carry context forward",
      roomStep2Body:
        "Keep decisions and preferences in a shared Wiki. Check the sources, correct a detail, or ask your agents to forget it.",
      roomStep3Title: "Review from your phone",
      roomStep3Body:
        "Pair the Mobile App with your computer. Stay in the conversation and handle approval requests while your agents run back at your desk.",
      roomWindowTitle: "Monday briefing",
      roomPlay: "Play demo",
      roomPause: "Pause demo",
      roomExampleAria: "Interactive room collaboration demo",
      roomAuthorYou: "You",
      roomAuthorAnalyst: "Research Analyst",
      roomAuthorWriter: "Editor",
      roomAuthorWiki: "Shared Wiki",
      roomMsgTask:
        "Put together a one-page brief for Monday\u2019s launch review.",
      roomMsgResearch:
        "I\u2019ll check the trial numbers against last week\u2019s report.",
      roomMsgWriter:
        "I\u2019ll pull the open decisions from our meeting notes.",
      roomMsgRecall: "Use the format we agreed on last time.",
      roomMsgFound:
        "I found it in our launch notes. Decisions first, then the numbers. One page, no appendix.",
      roomMsgWikiSource: "Launch review \u00b7 Meeting notes",
      roomMsgResult: "The brief is ready. Should I send it to the launch team?",
      roomMsgFile: "Monday launch brief.pdf",
      roomMsgApproval:
        "Please hold it. I\u2019ll check the numbers on my phone first.",
      roomMsgApproveReply: "Saved as a draft. Nothing has been sent.",
      showcaseEyebrow: "Inside the workspace",
      showcaseTitle: "Real desktop views, built for local autonomy.",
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
        "Desktop apps, browser actions, and shell commands stay on your own machine behind rule-based and model approval guardrails.",
      showcaseCapVoice:
        "Live speaker-by-speaker meeting transcripts, mid-call questions, and automatic handoff of action items into Another Me and your Wiki.",
      showcaseAltAgents:
        "LingerX multi-agent room collaborating across desktop apps and signed-in Chrome.",
      showcaseAltAutopilot:
        "LingerX Model Autopilot matching hardware tiers to local models.",
      showcaseAltWiki:
        "LingerX plaintext Markdown memory wiki graph and structured entity pages.",
      showcaseAltComputer:
        "LingerX privacy airlock architecture with local approval guardrails.",
      showcaseAltVoice:
        "LingerX live voice meeting transcription and automatic follow-up handoff.",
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
        "Agents drive your real desktop apps, terminal, and signed-in Chrome without uploading credentials to a cloud sandbox. Every state-changing action passes rule-based and model guardrails with one-tap approval.",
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
      benchHw8gCap: "8 GB NVIDIA VRAM cap (CUDA 13)",
      benchHw5060: "Laptop RTX 5060 8 GB (Windows)",
      benchQuant5060: "UD-IQ2_XS \u00b7 BasinKV (6.1 GiB peak)",
      benchPass: "PASS",
      benchPass5of5: "5/5 PASS",
      benchFootnoteTiers:
        "Source: LingerX README hardware tiers (64K+ context). Full methodology at",
      benchFootnoteQwen4:
        "PolyStrata v0.2.20-poly.10 with Qwen4-35B-A3B native vision & zero-thinking mode. Install directly in Settings \u203a Models.",
      downloadsEyebrow: "Install & direct packages",
      downloadsTitle: "Get LingerX",
      latestVerifiedLabel: "Verified release:",
      previewScriptBtn: "Preview script",
      viewScriptLinkUnix: "View install.sh",
      viewScriptLinkWin: "View install.ps1",
      copyBtn: "Copy",
      copiedBtn: "Copied",
      closeBtn: "Close",
      previewLoadingInitial: "Loading...",
      previewLoadingPath: "Loading {path} ...",
      previewErrorPath: "Unable to preview inline. Open {path} directly.",
      installNoteUnix:
        "Zero sudo \u00b7 Mandatory SHA-256 verification \u00b7 Preserves ~/.lingerx on upgrade",
      installNoteWin:
        "No UAC prompt \u00b7 Mandatory SHA-256 verification \u00b7 Registers lingerx CLI & Start Menu",
      detectedMac: "Detected: macOS",
      detectedWin: "Detected: Windows",
      detectedLinux: "Detected: Linux",
      dryRunLabel: "Dry-run preview",
      dlMacDesc:
        "macOS 14.0+ on M1\u2013M5. Intel Macs can run via Docker Compose.",
      dlMacDmg: "Disk Image (.dmg)",
      dlMacTar: "App Archive (.app.tar.gz)",
      dlWinDesc:
        "Windows 10 & 11 (x64). Includes bundled shell tools \u2014 no WSL required.",
      dlWinSetup: "Installer (setup.exe)",
      dlWinPortable: "Portable Archive (.zip)",
      dlLinuxDesc:
        "Ubuntu 22.04+, Debian 12+, Fedora & Arch (glibc 2.35+). Zero-sudo desktop integration.",
      dlLinuxTar: "Desktop Archive (.tar.gz)",
      dlDocker: "Docker Compose (Self-Host)",
      dlMetaDocs: "docs",
      dlMobileTitle: "Mobile",
      dlMobileDesc:
        "Pairs over Wi-Fi or encrypted Relay for chat, approvals, and live voice.",
      dlAndroidApk: "Android Package (.apk)",
      dlIosTestflight: "iOS TestFlight Beta",
      securityEyebrow: "Verifiable supply chain",
      securityTitle: "Signed manifests. Fail-closed installs.",
      trust1Title: "Edge Ed25519 signature verification",
      trust1Body:
        "Before serving /latest.json or redirecting downloads, our edge worker verifies manifest.json.sig with Ed25519 against LingerX\u2019s pinned release key. Tampered payloads fail closed.",
      trust2Title: "Mandatory SHA-256 & path safety",
      trust2Body:
        "Both install.sh and install.ps1 check the archive SHA-256 digest and reject unsafe paths before extracting, then swap atomically without touching ~/.lingerx data.",
      trust3Title: "Dry-run inspection & HTTPS mirrors",
      trust3Body:
        "Set LINGERX_DRY_RUN=1 to preview version, URL, size, SHA-256, and destination with zero writes. Optional LINGERX_MIRROR_URL strictly requires HTTPS.",
      ledgerTitle: "Ed25519 Release Verification",
      ledgerFailClosed: "Fail-Closed",
      ledgerPubKey: "Pinned Ed25519 Public Key (SPKI)",
      ledgerFingerprint: "Key Fingerprint (SHA-256)",
      ledgerDryRun: "Preview before installing",
      faqEyebrow: "Questions",
      faqTitle: "Frequently asked questions",
      faqSubtitle:
        "Clear answers on local models, privacy, supported devices, and verifiable releases.",
      faq1Q: "Do I need a cloud account or pay token fees?",
      faq1A:
        "No. You can run supported local models directly on your own computer with zero token fees; only the initial model download needs an internet connection. You can also connect an existing cloud provider or coding assistant whenever you choose.",
      faq2Q: "What stays on my computer?",
      faq2A:
        "With local inference, your model, conversations, and plaintext Markdown Memory Wiki stay on your disk. Every write or external action passes approval guardrails. Cloud models, web search, and connected apps only receive data when you explicitly enable them.",
      faq3Q: "Which computers and phones can I use?",
      faq3A:
        "Desktop runs on Apple Silicon Macs (M1\u2013M5), Windows x64, and Linux x64. For phones, install the Android arm64 package or join iOS TestFlight and scan the pairing code in Desktop. Keep your computer running while away.",
      faq4Q: "How is every install verified before touching my machine?",
      faq4A:
        "Our release endpoint verifies manifest.json.sig with Ed25519 before serving /latest.json or download redirects. Both install.sh and install.ps1 verify SHA-256 checksums, support zero-write LINGERX_DRY_RUN=1 inspection, and preserve ~/.lingerx across upgrades.",
      faq5Q: "Can I inspect the source or host it myself?",
      faq5A:
        "Yes. LingerX is open-source \u2014 you can read the code, license, and Docker Compose self-hosting guide in our public repository.",
      faqGuideLink: "Self-hosting guide",
      footerDocs: "Documentation",
      footerSecurity: "Security Policy",
      footerLicense: "License",
      footerUpstream: "Upstream Linger",
      footerLegal:
        "LingerX is licensed under the Linger Open Source License (Modified Apache 2.0), based on upstream Linger (\u00a9 2026 SIMPLEX AI TECHNOLOGIES PTE. LTD.). Geist font licensed under SIL OFL 1.1.",
    },
    zh: {
      pageTitle:
        "LingerX \u2014 \u4f4f\u5728\u4f60\u7535\u8111\u91cc\u7684\u79c1\u4eba AI \u56e2\u961f",
      skipToMain: "\u8df3\u5230\u4e3b\u8981\u5185\u5bb9",
      navOverview: "\u6982\u89c8",
      navRoomDemo: "\u534f\u4f5c\u6f14\u793a",
      navFeatures: "\u6838\u5fc3\u80fd\u529b",
      navDownloads: "\u5b89\u88c5\u4e0b\u8f7d",
      navFaq: "\u5e38\u89c1\u95ee\u9898",
      navDocs: "\u6587\u6863",
      ariaBrandHome: "LingerX \u9996\u9875",
      ariaGithubRepo: "LingerX GitHub \u4ed3\u5e93",
      ariaLanguage: "\u8bed\u8a00\u5207\u6362",
      ariaPrimaryNav: "\u4e3b\u5bfc\u822a",
      ariaMenuToggle: "\u5c55\u5f00\u6216\u6536\u8d77\u83dc\u5355",
      ariaShowcaseSection: "\u4ea7\u54c1\u754c\u9762\u5c55\u793a",
      ariaShowcaseTabs: "\u4ea7\u54c1\u89c6\u56fe\u5207\u6362",
      ariaBenchTabs: "\u57fa\u51c6\u6d4b\u8bd5\u89c6\u56fe",
      ariaInstallTabs: "\u9009\u62e9\u5b89\u88c5\u5e73\u53f0",
      ariaCopyCmd: "\u590d\u5236\u5b89\u88c5\u547d\u4ee4",
      ariaSceneControls: "\u5207\u6362\u80cc\u666f\u98ce\u666f",
      ariaPrevScene: "\u4e0a\u4e00\u5e45\u98ce\u666f",
      ariaNextScene: "\u4e0b\u4e00\u5e45\u98ce\u666f",
      ariaExplore:
        "\u5411\u4e0b\u67e5\u770b\u623f\u95f4\u534f\u4f5c\u6f14\u793a",
      ariaBackTop: "\u56de\u5230\u9876\u90e8",
      langZhLabel: "\u4e2d\u6587",
      latestFallback: "\u6700\u65b0\u7248",
      heroBadgeSuffix: "Ed25519 \u7b7e\u540d\u684c\u9762\u6b63\u5f0f\u7248",
      heroHeadline:
        "\u4f4f\u5728\u4f60\u7535\u8111\u91cc\u7684\u79c1\u4eba AI \u56e2\u961f\u3002",
      heroSubtitle:
        "\u672c\u5730\u8fd0\u884c\u5927\u6a21\u578b\uff0c\u8ba9\u591a\u4e2a\u52a9\u624b\u5728\u540c\u4e00\u4e2a\u623f\u95f4\u5171\u4eab\u8bb0\u5fc6\u3001\u5206\u5de5\u8c03\u7814\u4e0e\u5199\u4f5c\uff0c\u79bb\u5f00\u7535\u8111\u4e5f\u80fd\u7528\u624b\u673a\u968f\u65f6\u5ba1\u6279\u3002",
      primaryCtaMobile: "\u83b7\u53d6\u79fb\u52a8\u7aef\u4f34\u4fa3",
      primaryCtaChoose: "\u9009\u62e9\u5b89\u88c5\u5305",
      primaryCtaMac: "\u4e0b\u8f7d macOS \u7248 (Apple Silicon)",
      primaryCtaWin: "\u4e0b\u8f7d Windows \u5b89\u88c5\u5305 (x64)",
      primaryCtaLinux: "\u4e0b\u8f7d Linux \u684c\u9762\u7248 (x86_64)",
      secondaryCta: "\u4e00\u6761\u547d\u4ee4\u5b89\u88c5",
      heroDemoCta: "\u89c2\u770b\u6f14\u793a",
      releaseNotesLink: "\u66f4\u65b0\u65e5\u5fd7",
      sceneLake: "\u84dd\u8c03\u6e56\u7554",
      sceneDunes: "\u66ae\u8272\u6c99\u4e18",
      sceneValley: "\u6668\u96fe\u5c71\u8c37",
      sceneLakeFull: "\u84dd\u8c03\u6e56\u7554",
      sceneDunesFull: "\u66ae\u8272\u6c99\u4e18",
      sceneValleyFull: "\u6668\u96fe\u5c71\u8c37",
      soundLabel: "\u73af\u5883\u97f3",
      soundOnLabel: "\u73af\u5883\u97f3\u5f00\u542f",
      roomKicker: "\u591a\u52a9\u624b\u534f\u4f5c\u623f\u95f4",
      roomHeading:
        "\u4ece\u4e00\u53e5\u8bdd\uff0c\n\u5230\u4e00\u9875\u7b80\u62a5\u3002",
      roomTab1Short: "\u534f\u4f5c",
      roomTab2Short: "\u8bb0\u5fc6",
      roomTab3Short: "\u624b\u673a\u7aef",
      roomStep1Title: "\u5728\u540c\u4e00\u4e2a\u623f\u95f4\u91cc\u5206\u5de5",
      roomStep1Body:
        "\u628a\u64c5\u957f\u4e0d\u540c\u5de5\u4f5c\u7684\u52a9\u624b\u62c9\u8fdb\u4e00\u6b21\u5bf9\u8bdd\u3002\u5b83\u4eec\u5404\u81ea\u9886\u4efb\u52a1\uff0c\u4e5f\u80fd\u5b9e\u65f6\u770b\u5230\u5f7c\u6b64\u7684\u8fdb\u5c55\u3002",
      roomStep2Title:
        "\u4e0a\u6b21\u6572\u5b9a\u7684\uff0c\u8fd9\u6b21\u63a5\u7740\u7528",
      roomStep2Body:
        "\u628a\u51b3\u5b9a\u548c\u504f\u597d\u7559\u5728\u5171\u4eab Wiki\u3002\u4f60\u53ef\u4ee5\u56de\u770b\u6765\u6e90\u3001\u7ea0\u6b63\u7ec6\u8282\uff0c\u4e5f\u80fd\u968f\u65f6\u8ba9\u52a9\u624b\u5fd8\u6389\u67d0\u6761\u8bb0\u5fc6\u3002",
      roomStep3Title:
        "\u79bb\u5f00\u7535\u8111\uff0c\u4e5f\u80fd\u968f\u65f6\u63a5\u624b",
      roomStep3Body:
        "\u624b\u673a\u7aef\u4e0e\u7535\u8111\u914d\u5bf9\u540e\uff0c\u52a9\u624b\u7ee7\u7eed\u5728\u672c\u5730\u7535\u8111\u5de5\u4f5c\u3002\u4f60\u53ef\u4ee5\u968f\u65f6\u5728\u624b\u673a\u4e0a\u8ddf\u8fdb\u5bf9\u8bdd\u3001\u5904\u7406\u5ba1\u6279\u3002",
      roomWindowTitle: "\u5468\u4e00\u4f8b\u4f1a\u7b80\u62a5",
      roomPlay: "\u64ad\u653e\u6f14\u793a",
      roomPause: "\u6682\u505c\u6f14\u793a",
      roomExampleAria: "\u591a\u52a9\u624b\u623f\u95f4\u4ea4\u4e92\u6f14\u793a",
      roomAuthorYou: "\u4f60",
      roomAuthorAnalyst: "\u7814\u7a76\u5206\u6790\u5458",
      roomAuthorWriter: "\u7f16\u8f91",
      roomAuthorWiki: "\u5171\u4eab Wiki",
      roomMsgTask:
        "\u4e0b\u5468\u4e00\u8981\u5f00\u65b0\u54c1\u590d\u76d8\u4f1a\uff0c\u5e2e\u6211\u505a\u4e00\u9875\u7b80\u62a5\u3002",
      roomMsgResearch:
        "\u6211\u6765\u6838\u5bf9\u8bd5\u7528\u6570\u636e\uff0c\u548c\u4e0a\u5468\u7684\u62a5\u544a\u505a\u4e2a\u5bf9\u6bd4\u3002",
      roomMsgWriter:
        "\u6211\u4ece\u4f1a\u8bae\u7eaa\u8981\u91cc\u6574\u7406\u8fd8\u9700\u8981\u62cd\u677f\u7684\u4e8b\u3002",
      roomMsgRecall:
        "\u683c\u5f0f\u5c31\u6309\u4e0a\u6b21\u5546\u91cf\u7684\u6765\u3002",
      roomMsgFound:
        "\u627e\u5230\u4e86\u3002\u4e0a\u6b21\u590d\u76d8\u5b9a\u7684\u662f\u5148\u8bf4\u9700\u8981\u62cd\u677f\u7684\u4e8b\uff0c\u518d\u5217\u6570\u636e\u3002\u53ea\u5199\u4e00\u9875\uff0c\u4e0d\u52a0\u9644\u5f55\u3002",
      roomMsgWikiSource:
        "\u65b0\u54c1\u590d\u76d8 \u00b7 \u4f1a\u8bae\u7eaa\u8981",
      roomMsgResult:
        "\u7b80\u62a5\u505a\u597d\u4e86\u3002\u73b0\u5728\u53d1\u7ed9\u53d1\u5e03\u56e2\u961f\u5417\uff1f",
      roomMsgFile: "\u5468\u4e00\u65b0\u54c1\u590d\u76d8\u7b80\u62a5.pdf",
      roomMsgApproval:
        "\u5148\u522b\u53d1\uff0c\u6211\u5728\u624b\u673a\u4e0a\u518d\u770b\u4e00\u904d\u6570\u636e\u3002",
      roomMsgApproveReply:
        "\u5df2\u5b58\u4e3a\u8349\u7a3f\uff0c\u8fd8\u6ca1\u6709\u53d1\u51fa\u3002",
      showcaseEyebrow: "\u771f\u5b9e\u684c\u9762\u754c\u9762",
      showcaseTitle:
        "\u6bcf\u4e00\u5c4f\u90fd\u5728\u4f60\u7684\u672c\u673a\u8fd0\u884c\u3002",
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
        "\u6240\u6709\u684c\u9762\u3001\u6d4f\u89c8\u5668\u4e0e\u547d\u4ee4\u884c\u64cd\u4f5c\u90fd\u5728\u672c\u673a\u5b8c\u6210\uff0c\u4e0d\u5411\u4e91\u7aef\u6c99\u7bb1\u4e0a\u4f20\u8d26\u53f7\u51ed\u636e\uff1b\u6bcf\u6b21\u9ad8\u98ce\u9669\u5199\u64cd\u4f5c\u5747\u7ecf\u8fc7\u89c4\u5219\u4e0e\u6a21\u578b\u53cc\u91cd\u62a4\u680f\u5ba1\u6279\u3002",
      showcaseCapVoice:
        "\u5b9e\u65f6\u8f6c\u5199\u4f1a\u8bae\u5185\u5bb9\u3001\u4f1a\u4e2d\u968f\u65f6\u63d0\u95ee\uff0c\u7ed3\u675f\u540e\u81ea\u52a8\u628a\u5f85\u529e\u4e0e\u7eaa\u8981\u4ea4\u63a5\u7ed9 Another Me \u5e76\u6c89\u6dc0\u81f3\u4e2a\u4eba Wiki\u3002",
      showcaseAltAgents:
        "LingerX \u591a\u52a9\u624b\u623f\u95f4\u5728\u684c\u9762\u5e94\u7528\u4e0e\u5df2\u767b\u5f55 Chrome \u4e2d\u534f\u540c\u5de5\u4f5c\u7684\u754c\u9762\u3002",
      showcaseAltAutopilot:
        "LingerX \u6a21\u578b\u81ea\u52a8\u9a7e\u9a76\u6839\u636e\u786c\u4ef6\u6863\u4f4d\u5339\u914d\u672c\u5730\u6a21\u578b\u7684\u754c\u9762\u3002",
      showcaseAltWiki:
        "LingerX \u660e\u6587 Markdown \u8bb0\u5fc6 Wiki \u56fe\u8c31\u4e0e\u7ed3\u6784\u5316\u8bcd\u6761\u9875\u9762\u3002",
      showcaseAltComputer:
        "LingerX \u9690\u79c1\u6c14\u95f8\u67b6\u6784\u4e0e\u672c\u5730\u5ba1\u6279\u62a4\u680f\u754c\u9762\u3002",
      showcaseAltVoice:
        "LingerX \u5b9e\u65f6\u8bed\u97f3\u4f1a\u8bae\u8f6c\u5199\u4e0e\u81ea\u52a8\u5f85\u529e\u4ea4\u63a5\u754c\u9762\u3002",
      featuresEyebrow: "\u4e3a\u672c\u5730\u81ea\u4e3b\u800c\u9020",
      featuresTitle:
        "\u4e00\u4e2a\u684c\u9762\u5e94\u7528\uff0c\u6574\u5957\u672c\u5730 AI \u5de5\u4f5c\u53f0\u3002",
      pillar1Tag: "PolyStrata + BasinKV",
      pillar1Title:
        "\u6d88\u8d39\u7ea7\u786c\u4ef6\u8dd1\u51fa Claude \u7ea7\u672c\u5730\u6a21\u578b",
      pillar1Body:
        "PolyStrata \u5c06\u9ad8\u9891 MoE \u4e13\u5bb6\u9a7b\u7559\u663e\u5b58\u3001\u51b7\u4e13\u5bb6\u653e\u5165\u5185\u5b58\uff0c\u5728 12 GB \u663e\u5361\u5373\u53ef\u6d41\u7545\u8fd0\u884c 125B \u6a21\u578b\uff1bBasinKV \u7a00\u758f\u5378\u8f7d\u8ba9 Qwen4-35B-A3B \u5728\u65e5\u5e38\u663e\u5b58\u5185\u8dd1\u901a 128K\u2013256K \u957f\u4e0a\u4e0b\u6587\uff0c\u5f7b\u5e95\u544a\u522b\u4e91\u7aef Token \u8d26\u5355\u3002",
      pillar2Tag: "LoCoMo 95%",
      pillar2Title:
        "\u591a\u52a9\u624b\u623f\u95f4\u4e0e\u660e\u6587\u8bb0\u5fc6 Wiki",
      pillar2Body:
        "\u544a\u8bc9\u4e00\u4e2a\u52a9\u624b\uff0c\u6240\u6709\u52a9\u624b\u90fd\u80fd\u5171\u4eab\u4e0a\u4e0b\u6587\u3002Another Me \u6bcf\u665a\u628a\u90ae\u4ef6\u3001\u804a\u5929\u4e0e\u4f1a\u8bae\u63d0\u70bc\u4e3a\u78c1\u76d8\u4e0a\u6e05\u6670\u53ef\u8bfb\u7684 Markdown Wiki\uff0c\u5e76\u7531\u7edf\u4e00 team.md \u8ba1\u5212\u534f\u8c03\u591a\u4f4d\u4e13\u5bb6\u5e76\u884c\u534f\u4f5c\u3002",
      pillar3Tag: "\u53cc\u91cd\u62a4\u680f\u5ba1\u6279",
      pillar3Title:
        "\u9690\u79c1\u6c14\u95f8\u4e0e\u5b8c\u5168\u79bb\u7ebf\u6267\u884c",
      pillar3Body:
        "\u52a9\u624b\u76f4\u63a5\u9a71\u52a8\u4f60\u7684\u771f\u5b9e\u5e94\u7528\u3001\u7ec8\u7aef\u4e0e\u5df2\u767b\u5f55\u7684 Chrome\uff0c\u65e0\u9700\u628a\u5bc6\u7801\u548c\u672c\u5730\u6587\u4ef6\u4ea4\u5230\u4e91\u7aef\u6c99\u7bb1\u3002\u6bcf\u6b21\u9ad8\u98ce\u9669\u64cd\u4f5c\u90fd\u4f1a\u89e6\u53d1\u89c4\u5219 + \u6a21\u578b\u53cc\u91cd\u62a4\u680f\uff0c\u4e00\u952e\u786e\u8ba4\u540e\u624d\u6267\u884c\u3002",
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
      benchHw8gCap: "8 GB NVIDIA \u663e\u5b58\u4e0a\u9650 (CUDA 13)",
      benchHw5060: "\u7b14\u8bb0\u672c RTX 5060 8 GB (Windows)",
      benchQuant5060: "UD-IQ2_XS \u00b7 BasinKV (\u5cf0\u503c 6.1 GiB)",
      benchPass: "\u901a\u8fc7",
      benchPass5of5: "5/5 \u901a\u8fc7",
      benchFootnoteTiers:
        "\u6570\u636e\u6765\u6e90\uff1aLingerX README \u5b9e\u6d4b\u786c\u4ef6\u6863\u4f4d\u8868\uff08\u5747\u4fdd\u6301 64K+ \u4e0a\u4e0b\u6587\uff09\uff0c\u5b8c\u6574\u8bc4\u6d4b\u65b9\u6cd5\u89c1",
      benchFootnoteQwen4:
        "\u57fa\u4e8e PolyStrata v0.2.20-poly.10\uff0c\u652f\u6301 Qwen4-35B-A3B \u539f\u751f\u89c6\u89c9\u4e0e\u96f6\u601d\u8003\u6a21\u5f0f\uff0c\u53ef\u5728\u300c\u8bbe\u7f6e \u203a \u6a21\u578b\u300d\u4e00\u952e\u5b89\u88c5\u3002",
      downloadsEyebrow:
        "\u4e00\u6761\u547d\u4ee4\u5b89\u88c5\u4e0e\u76f4\u8fde\u5305",
      downloadsTitle: "\u83b7\u53d6 LingerX",
      latestVerifiedLabel: "\u5df2\u9a8c\u7b7e\u7248\u672c\uff1a",
      previewScriptBtn: "\u9884\u89c8\u811a\u672c",
      viewScriptLinkUnix: "\u67e5\u770b install.sh",
      viewScriptLinkWin: "\u67e5\u770b install.ps1",
      copyBtn: "\u590d\u5236",
      copiedBtn: "\u5df2\u590d\u5236",
      closeBtn: "\u6536\u8d77",
      previewLoadingInitial: "\u52a0\u8f7d\u4e2d...",
      previewLoadingPath: "\u6b63\u5728\u52a0\u8f7d {path} ...",
      previewErrorPath:
        "\u65e0\u6cd5\u5728\u9875\u9762\u5185\u9884\u89c8\uff0c\u8bf7\u76f4\u63a5\u6253\u5f00 {path}\u3002",
      installNoteUnix:
        "\u65e0\u9700 sudo \u00b7 \u5f3a\u5236 SHA-256 \u6821\u9a8c \u00b7 \u5347\u7ea7\u4fdd\u7559 ~/.lingerx \u7528\u6237\u6570\u636e",
      installNoteWin:
        "\u65e0\u9700 UAC \u63d0\u6743 \u00b7 \u5f3a\u5236 SHA-256 \u6821\u9a8c \u00b7 \u81ea\u52a8\u6ce8\u518c lingerx \u547d\u4ee4\u4e0e\u5f00\u59cb\u83dc\u5355",
      detectedMac: "\u5df2\u8bc6\u522b\uff1amacOS",
      detectedWin: "\u5df2\u8bc6\u522b\uff1aWindows",
      detectedLinux: "\u5df2\u8bc6\u522b\uff1aLinux",
      dryRunLabel: "\u96f6\u5199\u5165\u9884\u89c8",
      dlMacDesc:
        "\u652f\u6301 macOS 14.0+ Apple Silicon\uff08M1\u2013M5\uff09\u3002Intel Mac \u53ef\u901a\u8fc7 Docker Compose \u8fd0\u884c\u3002",
      dlMacDmg: "\u78c1\u76d8\u955c\u50cf (.dmg)",
      dlMacTar: "\u5e94\u7528\u5f52\u6863 (.app.tar.gz)",
      dlWinDesc:
        "\u652f\u6301 Windows 10 / 11 (x64)\uff0c\u5185\u7f6e\u4fbf\u643a\u547d\u4ee4\u884c\u5de5\u5177\uff0c\u65e0\u9700\u914d\u7f6e WSL\u3002",
      dlWinSetup: "\u6807\u51c6\u5b89\u88c5\u7a0b\u5e8f (setup.exe)",
      dlWinPortable: "\u514d UAC \u4fbf\u643a\u5f52\u6863 (.zip)",
      dlLinuxDesc:
        "\u652f\u6301 Ubuntu 22.04+\u3001Debian 12+\u3001Fedora \u4e0e Arch\uff08glibc 2.35+\uff09\uff0c\u514d sudo \u684c\u9762\u96c6\u6210\u3002",
      dlLinuxTar: "\u684c\u9762\u5f52\u6863 (.tar.gz)",
      dlDocker: "Docker Compose \u81ea\u6258\u7ba1\u6307\u5357",
      dlMetaDocs: "\u6587\u6863",
      dlMobileTitle: "\u79fb\u52a8\u7aef\u4f34\u4fa3",
      dlMobileDesc:
        "\u76f4\u8fde\u672c\u673a\u6216\u7ecf\u7aef\u5230\u7aef\u52a0\u5bc6 Relay\uff0c\u968f\u65f6\u6536\u53d1\u6d88\u606f\u3001\u4e00\u952e\u5ba1\u6279\u4e0e\u8bed\u97f3\u901a\u8bdd\u3002",
      dlAndroidApk: "Android \u5b89\u88c5\u5305 (.apk)",
      dlIosTestflight: "iOS TestFlight \u516c\u6d4b",
      securityEyebrow: "\u7aef\u5230\u7aef\u53ef\u9a8c\u8bc1\u4f9b\u5e94\u94fe",
      securityTitle:
        "\u7b7e\u540d\u6e05\u5355\u9a8c\u7b7e\uff0c\u5931\u8d25\u5373\u62d2\u7edd\u5b89\u88c5\u3002",
      trust1Title: "\u8fb9\u7f18\u8282\u70b9\u5f3a\u5236 Ed25519 \u9a8c\u7b7e",
      trust1Body:
        "\u5728\u8fd4\u56de /latest.json \u6216\u4e0b\u8f7d\u8df3\u8f6c\u524d\uff0c\u8fb9\u7f18\u670d\u52a1\u4f1a\u4f7f\u7528 Ed25519 \u5bf9 manifest.json.sig \u9010\u5b57\u8282\u9a8c\u7b7e\uff1b\u9a8c\u7b7e\u4e0d\u901a\u8fc7\u7acb\u5373\u62e6\u622a\uff0c\u7edd\u4e0d\u8fd4\u56de\u7be1\u6539\u6e05\u5355\u3002",
      trust2Title:
        "\u5f3a\u5236 SHA-256 \u4e0e\u8def\u5f84\u5b89\u5168\u9632\u62a4",
      trust2Body:
        "install.sh \u4e0e install.ps1 \u5728\u89e3\u538b\u524d\u5f3a\u5236\u6821\u9a8c\u5f52\u6863 SHA-256 \u54c8\u5e0c\u5e76\u62e6\u622a\u5f02\u5e38\u8def\u5f84\uff0c\u968f\u540e\u539f\u5b50\u66ff\u6362\u7a0b\u5e8f\u76ee\u5f55\uff0c\u5168\u7a0b\u4e0d\u89e6\u78b0 ~/.lingerx \u7528\u6237\u6570\u636e\u3002",
      trust3Title:
        "\u96f6\u5199\u5165\u9884\u89c8\u4e0e HTTPS \u955c\u50cf\u52a0\u901f",
      trust3Body:
        "\u8bbe\u7f6e LINGERX_DRY_RUN=1 \u5373\u53ef\u5728\u96f6\u5199\u5165\u524d\u63d0\u4e0b\u9884\u89c8\u7248\u672c\u3001\u4e0b\u8f7d\u5730\u5740\u3001\u4f53\u79ef\u3001SHA-256 \u4e0e\u5b89\u88c5\u8def\u5f84\uff1b\u53ef\u9009 LINGERX_MIRROR_URL \u4e25\u683c\u9650\u5b9a HTTPS \u534f\u8bae\u3002",
      ledgerTitle: "Ed25519 \u53d1\u5e03\u7b7e\u540d\u6821\u9a8c",
      ledgerFailClosed: "\u6821\u9a8c\u5931\u8d25\u5373\u4e2d\u6b62",
      ledgerPubKey: "\u5185\u7f6e Ed25519 \u516c\u94a5 (SPKI)",
      ledgerFingerprint: "\u516c\u94a5\u6307\u7eb9 (SHA-256)",
      ledgerDryRun:
        "\u5b89\u88c5\u524d\u96f6\u5199\u5165\u9884\u89c8\u547d\u4ee4",
      faqEyebrow: "\u5feb\u901f\u7b54\u7591",
      faqTitle: "\u5e38\u89c1\u95ee\u9898",
      faqSubtitle:
        "\u5173\u4e8e\u672c\u5730\u6a21\u578b\u3001\u9690\u79c1\u8fb9\u754c\u3001\u8bbe\u5907\u652f\u6301\u4e0e\u5b89\u88c5\u9a8c\u7b7e\u7684\u76f4\u767d\u89e3\u7b54\u3002",
      faq1Q:
        "\u5fc5\u987b\u6709\u4e91\u7aef\u8d26\u53f7\u6216\u652f\u4ed8 Token \u8d39\u7528\u5417\uff1f",
      faq1A:
        "\u4e0d\u9700\u8981\u3002\u4f60\u53ef\u4ee5\u5728\u81ea\u5df1\u7684\u7535\u8111\u4e0a\u76f4\u63a5\u8fd0\u884c\u652f\u6301\u7684\u672c\u5730\u6a21\u578b\uff0c\u96f6 Token \u8d26\u5355\uff0c\u4ec5\u9996\u6b21\u4e0b\u8f7d\u6a21\u578b\u9700\u8981\u8054\u7f51\u3002\u4f60\u4e5f\u53ef\u4ee5\u6309\u9700\u63a5\u5165\u5df2\u6709\u7684\u4e91\u7aef\u670d\u52a1\u6216\u7f16\u7a0b\u52a9\u624b\u3002",
      faq2Q:
        "\u54ea\u4e9b\u6570\u636e\u4f1a\u7559\u5728\u6211\u7684\u7535\u8111\u4e0a\uff1f",
      faq2A:
        "\u4f7f\u7528\u672c\u5730\u63a8\u7406\u65f6\uff0c\u6a21\u578b\u3001\u5bf9\u8bdd\u8bb0\u5f55\u548c\u660e\u6587 Markdown \u8bb0\u5fc6 Wiki \u90fd\u4fdd\u5b58\u5728\u4f60\u7684\u672c\u673a\u78c1\u76d8\u4e0a\uff0c\u6bcf\u6b21\u5199\u5165\u6216\u5916\u90e8\u64cd\u4f5c\u90fd\u7ecf\u8fc7\u5ba1\u6279\u62a4\u680f\u3002\u4ec5\u5f53\u4f60\u4e3b\u52a8\u5f00\u542f\u4e91\u7aef\u6a21\u578b\u3001\u8054\u7f51\u641c\u7d22\u6216\u5916\u90e8\u5e94\u7528\u65f6\uff0c\u76f8\u5173\u5185\u5bb9\u624d\u4f1a\u53d1\u9001\u81f3\u5bf9\u5e94\u670d\u52a1\u3002",
      faq3Q: "\u652f\u6301\u54ea\u4e9b\u7535\u8111\u548c\u624b\u673a\uff1f",
      faq3A:
        "\u684c\u9762\u7aef\u652f\u6301\u642d\u8f7d Apple \u82af\u7247\u7684 Mac\uff08M1\u2013M5\uff09\u3001Windows x64 \u4e0e Linux x64\u3002\u624b\u673a\u7aef\u53ef\u5b89\u88c5 Android arm64 \u5b89\u88c5\u5305\u6216\u52a0\u5165 iOS TestFlight\uff0c\u626b\u63cf\u684c\u9762\u7aef\u914d\u5bf9\u7801\u5373\u53ef\u8fde\u63a5\uff1b\u5916\u51fa\u4f7f\u7528\u65f6\u8bf7\u4fdd\u6301\u7535\u8111\u5728\u7ebf\u3002",
      faq4Q:
        "\u6bcf\u6b21\u5b89\u88c5\u662f\u5982\u4f55\u9a8c\u8bc1\u5b89\u5168\u6027\u7684\uff1f",
      faq4A:
        "\u53d1\u5e03\u7aef\u70b9\u5728\u8fd4\u56de /latest.json \u6216\u4e0b\u8f7d\u8df3\u8f6c\u524d\u4f1a\u5148\u5b8c\u6210 Ed25519 \u7b7e\u540d\u9a8c\u8bc1\uff1binstall.sh \u4e0e install.ps1 \u4f1a\u5f3a\u5236\u6821\u9a8c SHA-256 \u54c8\u5e0c\uff0c\u652f\u6301 LINGERX_DRY_RUN=1 \u96f6\u5199\u5165\u9884\u89c8\uff0c\u4e14\u5347\u7ea7\u5168\u7a0b\u4fdd\u7559 ~/.lingerx \u7528\u6237\u6570\u636e\u3002",
      faq5Q:
        "\u53ef\u4ee5\u67e5\u770b\u6e90\u7801\u6216\u81ea\u884c\u90e8\u7f72\u5417\uff1f",
      faq5A:
        "\u53ef\u4ee5\u3002LingerX \u5b8c\u5168\u5f00\u6e90\uff0c\u4f60\u53ef\u4ee5\u5728\u516c\u5f00\u4ed3\u5e93\u4e2d\u968f\u65f6\u67e5\u9605\u6e90\u4ee3\u7801\u3001\u8bb8\u53ef\u534f\u8bae\u4e0e Docker Compose \u81ea\u6258\u7ba1\u6307\u5357\u3002",
      faqGuideLink: "\u81ea\u6258\u7ba1\u6307\u5357",
      footerDocs: "\u5b98\u65b9\u6587\u6863",
      footerSecurity: "\u5b89\u5168\u7b56\u7565",
      footerLicense: "\u8bb8\u53ef\u534f\u8bae",
      footerUpstream: "\u4e0a\u6e38 Linger",
      footerLegal:
        "LingerX \u57fa\u4e8e\u4e0a\u6e38 Linger\uff08\u00a9 2026 SIMPLEX AI TECHNOLOGIES PTE. LTD.\uff09\uff0c\u9075\u5faa Linger Open Source License\uff08Modified Apache 2.0\uff09\u3002Geist \u5b57\u4f53\u9075\u5faa SIL OFL 1.1\u3002",
    },
  };

  var SCENES = [
    { id: "lake", srKey: "sceneLakeFull" },
    { id: "dunes", srKey: "sceneDunesFull" },
    { id: "valley", srKey: "sceneValleyFull" },
  ];

  var INSTALL_COMMANDS = {
    unix: {
      prompt: "$",
      command: "curl -fsSL https://lingerx.oldwinter.top/install.sh | sh",
      dryRunCommand:
        "curl -fsSL https://lingerx.oldwinter.top/install.sh | LINGERX_DRY_RUN=1 sh",
      scriptPath: "/install.sh",
      noteKey: "installNoteUnix",
      viewLinkKey: "viewScriptLinkUnix",
    },
    windows: {
      prompt: "PS>",
      command:
        'powershell -c "irm https://lingerx.oldwinter.top/install.ps1 | iex"',
      dryRunCommand:
        "$env:LINGERX_DRY_RUN='1'; irm https://lingerx.oldwinter.top/install.ps1 | iex",
      scriptPath: "/install.ps1",
      noteKey: "installNoteWin",
      viewLinkKey: "viewScriptLinkWin",
    },
  };

  var SHOWCASE_VIEWS = {
    agents: {
      src: "/assets/showcase-agents.webp",
      captionKey: "showcaseCapAgents",
      altKey: "showcaseAltAgents",
    },
    autopilot: {
      src: "/assets/showcase-autopilot.webp",
      captionKey: "showcaseCapAutopilot",
      altKey: "showcaseAltAutopilot",
    },
    wiki: {
      src: "/assets/showcase-wiki.webp",
      captionKey: "showcaseCapWiki",
      altKey: "showcaseAltWiki",
    },
    computer: {
      src: "/assets/showcase-computer.webp",
      captionKey: "showcaseCapComputer",
      altKey: "showcaseAltComputer",
    },
    voice: {
      src: "/assets/showcase-voice.webp",
      captionKey: "showcaseCapVoice",
      altKey: "showcaseAltVoice",
    },
  };

  var state = {
    lang: "en",
    detectedPlatform: "unknown",
    osTab: "unix",
    sceneIndex: 0,
    roomIndex: 0,
    roomPlaying: false,
    roomTimer: null,
    soundPlaying: false,
    audioCtx: null,
    showcase: "agents",
    version: "",
    tag: "",
    isCopied: false,
    copyTimer: null,
    copyRequest: 0,
    previewRequest: 0,
    previewStatus: "idle",
    previewPath: "",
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

  /* Atmospheric Scene Switcher (Lake / Dunes / Valley) */
  function applyScene(indexOrId) {
    var idx = state.sceneIndex;
    if (typeof indexOrId === "number") {
      idx = ((indexOrId % SCENES.length) + SCENES.length) % SCENES.length;
    } else if (typeof indexOrId === "string") {
      for (var i = 0; i < SCENES.length; i += 1) {
        if (SCENES[i].id === indexOrId) {
          idx = i;
          break;
        }
      }
    }
    state.sceneIndex = idx;
    var activeScene = SCENES[idx];

    var hero = document.getElementById("overview");
    if (hero) hero.setAttribute("data-scene-index", String(idx));

    document.querySelectorAll("[data-scene-img]").forEach(function (img) {
      var active = img.getAttribute("data-scene-img") === activeScene.id;
      img.classList.toggle("is-active", active);
    });

    document.querySelectorAll("[data-scene-btn]").forEach(function (btn) {
      var active = btn.getAttribute("data-scene-btn") === activeScene.id;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });

    var counterEl = document.getElementById("scene-counter-current");
    if (counterEl) counterEl.textContent = "0" + String(idx + 1);

    var srEl = document.getElementById("scene-sr-label");
    if (srEl) srEl.textContent = t(activeScene.srKey);
  }

  /* Optional Ambient Soundscape (Muted by Default, Lazy Web Audio) */
  function getAudioContextCtor() {
    if (typeof window === "undefined") return null;
    return window.AudioContext || window.webkitAudioContext || null;
  }

  function createAmbientGraph(AudioCtor) {
    var ctx = new AudioCtor();
    var mix = ctx.createGain();
    mix.gain.setValueAtTime(0, ctx.currentTime);
    mix.gain.linearRampToValueAtTime(0.026, ctx.currentTime + 1.4);
    mix.connect(ctx.destination);

    var freqs = [146.83, 220, 293.66, 369.99, 440.12];
    for (var i = 0; i < freqs.length; i += 1) {
      var freq = freqs[i];
      var tone = ctx.createOscillator();
      tone.frequency.value = freq;
      var volume = ctx.createGain();
      volume.gain.value = 110 / freq;
      var swell = ctx.createOscillator();
      swell.frequency.value = freq / 4900;
      var depth = ctx.createGain();
      depth.gain.value = volume.gain.value * 0.78;
      swell.connect(depth);
      depth.connect(volume.gain);
      swell.start();
      tone.connect(volume);
      volume.connect(mix);
      tone.start();
    }
    return ctx;
  }

  function syncSoundButtonUi() {
    var btn = document.getElementById("ambient-sound-btn");
    var label = document.getElementById("ambient-sound-label");
    if (btn) {
      btn.setAttribute("aria-pressed", state.soundPlaying ? "true" : "false");
    }
    if (label) {
      label.textContent = t(state.soundPlaying ? "soundOnLabel" : "soundLabel");
    }
  }

  function stopAmbientSound() {
    state.soundPlaying = false;
    syncSoundButtonUi();
    if (state.audioCtx && typeof state.audioCtx.suspend === "function") {
      try {
        var res = state.audioCtx.suspend();
        if (res && typeof res.catch === "function") {
          res.catch(function () {});
        }
      } catch {
        // Ignore audio suspend failures in restricted browser environments.
      }
    }
  }

  function toggleAmbientSound() {
    if (state.soundPlaying) {
      stopAmbientSound();
      return;
    }
    var AudioCtor = getAudioContextCtor();
    if (!AudioCtor) {
      state.soundPlaying = false;
      syncSoundButtonUi();
      return;
    }
    try {
      if (!state.audioCtx) {
        state.audioCtx = createAmbientGraph(AudioCtor);
      }
      state.soundPlaying = true;
      syncSoundButtonUi();
      if (typeof state.audioCtx.resume === "function") {
        var res = state.audioCtx.resume();
        if (res && typeof res.catch === "function") {
          res.catch(function () {
            state.soundPlaying = false;
            syncSoundButtonUi();
          });
        }
      }
    } catch {
      state.soundPlaying = false;
      syncSoundButtonUi();
    }
  }

  /* Interactive 3-Step Room Collaboration Demo */
  function applyRoomStep(index) {
    var steps = document.querySelectorAll("[data-room-step]");
    var total = steps.length || 3;
    var next = ((index % total) + total) % total;
    state.roomIndex = next;

    var section = document.getElementById("room-demo");
    if (section) section.setAttribute("data-room-index", String(next));

    steps.forEach(function (btn, idx) {
      btn.setAttribute("aria-pressed", idx === next ? "true" : "false");
    });

    for (var i = 0; i < total; i += 1) {
      var panel = document.getElementById("room-scene-" + String(i));
      if (panel) {
        panel.hidden = i !== next;
        panel.setAttribute("aria-hidden", i === next ? "false" : "true");
      }
    }
  }

  function syncPlaybackUi() {
    var playBtn = document.getElementById("room-playback-btn");
    if (!playBtn) return;
    playBtn.classList.toggle("is-playing", state.roomPlaying);
    playBtn.setAttribute("aria-pressed", state.roomPlaying ? "true" : "false");
    playBtn.setAttribute(
      "aria-label",
      t(state.roomPlaying ? "roomPause" : "roomPlay"),
    );
  }

  function setRoomPlayback(playing) {
    if (
      state.roomTimer !== null &&
      typeof window !== "undefined" &&
      typeof window.clearInterval === "function"
    ) {
      window.clearInterval(state.roomTimer);
    }
    state.roomTimer = null;
    state.roomPlaying = Boolean(playing);
    syncPlaybackUi();

    if (
      !state.roomPlaying ||
      typeof window === "undefined" ||
      typeof window.setInterval !== "function"
    ) {
      return;
    }

    var total = document.querySelectorAll("[data-room-step]").length || 3;
    if (state.roomIndex === total - 1) applyRoomStep(0);
    state.roomTimer = window.setInterval(function () {
      if (state.roomIndex >= total - 1) {
        setRoomPlayback(false);
      } else {
        applyRoomStep(state.roomIndex + 1);
      }
    }, 5500);
  }

  /* Platform Detection, One-Line Installer & Showcase */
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

  function syncVersionUi() {
    var versionLabel = state.tag || t("latestFallback");
    var pillVer = document.getElementById("release-pill-version");
    var primaryVer = document.getElementById("primary-download-ver");
    var matrixVer = document.getElementById("matrix-version");
    if (pillVer) pillVer.textContent = versionLabel;
    if (primaryVer) primaryVer.textContent = versionLabel;
    if (matrixVer) matrixVer.textContent = versionLabel;
  }

  function syncCopyButtonUi() {
    var copyBtn = document.getElementById("copy-cmd-btn");
    var label = document.getElementById("copy-cmd-label");
    if (copyBtn) {
      copyBtn.classList.toggle("is-copied", state.isCopied);
      copyBtn.setAttribute(
        "aria-label",
        t(state.isCopied ? "copiedBtn" : "ariaCopyCmd"),
      );
    }
    if (label) {
      label.textContent = t(state.isCopied ? "copiedBtn" : "copyBtn");
    }
  }

  function syncScriptPreviewUi() {
    var codeEl = document.getElementById("script-preview-code");
    if (!codeEl) return;
    if (state.previewStatus === "idle") {
      codeEl.textContent = t("previewLoadingInitial");
    } else if (state.previewStatus === "loading") {
      codeEl.textContent = t("previewLoadingPath").replace(
        "{path}",
        state.previewPath,
      );
    } else if (state.previewStatus === "error") {
      codeEl.textContent = t("previewErrorPath").replace(
        "{path}",
        state.previewPath,
      );
    }
  }

  function applyOsTab(tab) {
    var nextTab = tab === "windows" ? "windows" : "unix";
    var tabChanged = nextTab !== state.osTab;
    if (tabChanged) {
      state.copyRequest++;
      if (state.copyTimer) {
        clearTimeout(state.copyTimer);
        state.copyTimer = null;
      }
      state.isCopied = false;
      syncCopyButtonUi();
    }
    state.osTab = nextTab;
    var cfg = INSTALL_COMMANDS[state.osTab];
    var tabButtons = document.querySelectorAll("[data-os-tab]");
    tabButtons.forEach(function (btn) {
      var active = btn.getAttribute("data-os-tab") === state.osTab;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });

    var promptEl = document.getElementById("install-prompt");
    var cmdEl = document.getElementById("install-command");
    var dryRunEl = document.getElementById("ledger-dry-run-cmd");
    var noteEl = document.getElementById("install-meta-note");
    var viewLink = document.getElementById("view-script-link");
    var cmdBox = document.getElementById("install-cmd-box");

    if (promptEl) promptEl.textContent = cfg.prompt;
    if (cmdEl) cmdEl.textContent = cfg.command;
    if (dryRunEl) dryRunEl.textContent = cfg.dryRunCommand;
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
    if (tabChanged && drawer && !drawer.hidden) {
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
      img.setAttribute("alt", t(view.altKey));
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

    applyScene(state.sceneIndex);
    syncSoundButtonUi();
    syncPlaybackUi();
    applyOsTab(state.osTab);
    applyPlatformCta();
    applyShowcase(state.showcase);
    syncVersionUi();
    syncCopyButtonUi();
    syncScriptPreviewUi();
    safeStorageSet("lingerx-lang", state.lang);
  }

  function copyInstallCommand() {
    var request = ++state.copyRequest;
    var cmd = INSTALL_COMMANDS[state.osTab].command;
    var btn = document.getElementById("copy-cmd-btn");
    var label = document.getElementById("copy-cmd-label");

    function showCopied() {
      if (request !== state.copyRequest || !btn || !label) return;
      state.isCopied = true;
      syncCopyButtonUi();
      if (state.copyTimer) clearTimeout(state.copyTimer);
      state.copyTimer = setTimeout(function () {
        if (request !== state.copyRequest) return;
        state.copyTimer = null;
        state.isCopied = false;
        syncCopyButtonUi();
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
      area.className = "copy-fallback";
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
    state.previewPath = scriptPath;
    var titleEl = document.getElementById("script-preview-title");
    var codeEl = document.getElementById("script-preview-code");
    if (titleEl) titleEl.textContent = scriptPath;
    if (!codeEl) return;

    if (state.scriptCache[scriptPath]) {
      state.previewStatus = "loaded";
      codeEl.textContent = state.scriptCache[scriptPath];
      return;
    }
    state.previewStatus = "loading";
    syncScriptPreviewUi();
    fetch(scriptPath, { headers: { Accept: "text/plain" } })
      .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.text();
      })
      .then(function (text) {
        if (request !== state.previewRequest) return;
        state.scriptCache[scriptPath] = text;
        state.previewStatus = "loaded";
        codeEl.textContent = text;
      })
      .catch(function () {
        if (request !== state.previewRequest) return;
        state.previewStatus = "error";
        syncScriptPreviewUi();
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

        syncVersionUi();
        var notesLink = document.getElementById("hero-release-notes-link");
        var fpEl = document.getElementById("ledger-key-fp");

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
        // Keep graceful fallback labels if offline or metadata fetch fails.
      });
  }

  function bindNavigationEvents() {
    var header = document.getElementById("site-header");
    if (header && typeof window !== "undefined") {
      var updateHeader = function () {
        header.classList.toggle("is-scrolled", (window.scrollY || 0) > 20);
      };
      updateHeader();
      window.addEventListener("scroll", updateHeader, { passive: true });
    }

    var menuBtn = document.getElementById("mobile-menu-btn");
    var nav = document.getElementById("primary-nav");
    if (!menuBtn || !nav) return;

    function setMenuOpen(open) {
      menuBtn.setAttribute("aria-expanded", open ? "true" : "false");
      nav.classList.toggle("is-open", open);
    }

    menuBtn.addEventListener("click", function () {
      var opening = !nav.classList.contains("is-open");
      setMenuOpen(opening);
      if (opening) {
        var firstLink = nav.querySelector("a");
        if (firstLink && typeof firstLink.focus === "function") {
          firstLink.focus({ preventScroll: true });
        }
      }
    });

    nav.querySelectorAll("a").forEach(function (link) {
      link.addEventListener("click", function () {
        setMenuOpen(false);
      });
    });

    document.addEventListener("click", function (event) {
      if (
        nav.classList.contains("is-open") &&
        !menuBtn.contains(event.target) &&
        !nav.contains(event.target)
      ) {
        setMenuOpen(false);
      }
    });

    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && nav.classList.contains("is-open")) {
        setMenuOpen(false);
        menuBtn.focus();
      }
    });
  }

  function bindSceneEvents() {
    document.querySelectorAll("[data-scene-btn]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        applyScene(btn.getAttribute("data-scene-btn"));
      });
    });

    var prevBtn = document.getElementById("scene-prev");
    if (prevBtn) {
      prevBtn.addEventListener("click", function () {
        applyScene(state.sceneIndex - 1);
      });
    }

    var nextBtn = document.getElementById("scene-next");
    if (nextBtn) {
      nextBtn.addEventListener("click", function () {
        applyScene(state.sceneIndex + 1);
      });
    }

    var hero = document.getElementById("overview");
    if (hero) {
      var swipeStart = null;
      hero.addEventListener(
        "touchstart",
        function (event) {
          swipeStart = event.touches.length === 1 ? event.touches[0] : null;
        },
        { passive: true },
      );
      hero.addEventListener(
        "touchend",
        function (event) {
          var end = event.changedTouches && event.changedTouches[0];
          if (!swipeStart || !end) return;
          var dx = end.clientX - swipeStart.clientX;
          var dy = end.clientY - swipeStart.clientY;
          swipeStart = null;
          if (Math.abs(dx) > Math.max(56, Math.abs(dy) * 2)) {
            applyScene(state.sceneIndex + (dx < 0 ? 1 : -1));
          }
        },
        { passive: true },
      );
    }

    var soundBtn = document.getElementById("ambient-sound-btn");
    if (soundBtn) {
      soundBtn.addEventListener("click", toggleAmbientSound);
    }
  }

  function bindRoomDemoEvents() {
    var stepButtons = Array.prototype.slice.call(
      document.querySelectorAll("[data-room-step]"),
    );
    stepButtons.forEach(function (btn, idx) {
      btn.addEventListener("click", function () {
        setRoomPlayback(false);
        applyRoomStep(idx);
      });
      btn.addEventListener("keydown", function (event) {
        var next = null;
        if (event.key === "ArrowRight" || event.key === "ArrowDown") {
          next = (idx + 1) % stepButtons.length;
        } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
          next = (idx - 1 + stepButtons.length) % stepButtons.length;
        } else if (event.key === "Home") {
          next = 0;
        } else if (event.key === "End") {
          next = stepButtons.length - 1;
        }
        if (next === null) return;
        event.preventDefault();
        setRoomPlayback(false);
        applyRoomStep(next);
        stepButtons[next].focus();
      });
    });

    var playBtn = document.getElementById("room-playback-btn");
    if (playBtn) {
      playBtn.addEventListener("click", function () {
        setRoomPlayback(!state.roomPlaying);
      });
    }

    var demoCta = document.getElementById("hero-demo-cta");
    if (demoCta) {
      demoCta.addEventListener("click", function () {
        applyRoomStep(0);
        setRoomPlayback(true);
      });
    }

    var roomSection = document.getElementById("room-demo");
    if (
      roomSection &&
      typeof window !== "undefined" &&
      typeof window.IntersectionObserver === "function"
    ) {
      var observer = new window.IntersectionObserver(function (entries) {
        if (entries[0] && !entries[0].isIntersecting) {
          setRoomPlayback(false);
        }
      });
      observer.observe(roomSection);
    }
  }

  function bindEvents() {
    bindNavigationEvents();
    bindSceneEvents();
    bindRoomDemoEvents();

    document.querySelectorAll("[data-lang-btn]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        applyLanguage(btn.getAttribute("data-lang-btn"));
      });
    });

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

    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) return;
      setRoomPlayback(false);
      stopAmbientSound();
    });

    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", function () {
        setRoomPlayback(false);
        stopAmbientSound();
      });
    }
  }

  function init() {
    state.detectedPlatform = detectPlatform();
    state.osTab = state.detectedPlatform === "windows" ? "windows" : "unix";
    applyScene(0);
    applyRoomStep(0);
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
