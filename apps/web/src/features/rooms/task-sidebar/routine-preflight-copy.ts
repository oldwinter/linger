const en = {
  apps: "Missing apps",
  computers: "Missing computers",
  disconnected: "Not connected",
  authorization: "Authorization required",
  offline: "Offline",
  missing: "No computer connected",
  unavailable: "Status unavailable",
  upgrade: "Update required",
  computer: "Local computer",
  check: "Recheck",
  checking: "Checking connections…",
  connect: "Manage apps",
  manage: "Manage computers",
  save: "Save local draft",
  disabled: "Local draft · Disabled",
  local:
    "Only on this device. This draft won’t run or change any existing schedule.",
  resume: "Resume draft",
  discard: "Discard draft",
  ready: "Connections ready. Enable this automation when you’re ready.",
  enable: "Enable automation",
  failed:
    "Couldn’t save locally. Check browser storage and remove credentials or oversized content.",
  clearFailed:
    "Couldn’t remove this draft. Check browser storage and reopen the editor.",
  conflict:
    "This automation has changed since you saved the draft. Review the latest version before making changes.",
};

const zhCN: typeof en = {
  apps: "\u7f3a\u5c11\u5e94\u7528",
  computers: "\u7f3a\u5c11\u7535\u8111",
  disconnected: "\u672a\u8fde\u63a5",
  authorization: "\u9700\u8981\u6388\u6743",
  offline: "\u79bb\u7ebf",
  missing: "\u672a\u8fde\u63a5\u7535\u8111",
  unavailable: "\u65e0\u6cd5\u83b7\u53d6\u72b6\u6001",
  upgrade: "\u9700\u8981\u66f4\u65b0",
  computer: "\u672c\u5730\u7535\u8111",
  check: "\u91cd\u65b0\u68c0\u67e5",
  checking: "\u6b63\u5728\u68c0\u67e5\u8fde\u63a5…",
  connect: "\u7ba1\u7406\u5e94\u7528",
  manage: "\u7ba1\u7406\u7535\u8111",
  save: "\u4fdd\u5b58\u672c\u5730\u672a\u542f\u7528\u8349\u7a3f",
  disabled: "\u672c\u5730\u8349\u7a3f · \u672a\u542f\u7528",
  local:
    "\u4ec5\u4fdd\u5b58\u5728\u6b64\u8bbe\u5907\u4e0a\u3002\u8349\u7a3f\u4e0d\u4f1a\u8fd0\u884c\uff0c\u4e5f\u4e0d\u4f1a\u66f4\u6539\u5df2\u6709\u8ba1\u5212\u3002",
  resume: "\u7ee7\u7eed\u7f16\u8f91\u8349\u7a3f",
  discard: "\u4e22\u5f03\u8349\u7a3f",
  ready:
    "\u8fde\u63a5\u5df2\u5c31\u7eea\u3002\u786e\u8ba4\u540e\u5373\u53ef\u542f\u7528\u81ea\u52a8\u5316\u3002",
  enable: "\u542f\u7528\u81ea\u52a8\u5316",
  failed:
    "\u65e0\u6cd5\u4fdd\u5b58\u5230\u672c\u5730\u3002\u8bf7\u68c0\u67e5\u6d4f\u89c8\u5668\u5b58\u50a8\u7a7a\u95f4\uff0c\u79fb\u9664\u51ed\u636e\u6216\u8fc7\u957f\u7684\u5185\u5bb9\u3002",
  clearFailed:
    "\u65e0\u6cd5\u79fb\u9664\u8349\u7a3f\u3002\u8bf7\u68c0\u67e5\u6d4f\u89c8\u5668\u5b58\u50a8\u5e76\u91cd\u65b0\u6253\u5f00\u7f16\u8f91\u5668\u3002",
  conflict:
    "\u4fdd\u5b58\u8349\u7a3f\u540e\uff0c\u6b64\u81ea\u52a8\u5316\u5df2\u53d1\u751f\u53d8\u5316\u3002\u8bf7\u5148\u6838\u5bf9\u6700\u65b0\u7248\u672c\u3002",
};

const messages = new Map([
  ["en", en],
  ["zh-CN", zhCN],
]);

export function preflightCopy(locale: string) {
  return messages.get(locale) ?? en;
}
