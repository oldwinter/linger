/**
 * Zero-dependency bilingual EN/ZH, Pinyin/initials, and multi-token search
 * engine for the Command Palette. Strictly O(n) linear scanning with zero
 * backtracking regular expressions and full UTF-16 surrogate-pair safety.
 */

const MAX_DISTINCT_QUERY_TOKENS = 16;
const MAX_PINYIN_CACHE_SIZE = 4096;

/**
 * CLDR zh-CN-u-co-pinyin first-character boundaries for Latin initials A-Z
 * (excluding I, U, V which have no Mandarin initials).
 */
const PINYIN_BOUNDARIES: readonly (readonly [letter: string, char: string])[] =
  [
    ["a", "\u963f"],
    ["b", "\u516b"],
    ["c", "\u5693"],
    ["d", "\u54d2"],
    ["e", "\u59b8"],
    ["f", "\u53d1"],
    ["g", "\u65ee"],
    ["h", "\u54c8"],
    ["j", "\u4e0c"],
    ["k", "\u5494"],
    ["l", "\u5783"],
    ["m", "\u5988"],
    ["n", "\u62ff"],
    ["o", "\u54e6"],
    ["p", "\u556a"],
    ["q", "\u4e03"],
    ["r", "\u5465"],
    ["s", "\u6492"],
    ["t", "\u4ed6"],
    ["w", "\u6316"],
    ["x", "\u5915"],
    ["y", "\u4e2b"],
    ["z", "\u531d"],
  ];

/**
 * Compact fallback initials for high-frequency Han characters in case an
 * environment ships without zh-CN pinyin ICU collation.
 */
const FALLBACK_INITIALS: Readonly<Record<string, string>> = {
  "\u98de": "f",
  "\u884c": "x",
  "\u6a21": "m",
  "\u5f0f": "s",
  "\u7edf": "t",
  "\u4e00": "y",
  "\u7f51": "w",
  "\u5173": "g",
  "\u8bed": "y",
  "\u97f3": "y",
  "\u8bbe": "s",
  "\u7f6e": "z",
  "\u6df1": "s",
  "\u8272": "s",
  "\u4e3b": "z",
  "\u9898": "t",
  "\u6e20": "q",
  "\u9053": "d",
  "\u4f34": "b",
  "\u4fa3": "l",
  "\u4fe1": "x",
  "\u4efb": "r",
  "\u5708": "q",
  "\u7edc": "l",
  "\u6307": "z",
  "\u54ea": "n",
  "\u95ee": "w",
  "\u56e2": "t",
  "\u961f": "d",
  "\u673a": "j",
  "\u5668": "q",
  "\u4eba": "r",
  "\u64cd": "c",
  "\u4f5c": "z",
  "\u56de": "h",
  "\u6267": "z",
  "\u6d3b": "h",
  "\u52a8": "d",
  "\u52a9": "z",
  "\u624b": "s",
  "\u77e5": "z",
  "\u8bc6": "s",
  "\u5e93": "k",
};

let pinyinCollator: Intl.Collator | null | undefined;
const pinyinInitialCache = new Map<number, string>();

function getPinyinCollator(): Intl.Collator | null {
  if (pinyinCollator !== undefined) return pinyinCollator;
  try {
    const candidate = new Intl.Collator("zh-CN-u-co-pinyin");
    // Verify ICU actually supports pinyin ordering rather than codepoint order.
    if (
      candidate.compare("\u963f", "\u516b") < 0 &&
      candidate.compare("\u516b", "\u5693") < 0 &&
      candidate.compare("\u98de", "\u53d1") >= 0 &&
      candidate.compare("\u98de", "\u65ee") < 0
    ) {
      pinyinCollator = candidate;
      return candidate;
    }
  } catch {
    // Fall through to compact fallback map.
  }
  pinyinCollator = null;
  return null;
}

function isCjkHanCodePoint(code: number): boolean {
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x20000 && code <= 0x2ebef)
  );
}

/** True when `text` contains at least one CJK Han ideograph. */
export function containsCjkHan(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code !== undefined && isCjkHanCodePoint(code)) {
      return true;
    }
  }
  return false;
}

/**
 * Backend search query gate: allows 1-character CJK Han queries (e.g. a single
 * Chinese character) while keeping pure ASCII queries gated at `minLength`.
 */
export function meetsBackendQueryLength(
  query: string,
  minLength: number,
): boolean {
  const trimmed = query.trim();
  if (!trimmed) return false;
  if (trimmed.length >= minLength) return true;
  return containsCjkHan(trimmed);
}

function isAsciiLetterOrDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a)
  );
}

function isAsciiAlphanumericToken(token: string): boolean {
  if (!token) return false;
  for (let i = 0; i < token.length; i += 1) {
    if (!isAsciiLetterOrDigit(token.charCodeAt(i))) return false;
  }
  return true;
}

function isWhitespaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x0c ||
    code === 0x0b ||
    code === 0xa0 ||
    code === 0x3000
  );
}

/**
 * Splits a normalized query into distinct non-empty whitespace-separated tokens
 * in a single O(n) pass with no regular-expression backtracking.
 */
export function tokenizeSearchQuery(query: string): readonly string[] {
  if (!query) return [];
  const tokens: string[] = [];
  const seen = new Set<string>();
  let start = -1;
  const pushToken = (end: number) => {
    if (start < 0 || end <= start) return;
    const token = query.slice(start, end);
    start = -1;
    if (!seen.has(token)) {
      seen.add(token);
      tokens.push(token);
    }
  };
  for (let i = 0; i < query.length; i += 1) {
    if (isWhitespaceCode(query.charCodeAt(i))) {
      pushToken(i);
      if (tokens.length >= MAX_DISTINCT_QUERY_TOKENS) return tokens;
    } else if (start < 0) {
      start = i;
    }
  }
  pushToken(query.length);
  return tokens;
}

function pinyinInitialForHan(ch: string, code: number): string {
  const cached = pinyinInitialCache.get(code);
  if (cached !== undefined) return cached;

  let initial = "";
  const collator = getPinyinCollator();
  if (collator && code >= 0x4e00 && code <= 0x9fff) {
    let low = 0;
    let high = PINYIN_BOUNDARIES.length - 1;
    let found = -1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (collator.compare(ch, PINYIN_BOUNDARIES[mid]![1]) >= 0) {
        found = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    if (found >= 0) {
      initial = PINYIN_BOUNDARIES[found]![0];
    }
  }
  if (!initial) {
    initial = FALLBACK_INITIALS[ch] ?? "";
  }
  if (pinyinInitialCache.size < MAX_PINYIN_CACHE_SIZE) {
    pinyinInitialCache.set(code, initial);
  }
  return initial;
}

/**
 * Extracts a compact lowercase pinyin-initial + ASCII-alphanumeric string for
 * dynamic CJK names (Rooms, Helpers, Documents) in a single O(n) code-point pass.
 */
export function toPinyinInitials(text: string): string {
  if (!text) return "";
  let out = "";
  let sawHan = false;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code === undefined) continue;
    if (isCjkHanCodePoint(code)) {
      const initial = pinyinInitialForHan(ch, code);
      if (initial) {
        out += initial;
        sawHan = true;
      }
    } else if (isAsciiLetterOrDigit(code)) {
      out += ch.toLowerCase();
    }
  }
  return sawHan ? out : "";
}

/**
 * Multi-token, bilingual, and pinyin-initial matcher.
 * Every space-separated token in `query` must match at least one candidate
 * string (directly via lowercase substring or via derived CJK pinyin initials).
 */
export function matchesMultiTokenQuery(
  rawQuery: string,
  values: ReadonlyArray<string | null | undefined>,
): boolean {
  const normalized = rawQuery.trim().toLocaleLowerCase();
  if (!normalized) return false;
  const tokens = tokenizeSearchQuery(normalized);
  if (tokens.length === 0) return false;

  const lowered: string[] = [];
  for (const value of values) {
    if (value) lowered.push(value.toLocaleLowerCase());
  }
  if (lowered.length === 0) return false;

  let initialsList: string[] | undefined;

  for (const token of tokens) {
    let matched = false;
    for (const candidate of lowered) {
      if (candidate.includes(token)) {
        matched = true;
        break;
      }
    }
    if (!matched && isAsciiAlphanumericToken(token)) {
      if (initialsList === undefined) {
        initialsList = [];
        for (const candidate of lowered) {
          const initials = toPinyinInitials(candidate);
          if (initials) initialsList.push(initials);
        }
      }
      for (const initials of initialsList) {
        if (initials.includes(token)) {
          matched = true;
          break;
        }
      }
    }
    if (!matched) return false;
  }
  return true;
}

/**
 * Compact curated bilingual EN/ZH + full pinyin + pinyin-initial alias table
 * covering built-in command palette actions, places, and settings destinations.
 */
export const COMMAND_PALETTE_ALIASES: Readonly<
  Record<string, readonly string[]>
> = {
  // Core commands
  "toggle-airgap": [
    "airgap",
    "flight mode",
    "airplane mode",
    "offline",
    "feixingmoshi",
    "feixing",
    "fxms",
    "lixian",
    "lx",
    "chunbendi",
    "duanwang",
    "\u98de\u884c\u6a21\u5f0f",
    "\u79bb\u7ebf",
    "\u7eaf\u672c\u5730",
  ],
  "cycle-theme": [
    "theme",
    "dark",
    "light",
    "black",
    "appearance",
    "zhuti",
    "shense",
    "qianse",
    "waiguan",
    "qiehuanzhuti",
    "qiehuanwaiguan",
    "zt",
    "ss",
    "qs",
    "wg",
    "qhzt",
    "\u4e3b\u9898",
    "\u6df1\u8272",
    "\u6d45\u8272",
    "\u5916\u89c2",
  ],
  "new-helper": [
    "xinjianzhushou",
    "zhushou",
    "xjzs",
    "zs",
    "\u65b0\u5efa\u52a9\u624b",
  ],
  "new-room": [
    "xinjianqunliao",
    "xinjian",
    "qunliao",
    "duihua",
    "xjql",
    "ql",
    "\u65b0\u5efa\u7fa4\u804a",
  ],
  "new-work-item": [
    "xinjianrenwu",
    "gongzuoxiang",
    "daiban",
    "xjrw",
    "gzx",
    "\u65b0\u5efa\u4efb\u52a1",
  ],
  "new-document": [
    "xinjianwendang",
    "wendang",
    "xjwd",
    "wd",
    "\u65b0\u5efa\u6587\u6863",
  ],
  "capture-spark": [
    "suji",
    "linggan",
    "dianzi",
    "sj",
    "lg",
    "dz",
    "\u901f\u8bb0",
    "\u7075\u611f",
  ],
  "new-goal": [
    "xinjianmubiao",
    "mubiao",
    "xjmb",
    "mb",
    "\u65b0\u5efa\u76ee\u6807",
  ],
  "open-action-center": [
    "shishizhongxin",
    "daichuli",
    "shenpi",
    "sszx",
    "dcl",
    "sp",
    "\u5b9e\u65f6\u4e2d\u5fc3",
  ],
  "toggle-sidebar": [
    "qiehuancebianlan",
    "cebianlan",
    "celan",
    "zhediecelan",
    "cbl",
    "cl",
    "\u4fa7\u8fb9\u680f",
    "\u4fa7\u680f",
  ],
  "interface-mode-expert": [
    "gongchengmoshi",
    "gongcheng",
    "gcms",
    "zhuanjiamoshi",
    "zhuanjia",
    "zjms",
    "\u5de5\u7a0b\u6a21\u5f0f",
    "\u4e13\u5bb6\u6a21\u5f0f",
  ],
  "interface-mode-simple": [
    "richangmoshi",
    "richang",
    "rcms",
    "jijianmoshi",
    "jijian",
    "jjms",
    "\u65e5\u5e38\u6a21\u5f0f",
    "\u6781\u7b80\u6a21\u5f0f",
  ],
  "organize-crew": [
    "zhenglibandi",
    "bandi",
    "zlbd",
    "bd",
    "\u6574\u7406\u73ed\u5e95",
  ],
  "pair-phone": ["peiduishouji", "shouji", "pdsj", "\u914d\u5bf9\u624b\u673a"],
  "open-guide": [
    "xinshouyindao",
    "yindao",
    "xsyd",
    "yd",
    "\u65b0\u624b\u5f15\u5bfc",
  ],
  "core-modules": [
    "hexinmokuai",
    "mokuai",
    "hxmk",
    "mk",
    "\u6838\u5fc3\u6a21\u5757",
    "\u8bbe\u7f6e",
  ],
  // Core navigation places
  dashboard: ["renwu", "yibiaopan", "kanban", "rw", "ybp", "kb"],
  routines: ["zidonghua", "dingshi", "zdh", "ds"],
  library: ["ziliaoku", "wenjian", "wendang", "zlk", "wj", "wd"],
  moments: ["dongtai", "maibo", "ribao", "dt", "mb"],
  ideas: ["dianzi", "linggan", "xiangfa", "dz", "lg"],
  goals: ["mubiao", "jihua", "mb", "jh"],
  meetings: ["huiyi", "luyin", "zhuanxie", "hy", "ly"],
  wiki: ["zhishiku", "jiyi", "zsk", "jy"],
  briefing: ["jianbao", "zaobao", "diantai", "boke", "jb", "zb"],
  radio: ["yuanfangdianbo", "diqiu", "diantai", "yfdb", "dq"],
  studio: ["gongzuoshi", "gzs"],
  connectors: ["lianjieqi", "yingyong", "jicheng", "ljq"],
  messages: ["xiaoxi", "duihua", "liaotian", "xx", "dh", "lt"],
  "daily-review": ["meirihuigu", "jinri", "suishouji", "mrhg", "ssj"],
  "who-is-awake": ["zaixian", "keyong", "zx"],
  "catch-up": ["kuaisuliulan", "weidu", "ksl", "wd"],
  "surprise-room": ["suijiguangguang", "suiji", "sjgg", "sj"],
  // Built-in settings places
  settings: [
    "shezhi",
    "tongyong",
    "zhanghao",
    "pianhao",
    "yuyan",
    "sz",
    "ty",
    "\u8bbe\u7f6e",
    "\u901a\u7528\u8bbe\u7f6e",
  ],
  "my-rules": ["wodeguize", "guize", "wdgz", "gz", "\u8bbe\u7f6e"],
  shortcuts: ["kuaijiejian", "jianpan", "rejian", "kjj", "rj", "\u8bbe\u7f6e"],
  computers: [
    "diannao",
    "bendidiannao",
    "shebei",
    "dn",
    "bddn",
    "\u8bbe\u7f6e",
  ],
  phones: [
    "shouji",
    "yidongduan",
    "peidui",
    "zhongji",
    "sj",
    "pd",
    "\u8bbe\u7f6e",
  ],
  models: ["moxing", "damoxing", "bendimoxing", "mx", "bdmx", "\u8bbe\u7f6e"],
  "system-models": [
    "houtaimoxing",
    "xitongmoxing",
    "morenmoxing",
    "htmx",
    "xtmx",
    "\u8bbe\u7f6e",
  ],
  voice: [
    "yuyin",
    "yuyinshezhi",
    "langdu",
    "tingxie",
    "maikefeng",
    "yy",
    "yysz",
    "ld",
    "\u8bed\u97f3\u8bbe\u7f6e",
    "\u8bbe\u7f6e",
  ],
  services: ["disanfang", "fuwu", "miyao", "dsf", "fw", "\u8bbe\u7f6e"],
  system: [
    "xitong",
    "zhenduan",
    "rizhi",
    "zhuangtai",
    "xt",
    "zd",
    "\u8bbe\u7f6e",
  ],
  resources: ["ziyuan", "neicun", "jincheng", "qingli", "zy", "nc"],
  "privacy-router": [
    "yinsi",
    "yinsiqizha",
    "qizha",
    "shengqian",
    "ys",
    "ysqz",
    "qz",
    "\u8bbe\u7f6e",
  ],
  labs: [
    "shiyan",
    "shiyanshi",
    "shiyanxinggongneng",
    "sy",
    "sys",
    "\u8bbe\u7f6e",
  ],
  about: ["guanyu", "banben", "gengxin", "gy", "bb", "\u8bbe\u7f6e"],
  "data-migration": [
    "shuju",
    "qianyi",
    "beifen",
    "daoru",
    "daochu",
    "sjqy",
    "qy",
    "\u8bbe\u7f6e",
  ],
  recovery: [
    "bendijingxiang",
    "jingxiang",
    "shiguangji",
    "kuaizhao",
    "huigun",
    "bdjx",
    "sgj",
    "\u8bbe\u7f6e",
  ],
  "evolution-atlas": ["jinhuaditu", "jinhuaxingtu", "jhdt", "jhxt"],
  wrapped: ["nianduhuigu", "nianduzongjie", "ndhg", "ndzj"],
  // Derived settings places
  "settings-gateway": [
    "unified gateway",
    "gateway",
    "tongyiwangguan",
    "wangguan",
    "tywg",
    "wg",
    "api",
    "\u7edf\u4e00\u7f51\u5173",
    "\u7f51\u5173",
    "\u8bbe\u7f6e",
  ],
  "settings-mcp": [
    "mcp",
    "kuozhan",
    "fuwuqi",
    "kz",
    "\u6269\u5c55",
    "\u8bbe\u7f6e",
  ],
  "settings-skills": [
    "skills",
    "skill",
    "jineng",
    "jn",
    "\u6280\u80fd",
    "\u8bbe\u7f6e",
  ],
  "settings-tools": [
    "tools",
    "gongju",
    "kuozhan",
    "gj",
    "\u5de5\u5177",
    "\u8bbe\u7f6e",
  ],
  "settings-web-search": [
    "web search",
    "search",
    "tavily",
    "brave",
    "exa",
    "firecrawl",
    "duckduckgo",
    "wangluosousuo",
    "wangyesousuo",
    "sousuo",
    "wlss",
    "wyss",
    "ss",
    "\u7f51\u7edc\u641c\u7d22",
    "\u7f51\u9875\u641c\u7d22",
    "\u641c\u7d22",
    "\u641c\u7d22\u5f15\u64ce",
    "\u8bbe\u7f6e",
  ],
  "settings-tool-web-search": [
    "web search",
    "search",
    "tavily",
    "brave",
    "exa",
    "firecrawl",
    "duckduckgo",
    "wangluosousuo",
    "wangyesousuo",
    "sousuo",
    "wlss",
    "wyss",
    "ss",
    "\u7f51\u7edc\u641c\u7d22",
    "\u7f51\u9875\u641c\u7d22",
    "\u641c\u7d22",
    "\u641c\u7d22\u5f15\u64ce",
    "\u8bbe\u7f6e",
  ],
  "settings-channels": [
    "channels",
    "qudao",
    "weixin",
    "feishu",
    "dingding",
    "qd",
    "wx",
    "fs",
    "dd",
    "\u6e20\u9053",
    "\u8bbe\u7f6e",
  ],
  "settings-companion": [
    "companion",
    "banlv",
    "yidongduanbanlv",
    "bl",
    "\u4f34\u4fa3",
    "\u79fb\u52a8\u7aef\u4f34\u4fa3",
    "\u8bbe\u7f6e",
  ],
  "settings-trust-network": [
    "trust network",
    "trusted network",
    "xinrenquan",
    "xinrenquanwangluo",
    "xrq",
    "xrqwl",
    "\u4fe1\u4efb\u5708",
    "\u4fe1\u4efb\u5708\u7f51\u7edc",
    "\u8bbe\u7f6e",
  ],
  "settings-point-chat": [
    "point chat",
    "point & chat",
    "point-chat",
    "zhinawenna",
    "znwn",
    "\u6307\u54ea\u95ee\u54ea",
    "\u8bbe\u7f6e",
  ],
  "settings-team-bots": [
    "team bots",
    "bots",
    "tuanduijiqiren",
    "jiqiren",
    "tdjqr",
    "jqr",
    "\u56e2\u961f\u673a\u5668\u4eba",
    "\u673a\u5668\u4eba",
    "\u8bbe\u7f6e",
  ],
  "settings-enterprise": [
    "enterprise",
    "organization",
    "rbac",
    "qiye",
    "zuzhi",
    "qy",
    "\u4f01\u4e1a",
    "\u7ec4\u7ec7",
    "\u8bbe\u7f6e",
  ],
  "settings-system-network": [
    "network",
    "network activity",
    "airgap",
    "wangluohuodong",
    "wangluo",
    "wlhd",
    "wl",
    "\u7f51\u7edc\u6d3b\u52a8",
    "\u7f51\u7edc",
    "\u8bbe\u7f6e",
  ],
  "settings-action-receipts": [
    "action receipts",
    "receipts",
    "caozuohuizhi",
    "huizhi",
    "czhz",
    "hz",
    "\u64cd\u4f5c\u56de\u6267",
    "\u56de\u6267",
    "\u8bbe\u7f6e",
  ],
};

/** Appends curated bilingual & pinyin aliases for a known command/place ID. */
export function aliasesForItemId(id: string): readonly string[] {
  return COMMAND_PALETTE_ALIASES[id] ?? [];
}
