const en = {
  scope: "Search in",
  all: "All",
  filename: "Filename",
  content: "Content",
  both: "Filename and content",
  disabled: "The local content index is off.",
  unavailable: "The local content index is unavailable.",
  unindexed: "The local content index is not ready yet.",
  none: "Searching file contents requires an active local index.",
  filenameOnly: "Only filenames were searched.",
  partial:
    "Some vaults have no active content index. Content results cover indexed vaults only.",
  retry: "Search filenames only",
  unsupported: "Update the Local Computer to search by filename or content.",
};

const translations: Partial<Record<string, typeof en>> = {
  "zh-CN": {
    scope: "\u641c\u7d22\u8303\u56f4",
    all: "\u5168\u90e8",
    filename: "\u6587\u4ef6\u540d",
    content: "\u6b63\u6587",
    both: "\u6587\u4ef6\u540d\u548c\u6b63\u6587",
    disabled: "\u672c\u5730\u6b63\u6587\u7d22\u5f15\u5df2\u5173\u95ed\u3002",
    unavailable:
      "\u672c\u5730\u6b63\u6587\u7d22\u5f15\u6682\u4e0d\u53ef\u7528\u3002",
    unindexed:
      "\u672c\u5730\u6b63\u6587\u7d22\u5f15\u5c1a\u672a\u5c31\u7eea\u3002",
    none: "\u641c\u7d22\u6587\u4ef6\u6b63\u6587\u9700\u8981\u542f\u7528\u672c\u5730\u7d22\u5f15\u3002",
    filenameOnly:
      "\u672c\u6b21\u4ec5\u641c\u7d22\u4e86\u6587\u4ef6\u540d\u3002",
    partial:
      "\u90e8\u5206\u8d44\u6599\u5e93\u7684\u6b63\u6587\u7d22\u5f15\u4e0d\u53ef\u7528\u3002\u6b63\u6587\u7ed3\u679c\u4ec5\u6765\u81ea\u5df2\u5efa\u7acb\u7d22\u5f15\u7684\u8d44\u6599\u5e93\u3002",
    retry: "\u4ec5\u641c\u7d22\u6587\u4ef6\u540d",
    unsupported:
      "\u8bf7\u66f4\u65b0\u672c\u5730\u7535\u8111\u7aef\u4ee5\u4f7f\u7528\u6587\u4ef6\u540d\u6216\u6b63\u6587\u641c\u7d22\u3002",
  },
};

export function searchModeCopy(language: string) {
  return Object.hasOwn(translations, language)
    ? (translations[language] ?? en)
    : en;
}
