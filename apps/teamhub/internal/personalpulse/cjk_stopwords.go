// CJK boundary runes, stopwords, noise phrases, and intent cues encoded with
// ASCII Unicode escapes for English-only repository compliance.

package personalpulse

var cjkBoundaryRunes = map[rune]struct{}{
	'\u7684': {}, // de (possessive)
	'\u4e86': {}, // le (completed)
	'\u5728': {}, // zai (at/in)
	'\u662f': {}, // shi (is)
	'\u6211': {}, // wo (I)
	'\u4f60': {}, // ni (you)
	'\u4ed6': {}, // ta (he)
	'\u5979': {}, // ta (she)
	'\u5b83': {}, // ta (it)
	'\u548c': {}, // he (and)
	'\u4e0e': {}, // yu (with/and)
	'\u53ca': {}, // ji (and)
	'\u6216': {}, // huo (or)
	'\u5c31': {}, // jiu (just/then)
	'\u90fd': {}, // dou (all)
	'\u800c': {}, // er (and/but)
	'\u4e5f': {}, // ye (also)
	'\u8fd8': {}, // hai (still)
	'\u5f88': {}, // hen (very)
	'\u592a': {}, // tai (too)
	'\u628a': {}, // ba (disposal)
	'\u88ab': {}, // bei (passive)
	'\u7ed9': {}, // gei (to/for)
	'\u8ba9': {}, // rang (let)
	'\u5411': {}, // xiang (toward)
	'\u4ece': {}, // cong (from)
	'\u5bf9': {}, // dui (toward)
	'\u4e3a': {}, // wei (for)
	'\u4e8e': {}, // yu (at/in)
	'\u4ee5': {}, // yi (by/with)
	'\u4e4b': {}, // zhi (of)
	'\u7740': {}, // zhe (aspect)
	'\u8fc7': {}, // guo (aspect)
	'\u5417': {}, // ma (question)
	'\u5462': {}, // ne (question)
	'\u5427': {}, // ba (suggestion)
	'\u554a': {}, // a (exclam)
	'\u5440': {}, // ya (exclam)
	'\u54e6': {}, // o (exclam)
	'\u5566': {}, // la (exclam)
	'\u4e48': {}, // me (particle)
	'\u5e76': {}, // bing (and)
	'\u4f46': {}, // dan (but)
	'\u5374': {}, // que (however)
	'\u6240': {}, // suo (nominalizer)
	'\u5230': {}, // dao (to/arrive)
	'\u5730': {}, // de (adverbial)
	'\u5f97': {}, // de (complement)
}

var cjkStopWords = map[string]struct{}{
	"\u6211\u4eec":       {},
	"\u4f60\u4eec":       {},
	"\u4ed6\u4eec":       {},
	"\u5979\u4eec":       {},
	"\u5b83\u4eec":       {},
	"\u81ea\u5df1":       {},
	"\u5927\u5bb6":       {},
	"\u522b\u4eba":       {},
	"\u8fd9\u4e2a":       {},
	"\u90a3\u4e2a":       {},
	"\u8fd9\u4e9b":       {},
	"\u90a3\u4e9b":       {},
	"\u8fd9\u91cc":       {},
	"\u90a3\u91cc":       {},
	"\u8fd9\u6837":       {},
	"\u90a3\u6837":       {},
	"\u8fd9\u4e48":       {},
	"\u90a3\u4e48":       {},
	"\u4ec0\u4e48":       {},
	"\u600e\u4e48":       {},
	"\u600e\u6837":       {},
	"\u5982\u4f55":       {},
	"\u4e3a\u4ec0\u4e48": {},
	"\u54ea\u91cc":       {},
	"\u54ea\u4e9b":       {},
	"\u54ea\u4e2a":       {},
	"\u591a\u5c11":       {},
	"\u591a\u4e45":       {},
	"\u53ef\u4ee5":       {},
	"\u80fd\u591f":       {},
	"\u80fd\u5426":       {},
	"\u9700\u8981":       {},
	"\u5e94\u8be5":       {},
	"\u5fc5\u987b":       {},
	"\u53ef\u80fd":       {},
	"\u5df2\u7ecf":       {},
	"\u6b63\u5728":       {},
	"\u5c06\u8981":       {},
	"\u76ee\u524d":       {},
	"\u73b0\u5728":       {},
	"\u4eca\u5929":       {},
	"\u6628\u5929":       {},
	"\u660e\u5929":       {},
	"\u6700\u8fd1":       {},
	"\u521a\u624d":       {},
	"\u4ee5\u540e":       {},
	"\u4e4b\u524d":       {},
	"\u4e4b\u540e":       {},
	"\u65f6\u5019":       {},
	"\u4e00\u4e0b":       {},
	"\u4e00\u4e9b":       {},
	"\u4e00\u70b9":       {},
	"\u4e00\u4e2a":       {},
	"\u4e00\u79cd":       {},
	"\u4e00\u6837":       {},
	"\u4e00\u8d77":       {},
	"\u4e00\u76f4":       {},
	"\u4e00\u822c":       {},
	"\u975e\u5e38":       {},
	"\u6bd4\u8f83":       {},
	"\u8fdb\u884c":       {},
	"\u5904\u7406":       {},
	"\u76f8\u5173":       {},
	"\u60c5\u51b5":       {},
	"\u95ee\u9898":       {},
	"\u4e1c\u897f":       {},
	"\u65b9\u9762":       {},
	"\u5730\u65b9":       {},
	"\u5185\u5bb9":       {},
	"\u4fe1\u606f":       {},
	"\u56e0\u4e3a":       {},
	"\u6240\u4ee5":       {},
	"\u4f46\u662f":       {},
	"\u5982\u679c":       {},
	"\u6216\u8005":       {},
	"\u8fd8\u662f":       {},
	"\u7136\u540e":       {},
	"\u5c31\u662f":       {},
	"\u4e0d\u662f":       {},
	"\u6ca1\u6709":       {},
	"\u662f\u4e0d\u662f": {},
	"\u6709\u6ca1\u6709": {},
	"\u4ee5\u53ca":       {},
	"\u5173\u4e8e":       {},
	"\u901a\u8fc7":       {},
	"\u6839\u636e":       {},
	"\u6309\u7167":       {},
	"\u5bf9\u4e8e":       {},
	"\u7531\u4e8e":       {},
	"\u56e0\u6b64":       {},
	"\u4e0d\u8fc7":       {},
	"\u867d\u7136":       {},
	"\u7ee7\u7eed":       {},
	"\u5f00\u59cb":       {},
	"\u5b8c\u6210":       {},
	"\u786e\u8ba4":       {},
	"\u67e5\u770b":       {},
	"\u8ba8\u8bba":       {},
	"\u6c9f\u901a":       {},
	"\u4e86\u89e3":       {},
	"\u89c9\u5f97":       {},
	"\u611f\u89c9":       {},
	"\u5e0c\u671b":       {},
	"\u60f3\u8981":       {},
	"\u770b\u770b":       {},
	"\u804a\u804a":       {},
	"\u8c22\u8c22":       {},
	"\u611f\u8c22":       {},
	"\u597d\u7684":       {},
	"\u6536\u5230":       {},
	"\u660e\u767d":       {},
	"\u77e5\u9053":       {},
	"\u54c8\u54c8":       {},
	"\u55ef\u55ef":       {},
	"\u6ca1\u95ee\u9898": {},
	"\u8bf7\u95ee":       {},
	"\u9ebb\u70e6":       {},
	"\u5e2e\u5fd9":       {},
	"\u5e2e\u6211":       {},
	"\u662f\u5426":       {},
	"\u5176\u5b9e":       {},
	"\u5927\u6982":       {},
	"\u57fa\u672c":       {},
	"\u4e3b\u8981":       {},
	"\u4f1a\u8bae":       {},
	"\u8bb0\u5f55":       {},
	"\u7b14\u8bb0":       {},
	"\u4efb\u52a1":       {},
	"\u76ee\u6807":       {},
	"\u5de5\u4f5c":       {},
	"\u4e8b\u9879":       {},
	"\u65e5\u7a0b":       {},
	"\u63d0\u9192":       {},
	"\u6d88\u606f":       {},
	"\u52a8\u6001":       {},
	"\u70b9\u5b50":       {},
	"\u968f\u624b\u8bb0": {},
	"\u5de5\u4f5c\u9879": {},
	"\u4e2a\u4eba":       {},
	"\u672c\u5730":       {},
	"\u7cfb\u7edf":       {},
	"\u9ed8\u8ba4":       {},
	"\u66f4\u65b0":       {},
	"\u68c0\u67e5":       {},
	"\u6d4b\u8bd5":       {},
}

var lowSignalChatPhrases = map[string]struct{}{
	"ok":                 {},
	"okay":               {},
	"yes":                {},
	"no":                 {},
	"yep":                {},
	"nope":               {},
	"sure":               {},
	"thanks":             {},
	"thank you":          {},
	"thx":                {},
	"ty":                 {},
	"got it":             {},
	"sounds good":        {},
	"lgtm":               {},
	"nice":               {},
	"cool":               {},
	"great":              {},
	"done":               {},
	"ping":               {},
	"test":               {},
	"hello":              {},
	"hi":                 {},
	"hey":                {},
	"\u597d\u7684":       {},
	"\u597d\u6ef4":       {},
	"\u597d\u561e":       {},
	"\u597d\u5427":       {},
	"\u6536\u5230":       {},
	"\u660e\u767d":       {},
	"\u660e\u767d\u4e86": {},
	"\u4e86\u89e3":       {},
	"\u4e86\u89e3\u4e86": {},
	"\u77e5\u9053\u4e86": {},
	"\u8c22\u8c22":       {},
	"\u611f\u8c22":       {},
	"\u591a\u8c22":       {},
	"\u8f9b\u82e6\u4e86": {},
	"\u6ca1\u95ee\u9898": {},
	"\u53ef\u4ee5":       {},
	"\u884c":             {},
	"\u55ef":             {},
	"\u55ef\u55ef":       {},
	"\u54e6":             {},
	"\u54e6\u54e6":       {},
	"\u54c8\u54c8":       {},
	"\u54c8\u54c8\u54c8": {},
	"\u6d4b\u8bd5":       {},
	"\u4f60\u597d":       {},
	"\u5728\u5417":       {},
}

var actionableIntentCuesZH = []string{
	"\u4f18\u5316",
	"\u4fee\u590d",
	"\u89e3\u51b3",
	"\u963b\u585e",
	"\u5361\u70b9",
	"\u62a5\u9519",
	"\u5931\u8d25",
	"\u8d85\u65f6",
	"\u592a\u6162",
	"\u4e0d\u597d\u7528",
	"\u4e0dwork",
	"\u5efa\u8bae",
	"\u8ba1\u5212",
	"\u9700\u8981",
	"\u5e94\u8be5",
	"\u91cd\u6784",
	"\u5347\u7ea7",
	"\u4e0a\u7ebf",
	"\u53d1\u5e03",
	"\u68b3\u7406",
	"\u8865\u5145",
	"\u81ea\u52a8\u5316",
	"\u8c03\u7814",
	"\u5bf9\u6bd4",
	"\u8bc4\u4f30",
	"\u9a8c\u6536",
	"\u540c\u6b65",
	"\u9002\u914d",
	"\u517c\u5bb9",
	"\u98ce\u9669",
	"\u7f3a\u53e3",
	"\u9057\u6f0f",
	"\u91cd\u590d",
	"\u60f3\u6cd5",
	"\u70b9\u5b50",
	"\u65b9\u6848",
	"\u8bbe\u8ba1",
	"\u67b6\u6784",
	"\u6027\u80fd",
	"\u5ef6\u8fdf",
	"\u7a33\u5b9a",
	"\u76d1\u63a7",
	"\u544a\u8b66",
}

var actionableIntentCuesEN = []string{
	"fix",
	"bug",
	"error",
	"fail",
	"failed",
	"broken",
	"slow",
	"blocked",
	"blocker",
	"optimize",
	"improve",
	"refactor",
	"upgrade",
	"ship",
	"release",
	"automate",
	"investigate",
	"evaluate",
	"design",
	"proposal",
	"plan",
	"todo",
	"follow up",
	"followup",
	"missing",
	"risk",
	"gap",
	"retry",
	"flaky",
	"timeout",
	"latency",
}

var selfGeneratedPromptPrefixes = []string{
	"[goal steer",
	"explore this local idea spark",
	"[\u76ee\u6807\u8f6c\u5411",
	"\u8bf7\u56f4\u7ed5\u8fd9\u6761\u672c\u5730\u70b9\u5b50\u5c55\u5f00\u8c03\u7814",
}
