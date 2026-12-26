import model0 from "./assets/bot-orca-butler.glb?url";
import portrait0 from "./assets/portraits/orca-butler.webp?url";
import model1 from "./assets/bot-blue-puppy.glb?url";
import portrait1 from "./assets/portraits/blue-puppy.webp?url";
import model2 from "./assets/bot-mint-robot.glb?url";
import portrait2 from "./assets/portraits/mint-robot.webp?url";
import model3 from "./assets/bot-green-owl.glb?url";
import portrait3 from "./assets/portraits/green-owl.webp?url";
import model4 from "./assets/bot-navy-penguin.glb?url";
import portrait4 from "./assets/portraits/navy-penguin.webp?url";
import model5 from "./assets/bot-calico-cat.glb?url";
import portrait5 from "./assets/portraits/calico-cat.webp?url";
import model6 from "./assets/bot-purple-rabbit.glb?url";
import portrait6 from "./assets/portraits/purple-rabbit.webp?url";
import model7 from "./assets/bot-orange-cat.glb?url";
import portrait7 from "./assets/portraits/orange-cat.webp?url";
import model8 from "./assets/bot-panda-editor.glb?url";
import portrait8 from "./assets/portraits/panda-editor.webp?url";
import model9 from "./assets/bot-gold-shiba.glb?url";
import portrait9 from "./assets/portraits/gold-shiba.webp?url";
import model10 from "./assets/bot-capybara.glb?url";
import portrait10 from "./assets/portraits/capybara.webp?url";
import model11 from "./assets/bot-red-fox.glb?url";
import portrait11 from "./assets/portraits/red-fox.webp?url";
import model12 from "./assets/bot-red-panda.glb?url";
import portrait12 from "./assets/portraits/red-panda.webp?url";
import model13 from "./assets/bot-black-cat.glb?url";
import portrait13 from "./assets/portraits/black-cat.webp?url";
import model14 from "./assets/bot-polar-bear.glb?url";
import portrait14 from "./assets/portraits/polar-bear.webp?url";
import model15 from "./assets/bot-brown-bear.glb?url";
import portrait15 from "./assets/portraits/brown-bear.webp?url";
import model16 from "./assets/worker-claude.glb?url";
import portrait16 from "./assets/portraits/claude.webp?url";
import model17 from "./assets/worker-codex.glb?url";
import portrait17 from "./assets/portraits/codex.webp?url";
import model18 from "./assets/worker-antigravity.glb?url";
import portrait18 from "./assets/portraits/antigravity.webp?url";
import model19 from "./assets/worker-kimi.glb?url";
import portrait19 from "./assets/portraits/kimi.webp?url";
import model20 from "./assets/worker-opencode.glb?url";
import portrait20 from "./assets/portraits/opencode.webp?url";
import model21 from "./assets/worker-gemini.glb?url";
import portrait21 from "./assets/portraits/gemini.webp?url";
export const outfits = {
  "orca-butler": { model: model0, portrait: portrait0 },
  "blue-puppy": { model: model1, portrait: portrait1 },
  "mint-robot": { model: model2, portrait: portrait2 },
  "green-owl": { model: model3, portrait: portrait3 },
  "navy-penguin": { model: model4, portrait: portrait4 },
  "calico-cat": { model: model5, portrait: portrait5 },
  "purple-rabbit": { model: model6, portrait: portrait6 },
  "orange-cat": { model: model7, portrait: portrait7 },
  "panda-editor": { model: model8, portrait: portrait8 },
  "gold-shiba": { model: model9, portrait: portrait9 },
  capybara: { model: model10, portrait: portrait10 },
  "red-fox": { model: model11, portrait: portrait11 },
  "red-panda": { model: model12, portrait: portrait12 },
  "black-cat": { model: model13, portrait: portrait13 },
  "polar-bear": { model: model14, portrait: portrait14 },
  "brown-bear": { model: model15, portrait: portrait15 },
  claude: { model: model16, portrait: portrait16 },
  codex: { model: model17, portrait: portrait17 },
  antigravity: { model: model18, portrait: portrait18 },
  kimi: { model: model19, portrait: portrait19 },
  opencode: { model: model20, portrait: portrait20 },
  gemini: { model: model21, portrait: portrait21 },
} as const;
export type Outfit = keyof typeof outfits;
const signatures: Record<string, Outfit> = {
  cursor: "black-cat",
  dsh: "navy-penguin",
  hermes: "gold-shiba",
  pi: "red-fox",
};
export function uniform(id: string, engine: string, lead: boolean): Outfit {
  if (lead) return "orca-butler";
  if (Object.hasOwn(signatures, engine)) return signatures[engine]!;
  if (Object.hasOwn(outfits, engine)) return engine as Outfit;
  const pool = Object.keys(outfits).slice(1, 16) as Outfit[];
  let hash = 0;
  for (const c of id) hash = (Math.imul(31, hash) + c.charCodeAt(0)) >>> 0;
  return pool[hash % pool.length]!;
}
