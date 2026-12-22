# LingerX 用户手册持续自动维护规范

本规范定义了 `docs/manual/` 目录及其同步锚点 [`.sync-state.json`](./.sync-state.json) 的长期维护原则、增量同步流程与自检门禁，供人工维护者与定时文档同步 Agent 共同遵守。

## 1. 事实核验铁律

1. **严禁杜撰或提前写入未合入功能**：手册中的每一项界面路径、路由、设置名称、快捷键、CLI 参数、环境变量、数据目录和行为边界，均必须能在当前 `oldwinter/linger` 的 `main` 分支真实源码中直接核验。
2. **明确区分状态与平台边界**：
   - 处于 **Labs（`apps/web/src/features/labs/experimental-features.ts`）** 下的功能必须标注“实验性（Labs）”，且注明默认关闭；
   - 仅限特定平台的能力（如仅桌面端、仅 macOS、仅 Windows、仅 Android）必须明确写出适用平台；
   - 仅完成后端/移动端而 Web 端尚未合入的功能，必须诚实标注当前平台进度，绝不以“已全端上线”含糊带过。
3. **术语与语言规范**：
   - 正文以**简体中文**撰写；
   - 保留准确的 UI 英文专有名词（如 `Another Me`、`Routine`、`Agent`、`Room`、`Work Item`、`Privacy Airlock`、`Dynamic Island HUD`、`Herdr Core`）、快捷键、CLI 命令、配置键名、路由与文件路径；
   - `docs/manual/*` 以外的仓库文件（包括根 `README.md`、`docs/README.md`、测试与脚本代码）严格遵守仓库 **English-only** 规则（见 `AGENTS.md` 与 `scripts/ci/check-changed-files.sh`）。

## 2. 上游低冲突原则

为保证未来使用 `git merge --no-ff upstream/main` 同步上游 `simplexai-labs/linger` 时保持零冲突：

1. **所有 LingerX 中文用户手册均独立存放在 `docs/manual/` 目录下**。
2. **绝不删除、覆盖或改写 `docs/` 中任何已有上游/工程文档**（例如 `docs/upstream-sync.md`、`docs/local-inference.md`、`docs/self-hosting.md`、`docs/headless-service.md`、`docs/herdr-core-integration.md`、`docs/enterprise-onprem-runbook.md`、`docs/self-evolution.md`、`docs/changelog/releases.json` 等）。
3. **尽量避免修改根 `README.md`**：根 `README.md` 仅保留一行指向本手册的英文入口链接，后续常规文档同步只更新 `docs/manual/` 下的文件。
4. **文档维护 PR 仅修改文档与文档校验文件**，绝不顺带改动业务逻辑代码。

## 3. 章节拆分边界

新增特性应优先归入对应既有章节；仅当某一新主题独立且篇幅超过常规章节承载能力时再新增编号章节并同步更新 `docs/manual/README.md` 与 `.sync-state.json`：

| 章节文件                                        | 职责边界                                                                                                                                                                                                   |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docs/manual/README.md`                         | 总目录、新手 5 分钟路径、进阶工作台路径、常见场景速查表                                                                                                                                                    |
| `docs/manual/01-quickstart.md`                  | 系统要求、全平台获取与安装（在线安装器 / 精简包 / 离线完整包 / 按需能力包 / Android APK / Docker Compose）、并存隔离路径、首次引导与极简首聊                                                               |
| `docs/manual/02-interface-and-modes.md`         | 极简/专家双模式、主导航栏与消息筛选排序、Live Center、右侧多标签侧栏、搜索/跳转与全量快捷键、托盘、灵动岛 HUD、统一快捷面板                                                                                |
| `docs/manual/03-anotherme-and-assistants.md`    | AnotherMe、My Rules 与 Dreaming 自学习、多助手模板/分组/归档/My Helpers、Routines 全局自动化、群聊/`team.md`/任务委派/审批卡片/Wiki/记忆                                                                   |
| `docs/manual/04-local-models-and-privacy.md`    | 本地模型（PolyStrata/oMLX/llama.cpp）与下载源、订阅制运行时/BYOK/Magpie 网关、后台模型路由与省流预设、上下文环形表、System Monitor、Privacy Airlock、Network Activity 与落盘隐私边界                       |
| `docs/manual/05-terminal-and-power-features.md` | Herdr Core 集成终端与 Worktree Diff、Multi-Device Hub（LAN/Tailscale）、Compute Mesh/Game Mode、Android 伴侣配对、WeChat/iMessage/Chrome 扩展/Bean、数据导出导入、Evolution Atlas、Labs 开关与企业部署指引 |
| `docs/manual/06-cli-and-troubleshooting.md`     | `linger-computer` / `lingerx-installer` / `install.sh` / `teamhub` / 运维 CLI 命令参考、日志路径与轮转、脱敏诊断包与开发者调试面板、常见故障排查                                                           |
| `docs/manual/07-messaging-channels.md`          | 7 种纯出站配置型个人 IM 通道（Telegram / Discord / 飞书(Lark) / Slack / 钉钉 / Matrix / Mattermost）配置、六位配对码、决策卡、自托管安全边界与故障排查                                                     |

## 4. 基于 `git diff` 的增量维护流程

每次触发文档同步（人工或定时自动化任务）时，严格按以下步骤执行：

### 步骤 1：确认最新 `origin/main` 与上次同步锚点

```bash
git fetch origin main
BASE_SHA=$(node -p 'JSON.parse(require("fs").readFileSync("docs/manual/.sync-state.json","utf8")).last_synced_commit')
HEAD_SHA=$(git rev-parse origin/main)
echo "Range: ${BASE_SHA}..${HEAD_SHA}"
```

若 `BASE_SHA == HEAD_SHA`，则无需更新，直接结束。

### 步骤 2：筛选受影响的章节

利用 `.sync-state.json` 中的 `watch_paths` 与 `ignore_paths`，计算自 `last_synced_commit` 以来所有命中手册关注路径的变更文件与对应章节：

```bash
node -e '
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const state = JSON.parse(fs.readFileSync("docs/manual/.sync-state.json", "utf8"));
const head = execFileSync("git", ["rev-parse", "origin/main"], { encoding: "utf8" }).trim();
const changed = execFileSync(
  "git",
  ["diff", "--name-only", `${state.last_synced_commit}..${head}`],
  { encoding: "utf8" },
).split("\n").filter(Boolean);

const matchIgnore = (file, pattern) => {
  const re = new RegExp(
    "^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, ".*").replace(/\*/g, "[^/]*") + "$"
  );
  return re.test(file);
};

const relevant = changed.filter(
  (file) => !state.ignore_paths.some((pat) => matchIgnore(file, pat))
);

for (const ch of state.chapters) {
  const hits = relevant.filter((file) =>
    ch.watch_paths.some((prefix) => file === prefix || file.startsWith(prefix))
  );
  if (hits.length > 0) {
    console.log(`${ch.file} (${hits.length} file(s)):`);
    for (const h of hits.slice(0, 15)) console.log(`  - ${h}`);
  }
}
'
```

> [!NOTE]
> `ignore_paths` 排除了 `docs/manual/**`、测试文件（`*.test.*`、`*_test.go`、`*Test.kt`）、锁文件与快照等不直接改变用户行为的路径，防止自动维护任务陷入自触发死循环。

### 步骤 3：阅读源码 diff 并精准更新对应章节

1. 使用 `git log --oneline <BASE_SHA>..origin/main -- <matched-paths>` 与 `git diff` 检查用户可见的真实变更（新增路由、设置项、快捷键、CLI 参数、Labs 开关毕业或新增、默认行为变化、安装产物变化等）。
2. 仅更新确实发生变化的小节，保持文字简洁准确；如新增/删除章节或锚点，同步检查 `docs/manual/README.md` 中的目录与速查表链接。
3. 若仓库重构移动了某源码目录，同步修正 `.sync-state.json` 中对应的 `watch_paths`。

### 步骤 4：更新 `.sync-state.json`

完成所有受影响章节更新（或确认该区间内仅有内部重构、无用户可见变化）后，将 `docs/manual/.sync-state.json` 中的以下两项推进到本次核验的完整 40 位 `origin/main` SHA 与当前 ISO-8601 时间：

- `last_synced_commit`：必须为 `git rev-parse origin/main` 的完整 40 位十六进制 SHA；
- `last_synced_at`：本次核验完成的 ISO-8601 时间戳（含时区偏移或 `Z`）。

## 5. 提 PR 前必跑本地自检清单

每次修改 `docs/manual/` 后，在提交 PR 前必须全部通过以下四项检查：

1. **校验 `.sync-state.json` 合法性、SHA 与 `watch_paths` 真实存在**：

```bash
node -e '
const fs = require("node:fs");
const state = JSON.parse(fs.readFileSync("docs/manual/.sync-state.json", "utf8"));
if (state.schema_version !== 1) throw new Error("unexpected schema_version");
if (!/^[0-9a-f]{40}$/.test(state.last_synced_commit)) throw new Error("invalid last_synced_commit");
if (!Array.isArray(state.chapters) || state.chapters.length === 0) throw new Error("empty chapters");
for (const ch of state.chapters) {
  if (!fs.existsSync(ch.file)) throw new Error(`missing chapter file: ${ch.file}`);
  for (const wp of ch.watch_paths) {
    if (!fs.existsSync(wp)) throw new Error(`missing watch_path: ${wp} (in ${ch.file})`);
  }
}
console.log(`sync-state OK: ${state.chapters.length} chapters, commit=${state.last_synced_commit}`);
'
```

2. **格式化检查与自动修正（Prettier）**：

```bash
pnpm exec prettier --write docs/README.md docs/manual/
pnpm exec prettier --check docs/README.md docs/manual/
```

3. **全仓 Markdown 相对路径与标题锚点断链检查**：

```bash
node scripts/check-doc-links.mjs
```

> [!TIP]
> 撰写被其他文档以 `#anchor` 引用的标题时，避免在标点符号两侧加空格（例如优先使用 `A与B` 或 `A、B`，而非 `A / B`），以确保 GitHub 网页渲染锚点与 `scripts/check-doc-links.mjs` 计算规则完全一致。

4. **仓库级门禁与文档检查（与 CI `repository-gate` 完全一致）**：

```bash
make check-docs
make check-repository-gate BASE=origin/main
```

确认全部通过且 `git status` 干净、无遗留临时文件后，使用规范英文 Conventional Commit（例如 `docs(manual): sync user manual to <short-sha>`）提交并向 `oldwinter/linger` 的 `main` 分支发起 PR。
