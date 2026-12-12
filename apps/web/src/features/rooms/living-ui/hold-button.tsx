import { useEffect } from "react";
import { Button } from "@/components/ui/button";
export function HoldButton({
  children,
  onChange,
  held,
}: {
  children: string;
  onChange: (held: boolean) => void;
  held: boolean;
}) {
  useEffect(() => {
    function release() {
      onChange(false);
    }
    window.addEventListener("blur", release);
    document.addEventListener("visibilitychange", release);
    return () => {
      window.removeEventListener("blur", release);
      document.removeEventListener("visibilitychange", release);
      release();
    };
  }, [onChange]);
  return (
    <Button
      size="compact"
      aria-pressed={held}
      tone={held ? "primary" : "secondary"}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        onChange(true);
      }}
      onPointerUp={() => onChange(false)}
      onLostPointerCapture={() => onChange(false)}
      onPointerCancel={() => onChange(false)}
      onKeyDown={(e) => {
        if (e.key === " " || e.key === "Enter") {
          e.preventDefault();
          onChange(true);
        }
      }}
      onKeyUp={(e) => {
        if (e.key === " " || e.key === "Enter") onChange(false);
      }}
      onBlur={() => onChange(false)}
    >
      {children}
    </Button>
  );
}
