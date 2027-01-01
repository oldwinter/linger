import type { FactoryMascotPersona } from "./factory-model";

const SVG_NS = "http://www.w3.org/2000/svg";

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function mascotBodyPath(
  shape: FactoryMascotPersona["shape"],
): string | null {
  switch (shape) {
    case "cube":
      return null;
    case "hex":
      return "M32 10 L51 20 C53 21 54 23 54 26 L54 42 C54 45 53 47 51 48 L32 56 L13 48 C11 47 10 45 10 42 L10 26 C10 23 11 21 13 20 Z";
    case "drop":
      return "M32 9 C42 21 53 31 53 41 C53 51 44 56 32 56 C20 56 11 51 11 41 C11 31 22 21 32 9 Z";
    case "octo":
      return "M12 34 C12 20 21 12 32 12 C43 12 52 20 52 34 C52 44 54 51 48 54 C44 56 41 51 38 54 C35 56 33 52 32 52 C31 52 29 56 26 54 C23 51 20 56 16 54 C10 51 12 44 12 34 Z";
    case "ghost":
      return "M13 33 C13 19 21 12 32 12 C43 12 51 19 51 33 L51 51 C51 54 47 55 44 52 C41 49 38 55 32 53 C26 55 23 49 20 52 C17 55 13 54 13 51 Z";
    case "star":
      return "M32 10 C37 10 40 16 45 18 C50 20 55 24 53 30 C51 36 53 43 49 48 C45 54 38 55 32 55 C26 55 19 54 15 48 C11 43 13 36 11 30 C9 24 14 20 19 18 C24 16 27 10 32 10 Z";
    case "cloud":
      return "M21 53 C14 53 10 48 10 41 C10 36 13 32 17 30 C17 20 24 13 33 13 C42 13 48 19 49 28 C53 30 55 35 55 40 C55 48 50 53 43 53 Z";
    case "bean":
      return "M12 37 C12 22 20 14 33 14 C46 14 53 23 53 36 C53 48 45 55 32 55 C19 55 12 49 12 37 Z";
    case "blob":
      return "M11 35 C11 20 20 12 32 12 C44 12 53 20 53 35 C53 48 45 55 32 55 C19 55 11 48 11 35 Z";
  }
}

function createSvgNode(tag: string, attrs: Record<string, string>): SVGElement {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    el.setAttribute(key, value);
  }
  return el;
}

let imperativeGradCounter = 0;

/**
 * Builds an imperative SVG mascot DOM node for the fixed non-interactive
 * flight overlay without using `innerHTML`.
 */
export function createMascotSvgElement(
  persona: FactoryMascotPersona,
  size = 42,
  lookX = 0,
  lookY = 0,
): SVGSVGElement {
  imperativeGradCounter += 1;
  const gradId = `lx-fly-grad-${imperativeGradCounter}`;
  const px = clamp(lookX, -2.2, 2.2);
  const py = clamp(lookY, -1.8, 1.8);

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "lx-mascot-svg");
  svg.setAttribute("data-mascot-tone", persona.tone);
  if (persona.darkEyes) {
    svg.setAttribute("data-dark-eyes", "true");
  }
  svg.setAttribute("fill", "none");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 64 64");

  const defs = createSvgNode("defs", {});
  const grad = createSvgNode("radialGradient", {
    cx: "35%",
    cy: "28%",
    id: gradId,
    r: "72%",
  });
  grad.append(
    createSvgNode("stop", {
      offset: "0%",
      "stop-color": "var(--lx-mascot-light)",
    }),
    createSvgNode("stop", {
      offset: "56%",
      "stop-color": "var(--lx-mascot-main)",
    }),
    createSvgNode("stop", {
      offset: "100%",
      "stop-color": "var(--lx-mascot-dark)",
    }),
  );
  defs.appendChild(grad);
  svg.appendChild(defs);

  svg.appendChild(
    createSvgNode("ellipse", {
      cx: "32",
      cy: "57.5",
      fill: "var(--lx-mascot-shadow)",
      rx: "15",
      ry: "3.2",
    }),
  );

  const bodyPath = mascotBodyPath(persona.shape);
  if (bodyPath) {
    svg.appendChild(
      createSvgNode("path", { d: bodyPath, fill: `url(#${gradId})` }),
    );
  } else {
    svg.appendChild(
      createSvgNode("rect", {
        fill: `url(#${gradId})`,
        height: "40",
        rx: "14",
        width: "44",
        x: "10",
        y: "14",
      }),
    );
  }

  svg.appendChild(
    createSvgNode("ellipse", {
      cx: "25",
      cy: "22",
      fill: "var(--lx-mascot-specular)",
      rx: "7",
      ry: "3.6",
      transform: "rotate(-18 25 22)",
    }),
  );

  if (persona.acc === "crown") {
    svg.appendChild(
      createSvgNode("path", {
        d: "M22 15 L24 6 L31 11 L35 5 L39 11 L45 7 L43 16 Z",
        fill: "var(--lx-acc-crown)",
        stroke: "var(--lx-acc-crown-stroke)",
        "stroke-linejoin": "round",
        "stroke-width": "1.2",
      }),
    );
  } else if (persona.acc === "cap") {
    svg.append(
      createSvgNode("path", {
        d: "M17 21 C20 11 42 11 47 19 L55 21 C56 22 55 24 52 24 L17 22 Z",
        fill: "var(--lx-acc-cap)",
      }),
      createSvgNode("path", {
        d: "M22 15 C28 11 38 11 43 16",
        fill: "none",
        stroke: "var(--lx-acc-cap-hi)",
        "stroke-linecap": "round",
        "stroke-width": "2",
      }),
    );
  } else if (persona.acc === "bow") {
    svg.append(
      createSvgNode("path", {
        d: "M25 13 C20 8 16 14 22 17 Z M39 13 C44 8 48 14 42 17 Z",
        fill: "var(--lx-acc-bow)",
      }),
      createSvgNode("circle", {
        cx: "32",
        cy: "14.5",
        fill: "var(--lx-acc-bow-dot)",
        r: "3",
      }),
    );
  } else if (persona.acc === "leaf") {
    svg.appendChild(
      createSvgNode("path", {
        d: "M32 12 C32 6 39 4 43 6 C41 11 36 13 32 12 Z",
        fill: "var(--lx-acc-leaf)",
      }),
    );
  } else if (persona.acc === "antenna") {
    svg.append(
      createSvgNode("path", {
        d: "M32 13 L32 6",
        stroke: "var(--lx-mascot-dark)",
        "stroke-linecap": "round",
        "stroke-width": "2.4",
      }),
      createSvgNode("circle", {
        cx: "32",
        cy: "5.5",
        fill: "var(--lx-mascot-light)",
        r: "3.2",
      }),
    );
  } else if (persona.acc === "halo") {
    svg.appendChild(
      createSvgNode("ellipse", {
        cx: "32",
        cy: "8.5",
        fill: "none",
        rx: "11",
        ry: "3.2",
        stroke: "var(--lx-acc-halo)",
        "stroke-width": "2.2",
      }),
    );
  } else if (persona.acc === "tuft") {
    svg.appendChild(
      createSvgNode("path", {
        d: "M28 12 L31 5 L35 11 L39 7 L37 14",
        fill: "none",
        stroke: "var(--lx-acc-tuft)",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
        "stroke-width": "2.5",
      }),
    );
  }

  if (persona.acc === "shades") {
    const group = createSvgNode("g", {
      transform: `translate(${px * 0.7}, ${py * 0.6})`,
    });
    group.append(
      createSvgNode("rect", {
        fill: "var(--lx-acc-shades)",
        height: "9.5",
        rx: "3.2",
        width: "14",
        x: "16",
        y: "27",
      }),
      createSvgNode("rect", {
        fill: "var(--lx-acc-shades)",
        height: "9.5",
        rx: "3.2",
        width: "14",
        x: "34",
        y: "27",
      }),
      createSvgNode("path", {
        d: "M30 30.5 L34 30.5",
        stroke: "var(--lx-acc-shades)",
        "stroke-width": "2.4",
      }),
      createSvgNode("path", {
        d: "M19 30 L24 30",
        stroke: "var(--lx-acc-shades-glint)",
        "stroke-linecap": "round",
        "stroke-width": "1.6",
      }),
      createSvgNode("path", {
        d: "M37 30 L42 30",
        stroke: "var(--lx-acc-shades-glint)",
        "stroke-linecap": "round",
        "stroke-width": "1.6",
      }),
    );
    svg.appendChild(group);
  } else if (persona.acc === "glasses") {
    const group = createSvgNode("g", { class: "lx-eye-group" });
    group.append(
      createSvgNode("circle", {
        cx: String(25 + px),
        cy: String(33 + py),
        fill: "var(--lx-acc-glasses-lens)",
        r: "4.5",
        stroke: "var(--lx-acc-glasses-rim)",
        "stroke-width": "2",
      }),
      createSvgNode("circle", {
        cx: String(39 + px),
        cy: String(33 + py),
        fill: "var(--lx-acc-glasses-lens)",
        r: "4.5",
        stroke: "var(--lx-acc-glasses-rim)",
        "stroke-width": "2",
      }),
      createSvgNode("path", {
        d: "M29.5 33 L34.5 33",
        stroke: "var(--lx-acc-glasses-rim)",
        "stroke-width": "1.8",
      }),
      createSvgNode("ellipse", {
        cx: String(25 + px),
        cy: String(33 + py),
        fill: "var(--lx-mascot-eye)",
        rx: "1.6",
        ry: "2.2",
      }),
      createSvgNode("ellipse", {
        cx: String(39 + px),
        cy: String(33 + py),
        fill: "var(--lx-mascot-eye)",
        rx: "1.6",
        ry: "2.2",
      }),
    );
    svg.appendChild(group);
  } else {
    const group = createSvgNode("g", { class: "lx-eye-group" });
    group.append(
      createSvgNode("ellipse", {
        cx: String(25.5 + px),
        cy: String(33 + py),
        fill: "var(--lx-mascot-eye)",
        rx: "3.1",
        ry: "4.4",
      }),
      createSvgNode("ellipse", {
        cx: String(38.5 + px),
        cy: String(33 + py),
        fill: "var(--lx-mascot-eye)",
        rx: "3.1",
        ry: "4.4",
      }),
      createSvgNode("circle", {
        cx: String(26.2 + px * 1.15),
        cy: String(32 + py * 1.1),
        fill: "var(--lx-mascot-pupil)",
        r: "1.2",
      }),
      createSvgNode("circle", {
        cx: String(39.2 + px * 1.15),
        cy: String(32 + py * 1.1),
        fill: "var(--lx-mascot-pupil)",
        r: "1.2",
      }),
    );
    svg.appendChild(group);
  }

  return svg;
}
