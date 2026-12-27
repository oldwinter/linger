import low from "./mini-32.webp";
import high from "./mini-64.webp";

// The calibrated 9 by 9 sheets group families, unlike the interleaved picker.
export function tile(figure: string) {
  const match = /^(note|beat|band)_(0[1-9]|1\d|2[0-7])$/.exec(figure);
  if (!match) return;
  const index =
    ["note", "beat", "band"].indexOf(match[1]!) * 27 + Number(match[2]) - 1;
  return `${(index % 9) * 12.5}% ${Math.floor(index / 9) * 12.5}%`;
}

export default function PocketMini({
  figure,
  color,
  size = 32,
}: {
  figure: string;
  color?: string;
  size?: number;
}) {
  const backgroundPosition = tile(figure);
  if (!backgroundPosition) return null;
  return (
    <span
      aria-hidden="true"
      className="inline-block shrink-0 rounded-full align-middle"
      style={{
        width: size,
        height: size,
        backgroundColor:
          color && /^#?[\da-f]{6}$/i.test(color)
            ? "#" + color.replace(/^#/, "")
            : undefined,
        backgroundImage: `image-set(url("${low}") 1x, url("${high}") 2x)`,
        backgroundSize: "900% 900%",
        backgroundPosition,
        backgroundRepeat: "no-repeat",
      }}
    />
  );
}
