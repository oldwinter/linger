import low from "./mini-32.webp";
import high from "./mini-64.webp";
import { tile } from "./mini-atlas";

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
