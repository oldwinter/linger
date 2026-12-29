const en = {
  paused:
    "Auto-compaction failed and is temporarily paused. You can keep chatting.",
  retry: "Retry compaction now",
  low: (remaining: number) =>
    `Low context space. ${remaining} tokens left at last update.`,
};
const copy = new Map([
  ["en", en],
  [
    "zh-CN",
    {
      paused:
        "\u81ea\u52a8\u538b\u7f29\u5931\u8d25\uff0c\u5df2\u6682\u505c\u81ea\u52a8\u91cd\u8bd5\u3002\u4f60\u53ef\u4ee5\u7ee7\u7eed\u804a\u5929\u3002",
      retry: "\u7acb\u5373\u91cd\u8bd5\u538b\u7f29",
      low: (remaining: number) =>
        `\u4e0a\u4e0b\u6587\u7a7a\u95f4\u4e0d\u8db3\uff0c\u4e0a\u6b21\u66f4\u65b0\u65f6\u5269\u4f59 ${remaining} \u4e2a token\u3002`,
    },
  ],
]);
export const cooldownCopy = (language: string) => copy.get(language) ?? en;
