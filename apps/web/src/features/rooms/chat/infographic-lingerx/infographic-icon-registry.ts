import {
  Activity01Icon,
  AiBrain01Icon,
  Alert02Icon,
  Analytics01Icon,
  ArrowRight01Icon,
  Award01Icon,
  Book01Icon,
  Briefcase01Icon,
  Bug01Icon,
  Building01Icon,
  Calendar01Icon,
  ChartBarLineIcon,
  ChartLineData01Icon,
  CheckListIcon,
  CheckmarkBadge01Icon,
  Clock01Icon,
  CloudIcon,
  CodeIcon,
  CommandLineIcon,
  Compass01Icon,
  CpuIcon,
  DashboardSquare01Icon,
  Database01Icon,
  DollarCircleIcon,
  Download01Icon,
  FavouriteIcon,
  File01Icon,
  FireIcon,
  Flag01Icon,
  FlashIcon,
  Folder01Icon,
  GitBranchIcon,
  Globe02Icon,
  HierarchyCircle01Icon,
  Home01Icon,
  Idea01Icon,
  Image01Icon,
  InformationCircleIcon,
  Key01Icon,
  LaptopIcon,
  Layers01Icon,
  Leaf01Icon,
  Link01Icon,
  Location01Icon,
  LockIcon,
  Mail01Icon,
  Message01Icon,
  Notification01Icon,
  Package01Icon,
  PieChart01Icon,
  PlayCircleIcon,
  Refresh01Icon,
  RoboticIcon,
  Rocket01Icon,
  Search01Icon,
  ServerStack01Icon,
  Settings01Icon,
  Shield01Icon,
  ShoppingCart01Icon,
  SmartPhone01Icon,
  SparklesIcon,
  StarIcon,
  Target01Icon,
  TestTube01Icon,
  Tick02Icon,
  TrendingUpIcon,
  TrophyIcon,
  User02Icon,
  UserGroupIcon,
  WorkflowSquare01Icon,
  Wrench01Icon,
  ZapIcon,
} from "@hugeicons/core-free-icons";
import type { IconSvgElement } from "@/components/ui/icon";

/**
 * Empty local fallback icon returned on keyword misses so `@antv/infographic`
 * short-circuits before its remote `weavefox.cn` search fallback and degrades
 * cleanly to icon-free rendering with zero outbound network requests.
 */
export const EMPTY_FALLBACK_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"></svg>';

const LOCAL_ICON_MAP: Readonly<Record<string, IconSvgElement>> = Object.assign(
  Object.create(null) as Record<string, IconSvgElement>,
  {
    activity: Activity01Icon,
    agent: RoboticIcon,
    ai: AiBrain01Icon,
    alert: Alert02Icon,
    analytics: Analytics01Icon,
    architecture: Layers01Icon,
    arrow: ArrowRight01Icon,
    automation: WorkflowSquare01Icon,
    award: Award01Icon,
    bar: ChartBarLineIcon,
    bell: Notification01Icon,
    bolt: FlashIcon,
    book: Book01Icon,
    bot: RoboticIcon,
    box: Package01Icon,
    brain: AiBrain01Icon,
    branch: GitBranchIcon,
    briefcase: Briefcase01Icon,
    budget: DollarCircleIcon,
    bug: Bug01Icon,
    build: Wrench01Icon,
    building: Building01Icon,
    bulb: Idea01Icon,
    business: Briefcase01Icon,
    calendar: Calendar01Icon,
    cart: ShoppingCart01Icon,
    chart: ChartBarLineIcon,
    chat: Message01Icon,
    check: Tick02Icon,
    checklist: CheckListIcon,
    chip: CpuIcon,
    clock: Clock01Icon,
    cloud: CloudIcon,
    code: CodeIcon,
    coin: DollarCircleIcon,
    command: CommandLineIcon,
    compass: Compass01Icon,
    computer: LaptopIcon,
    config: Settings01Icon,
    cost: DollarCircleIcon,
    cpu: CpuIcon,
    dashboard: DashboardSquare01Icon,
    data: Database01Icon,
    database: Database01Icon,
    date: Calendar01Icon,
    deploy: Rocket01Icon,
    design: SparklesIcon,
    dev: CodeIcon,
    doc: File01Icon,
    document: File01Icon,
    dollar: DollarCircleIcon,
    done: CheckmarkBadge01Icon,
    download: Download01Icon,
    eco: Leaf01Icon,
    email: Mail01Icon,
    energy: ZapIcon,
    explore: Compass01Icon,
    fast: ZapIcon,
    feature: SparklesIcon,
    file: File01Icon,
    finance: DollarCircleIcon,
    fire: FireIcon,
    flag: Flag01Icon,
    flame: FireIcon,
    flash: FlashIcon,
    flow: WorkflowSquare01Icon,
    folder: Folder01Icon,
    gear: Settings01Icon,
    git: GitBranchIcon,
    global: Globe02Icon,
    globe: Globe02Icon,
    goal: Target01Icon,
    graph: ChartLineData01Icon,
    green: Leaf01Icon,
    grid: DashboardSquare01Icon,
    group: UserGroupIcon,
    growth: TrendingUpIcon,
    heart: FavouriteIcon,
    hierarchy: HierarchyCircle01Icon,
    home: Home01Icon,
    hot: FireIcon,
    idea: Idea01Icon,
    image: Image01Icon,
    info: InformationCircleIcon,
    insight: Idea01Icon,
    key: Key01Icon,
    kpi: Analytics01Icon,
    laptop: LaptopIcon,
    launch: Rocket01Icon,
    layers: Layers01Icon,
    leaf: Leaf01Icon,
    learn: Book01Icon,
    light: Idea01Icon,
    lightning: ZapIcon,
    line: ChartLineData01Icon,
    link: Link01Icon,
    list: CheckListIcon,
    location: Location01Icon,
    lock: LockIcon,
    magic: SparklesIcon,
    mail: Mail01Icon,
    map: Location01Icon,
    message: Message01Icon,
    metric: Analytics01Icon,
    milestone: Flag01Icon,
    mobile: SmartPhone01Icon,
    money: DollarCircleIcon,
    monitor: Activity01Icon,
    network: Globe02Icon,
    next: ArrowRight01Icon,
    notification: Notification01Icon,
    office: Building01Icon,
    ok: Tick02Icon,
    package: Package01Icon,
    people: UserGroupIcon,
    performance: ZapIcon,
    person: User02Icon,
    phone: SmartPhone01Icon,
    photo: Image01Icon,
    pie: PieChart01Icon,
    pin: Location01Icon,
    pipeline: WorkflowSquare01Icon,
    plan: Calendar01Icon,
    play: PlayCircleIcon,
    power: FlashIcon,
    privacy: Shield01Icon,
    process: WorkflowSquare01Icon,
    product: Package01Icon,
    profile: User02Icon,
    protect: Shield01Icon,
    pulse: Activity01Icon,
    quality: CheckmarkBadge01Icon,
    refresh: Refresh01Icon,
    release: Rocket01Icon,
    report: Analytics01Icon,
    research: Search01Icon,
    revenue: DollarCircleIcon,
    roadmap: Compass01Icon,
    robot: RoboticIcon,
    rocket: Rocket01Icon,
    run: PlayCircleIcon,
    safe: Shield01Icon,
    schedule: Calendar01Icon,
    science: TestTube01Icon,
    search: Search01Icon,
    security: Shield01Icon,
    server: ServerStack01Icon,
    settings: Settings01Icon,
    shield: Shield01Icon,
    ship: Rocket01Icon,
    shop: ShoppingCart01Icon,
    smartphone: SmartPhone01Icon,
    spark: SparklesIcon,
    sparkles: SparklesIcon,
    speed: ZapIcon,
    stack: Layers01Icon,
    star: StarIcon,
    start: PlayCircleIcon,
    stats: ChartBarLineIcon,
    step: ArrowRight01Icon,
    storage: Database01Icon,
    strategy: Target01Icon,
    success: CheckmarkBadge01Icon,
    sync: Refresh01Icon,
    system: ServerStack01Icon,
    target: Target01Icon,
    task: CheckListIcon,
    team: UserGroupIcon,
    tech: CpuIcon,
    terminal: CommandLineIcon,
    test: TestTube01Icon,
    time: Clock01Icon,
    timeline: Clock01Icon,
    tool: Wrench01Icon,
    tree: HierarchyCircle01Icon,
    trend: TrendingUpIcon,
    trending: TrendingUpIcon,
    trophy: TrophyIcon,
    trust: Shield01Icon,
    user: User02Icon,
    users: UserGroupIcon,
    verified: CheckmarkBadge01Icon,
    verify: CheckmarkBadge01Icon,
    warning: Alert02Icon,
    web: Globe02Icon,
    win: TrophyIcon,
    work: Briefcase01Icon,
    workflow: WorkflowSquare01Icon,
    world: Globe02Icon,
    wrench: Wrench01Icon,
    zap: ZapIcon,
  },
);

const SVG_ATTR_NAME_MAP: Readonly<Record<string, string>> = Object.assign(
  Object.create(null) as Record<string, string>,
  {
    clipPath: "clip-path",
    clipRule: "clip-rule",
    fillOpacity: "fill-opacity",
    fillRule: "fill-rule",
    strokeDasharray: "stroke-dasharray",
    strokeDashoffset: "stroke-dashoffset",
    strokeLinecap: "stroke-linecap",
    strokeLinejoin: "stroke-linejoin",
    strokeMiterlimit: "stroke-miterlimit",
    strokeOpacity: "stroke-opacity",
    strokeWidth: "stroke-width",
  },
);

const EXTERNAL_RESOURCE_PREFIX_RE =
  /^(?:https?:\/\/|\/\/|ref:(?:remote|url|search):|(?:data|javascript|vbscript|blob|file|ftp)\s*:)/i;

const ICON_NAMESPACE_PREFIX_RE =
  /^(?:icon|mdi|lucide|mingcute|heroicons|tabler|hugeicons|fa|ri|bi|ph|carbon|fluent|ant-design|material-symbols|solar|ic|uil|feather|octicons|simple-icons)[/:]/i;

const svgCache = new Map<IconSvgElement, string>();

function stripAsciiControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += value[i]!;
    }
  }
  return out;
}

export function isExternalResourceReference(value: string): boolean {
  return EXTERNAL_RESOURCE_PREFIX_RE.test(stripAsciiControlChars(value).trim());
}

function escapeXmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function serializeHugeiconToSvg(icon: IconSvgElement): string {
  const cached = svgCache.get(icon);
  if (cached) return cached;

  const elements: string[] = [];
  for (const [tag, rawAttrs] of icon) {
    if (!/^[a-zA-Z][a-zA-Z0-9-]*$/.test(tag)) continue;
    const attrs: string[] = [];
    for (const [key, rawValue] of Object.entries(rawAttrs)) {
      if (key === "key" || rawValue === undefined || rawValue === null) {
        continue;
      }
      const attrName = Object.hasOwn(SVG_ATTR_NAME_MAP, key)
        ? SVG_ATTR_NAME_MAP[key]!
        : key;
      if (!/^[a-zA-Z][a-zA-Z0-9:-]*$/.test(attrName)) continue;
      attrs.push(`${attrName}="${escapeXmlAttribute(String(rawValue))}"`);
    }
    elements.push(`<${tag} ${attrs.join(" ")} />`);
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none">${elements.join("")}</svg>`;
  svgCache.set(icon, svg);
  return svg;
}

function normalizeIconQuery(raw: string): string {
  let normalized = raw.trim().toLowerCase();
  while (ICON_NAMESPACE_PREFIX_RE.test(normalized)) {
    normalized = normalized.replace(ICON_NAMESPACE_PREFIX_RE, "");
  }
  return normalized;
}

/**
 * Resolves an infographic icon keyword (e.g. `rocket`, `mdi/chart-line`,
 * `lucide:shield-check`) to a static local Hugeicons SVG string. Returns `null`
 * for unknown keywords or blocked external URLs.
 */
export function resolveLocalInfographicIconSvg(query: string): string | null {
  const trimmed = query.trim();
  if (!trimmed || isExternalResourceReference(trimmed)) return null;

  const normalized = normalizeIconQuery(trimmed);
  if (!normalized) return null;

  const direct = Object.hasOwn(LOCAL_ICON_MAP, normalized)
    ? LOCAL_ICON_MAP[normalized]
    : undefined;
  if (direct) return serializeHugeiconToSvg(direct);

  const tokens = normalized.split(/[-_:/\s.]+/).filter(Boolean);
  for (const token of tokens) {
    const match = Object.hasOwn(LOCAL_ICON_MAP, token)
      ? LOCAL_ICON_MAP[token]
      : undefined;
    if (match) return serializeHugeiconToSvg(match);
  }

  return null;
}

export interface OfflineResourceConfig {
  readonly data?: string;
  readonly format?: string;
  readonly source?: string;
}

/**
 * Creates a 100% offline `@antv/infographic` resource loader. Matched icon
 * keywords render local static Hugeicons symbols; misses return an empty local
 * `<symbol>` so `@antv/infographic` never falls through to `weavefox.cn`.
 */
export function createOfflineInfographicResourceLoader<TResource>(
  loadSvgResource: (svg: string) => TResource | null,
): (config: OfflineResourceConfig) => Promise<TResource | null> {
  return async (config: OfflineResourceConfig) => {
    const rawQuery = typeof config.data === "string" ? config.data : "";
    const localSvg = resolveLocalInfographicIconSvg(rawQuery);
    return loadSvgResource(localSvg ?? EMPTY_FALLBACK_ICON_SVG);
  };
}
