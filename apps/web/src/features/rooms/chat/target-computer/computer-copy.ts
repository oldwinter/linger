const en = {
  choose: "Choose a computer",
  computer: "Computer",
  automatic: "Use the Agent\u2019s computer",
  online: "Online",
  offline: "Offline",
  change: "Change computer",
  missing:
    "This computer is no longer paired or accessible. Your draft is safe. Choose another computer.",
  disconnected:
    "The selected computer is offline. Your draft is saved. Wait for it to reconnect or choose another computer.",
  checking:
    "We can\u2019t confirm this computer is available. Your draft is safe. Try again or choose another computer.",
  bound:
    "Remove local paths, files and linked materials before changing computers. Add them again on the new computer.",
  mismatch:
    "This Agent runs on a different computer. Choose its computer to send this draft.",
  command:
    "This action can\u2019t be limited to the selected computer. Keep the draft or change the target first.",
  highRiskTargetChanged:
    "The selected computer is unavailable or changed. Your draft was kept. Choose a computer and confirm again.",
  highRiskSendError: "The message could not be sent. Your draft was kept.",
};
const zh: typeof en = {
  choose: "\u9009\u62e9\u7535\u8111",
  computer: "\u7535\u8111",
  automatic: "\u4f7f\u7528\u52a9\u624b\u6240\u5728\u7684\u7535\u8111",
  online: "\u5728\u7ebf",
  offline: "\u79bb\u7ebf",
  change: "\u6539\u9009\u7535\u8111",
  missing:
    "\u8fd9\u53f0\u7535\u8111\u5df2\u53d6\u6d88\u914d\u5bf9\u6216\u65e0\u6743\u8bbf\u95ee\u3002\u8349\u7a3f\u5df2\u4fdd\u7559\uff0c\u8bf7\u6539\u9009\u7535\u8111\u3002",
  disconnected:
    "\u6240\u9009\u7535\u8111\u5f53\u524d\u79bb\u7ebf\uff0c\u8349\u7a3f\u5df2\u4fdd\u7559\u3002\u53ef\u7b49\u5f85\u91cd\u8fde\u6216\u624b\u52a8\u6539\u9009\u76ee\u6807\u7535\u8111\u3002",
  checking:
    "\u6682\u65f6\u65e0\u6cd5\u786e\u8ba4\u8fd9\u53f0\u7535\u8111\u662f\u5426\u53ef\u7528\u3002\u8349\u7a3f\u5df2\u4fdd\u7559\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5\u6216\u6539\u9009\u7535\u8111\u3002",
  bound:
    "\u6539\u9009\u7535\u8111\u524d\uff0c\u8bf7\u79fb\u9664\u672c\u673a\u8def\u5f84\u3001\u9644\u4ef6\u548c\u5173\u8054\u8d44\u6599\uff0c\u518d\u5728\u65b0\u7535\u8111\u4e0a\u91cd\u65b0\u6dfb\u52a0\u3002",
  mismatch:
    "\u5f53\u524d\u52a9\u624b\u5728\u53e6\u4e00\u53f0\u7535\u8111\u4e0a\u8fd0\u884c\u3002\u8bf7\u9009\u62e9\u52a9\u624b\u6240\u5728\u7684\u7535\u8111\u540e\u518d\u53d1\u9001\u3002",
  command:
    "\u6b64\u64cd\u4f5c\u65e0\u6cd5\u9650\u5b9a\u5728\u6240\u9009\u7535\u8111\u4e0a\u6267\u884c\u3002\u8bf7\u4fdd\u7559\u8349\u7a3f\u6216\u5148\u6539\u9009\u76ee\u6807\u3002",
  highRiskTargetChanged:
    "\u6240\u9009\u7535\u8111\u4e0d\u53ef\u7528\u6216\u5df2\u53d8\u66f4\u3002\u8349\u7a3f\u5df2\u4fdd\u7559\uff0c\u8bf7\u6539\u9009\u7535\u8111\u540e\u91cd\u65b0\u786e\u8ba4\u3002",
  highRiskSendError:
    "\u6d88\u606f\u53d1\u9001\u5931\u8d25\u3002\u8349\u7a3f\u5df2\u4fdd\u7559\u3002",
};
export function computerCopy(language: string) {
  return language === "zh-CN" ? zh : en;
}
