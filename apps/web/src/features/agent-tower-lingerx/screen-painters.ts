export const SCREEN_CELL_W = 256;
export const SCREEN_CELL_H = 144;

function drawRoundedBox(
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const radius = Math.min(r, w / 2, h / 2);
  c.beginPath();
  c.moveTo(x + radius, y);
  c.lineTo(x + w - radius, y);
  c.quadraticCurveTo(x + w, y, x + w, y + radius);
  c.lineTo(x + w, y + h - radius);
  c.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  c.lineTo(x + radius, y + h);
  c.quadraticCurveTo(x, y + h, x, y + h - radius);
  c.lineTo(x, y + radius);
  c.quadraticCurveTo(x, y, x + radius, y);
  c.closePath();
}

function paintChromeHeader(
  c: CanvasRenderingContext2D,
  bg: string,
  dotColor: string,
  barColor: string,
) {
  c.fillStyle = bg;
  c.fillRect(0, 0, SCREEN_CELL_W, 20);
  c.fillStyle = "rgba(255,255,255,0.06)";
  c.fillRect(0, 20, SCREEN_CELL_W, 1);
  c.fillStyle = dotColor;
  c.beginPath();
  c.arc(14, 10, 3.2, 0, Math.PI * 2);
  c.fill();
  c.fillStyle = barColor;
  drawRoundedBox(c, 24, 7.5, 52, 5, 2.5);
  c.fill();
  c.fillStyle = "rgba(180,196,220,0.22)";
  drawRoundedBox(c, 212, 7.5, 30, 5, 2.5);
  c.fill();
}

function paintRateBars(
  c: CanvasRenderingContext2D,
  time: number,
  seed: number,
  accent: string,
) {
  const baseX = 192;
  const baseY = 130;
  for (let b = 0; b < 6; b++) {
    const wave = 0.35 + 0.65 * Math.abs(Math.sin(time * 2.4 + b * 0.72 + seed));
    const h = Math.round(6 + wave * 18);
    c.fillStyle = b === 5 ? accent : "rgba(116, 198, 214, 0.42)";
    drawRoundedBox(c, baseX + b * 8, baseY - h, 5, h, 2);
    c.fill();
  }
}

function paintCodeEditorCell(
  c: CanvasRenderingContext2D,
  time: number,
  accent: string,
) {
  c.fillStyle = "#141b26";
  c.fillRect(0, 21, 28, SCREEN_CELL_H - 21);
  const scroll = (time * 0.65) % 1;
  const colors = [
    "rgba(112, 180, 250, 0.78)",
    "rgba(186, 199, 220, 0.56)",
    "rgba(72, 214, 173, 0.72)",
    "rgba(232, 184, 108, 0.62)",
    "rgba(154, 170, 194, 0.48)",
  ];
  for (let row = 0; row < 7; row++) {
    const y = 30 + row * 14;
    c.fillStyle = "rgba(148, 166, 194, 0.25)";
    c.fillRect(10, y + 1, 8, 3);
    const indent = (row % 3) * 12;
    const lineW =
      52 +
      ((row * 31 + Math.floor(time * 1.4)) % 86) * (row === 6 ? scroll : 1);
    c.fillStyle = colors[row % colors.length]!;
    drawRoundedBox(c, 36 + indent, y, Math.max(18, lineW), 5, 2);
    c.fill();
  }
  paintRateBars(c, time, 0.4, accent);
}

function paintReasoningStreamCell(c: CanvasRenderingContext2D, time: number) {
  const step = Math.floor(time * 1.2) % 4;
  for (let row = 0; row < 6; row++) {
    const y = 32 + row * 14;
    const active = row === step + 1;
    c.fillStyle = active ? "#48d6ad" : "rgba(148, 166, 194, 0.35)";
    c.fillRect(14, y + 1, 5, 4);
    const w = 72 + ((row * 29 + 19) % 96);
    c.fillStyle = active
      ? "rgba(226, 236, 248, 0.84)"
      : "rgba(164, 180, 204, 0.42)";
    drawRoundedBox(c, 26, y, w, 5, 2);
    c.fill();
  }
  c.fillStyle = "#1d2636";
  drawRoundedBox(c, 14, 122, 164, 6, 3);
  c.fill();
  const fillW = 36 + (((time * 28) % 128) | 0);
  c.fillStyle = "#5cb4f6";
  drawRoundedBox(c, 14, 122, fillW, 6, 3);
  c.fill();
  paintRateBars(c, time, 1.7, "#5cb4f6");
}

function paintSplitWorkbenchCell(
  c: CanvasRenderingContext2D,
  time: number,
  accent: string,
) {
  c.fillStyle = "#151c28";
  c.fillRect(0, 21, 66, SCREEN_CELL_H - 21);
  c.fillStyle = "rgba(255,255,255,0.06)";
  c.fillRect(66, 21, 1, SCREEN_CELL_H - 21);
  for (let i = 0; i < 6; i++) {
    const y = 32 + i * 16;
    const sel = i === Math.floor(time * 0.5) % 6;
    if (sel) {
      c.fillStyle = "rgba(72, 214, 173, 0.16)";
      drawRoundedBox(c, 8, y - 3, 50, 11, 3);
      c.fill();
    }
    c.fillStyle = sel ? "#6be3bf" : "rgba(160, 176, 200, 0.36)";
    drawRoundedBox(c, 14, y, 24 + ((i * 11) % 20), 4, 2);
    c.fill();
  }
  for (let row = 0; row < 6; row++) {
    const y = 32 + row * 15;
    const w = 54 + ((row * 37 + Math.floor(time * 2)) % 92);
    c.fillStyle =
      row % 2 === 0 ? "rgba(196, 210, 232, 0.58)" : "rgba(112, 180, 250, 0.52)";
    drawRoundedBox(c, 78, y, w, 5, 2);
    c.fill();
  }
  paintRateBars(c, time, 2.9, accent);
}

function paintSparklineCell(c: CanvasRenderingContext2D, time: number) {
  c.strokeStyle = "rgba(148, 166, 194, 0.14)";
  c.lineWidth = 1;
  for (let g = 0; g < 3; g++) {
    const gy = 36 + g * 18;
    c.beginPath();
    c.moveTo(14, gy);
    c.lineTo(242, gy);
    c.stroke();
  }
  c.strokeStyle = "#67b7f7";
  c.lineWidth = 2;
  c.beginPath();
  for (let s = 0; s <= 18; s++) {
    const sx = 14 + (s * 228) / 18;
    const sy =
      56 + Math.sin(time * 1.9 + s * 0.55) * 11 + Math.cos(s * 0.9) * 5;
    if (s === 0) c.moveTo(sx, sy);
    else c.lineTo(sx, sy);
  }
  c.stroke();
  for (let row = 0; row < 3; row++) {
    const y = 92 + row * 14;
    c.fillStyle = "rgba(164, 180, 204, 0.42)";
    drawRoundedBox(c, 14, y, 108 + ((row * 27) % 52), 5, 2);
    c.fill();
  }
  paintRateBars(c, time, 4.1, "#67b7f7");
}

function paintWorkingCell(
  c: CanvasRenderingContext2D,
  variant: number,
  time: number,
) {
  c.fillStyle = "#11161f";
  c.fillRect(0, 0, SCREEN_CELL_W, SCREEN_CELL_H);
  const accent = variant % 2 === 0 ? "#48d6ad" : "#67b7f7";
  paintChromeHeader(c, "#171e2b", accent, "rgba(196,210,232,0.34)");
  if (variant === 0) paintCodeEditorCell(c, time, accent);
  else if (variant === 1) paintReasoningStreamCell(c, time);
  else if (variant === 2) paintSplitWorkbenchCell(c, time, accent);
  else paintSparklineCell(c, time);
}

function paintNeedsYouCell(c: CanvasRenderingContext2D, time: number) {
  c.fillStyle = "#181512";
  c.fillRect(0, 0, SCREEN_CELL_W, SCREEN_CELL_H);
  const pulse = 0.55 + 0.35 * Math.sin(time * 2.6);
  paintChromeHeader(
    c,
    "#201b15",
    `rgba(242, 174, 64, ${(0.7 + pulse * 0.3).toFixed(2)})`,
    "rgba(235, 198, 138, 0.42)",
  );
  c.fillStyle = "#221d16";
  drawRoundedBox(c, 22, 34, 212, 92, 10);
  c.fill();
  c.strokeStyle = `rgba(235, 168, 62, ${(0.42 + pulse * 0.35).toFixed(2)})`;
  c.lineWidth = 2;
  drawRoundedBox(c, 22, 34, 212, 92, 10);
  c.stroke();

  c.strokeStyle = "#f0b44c";
  c.lineWidth = 2;
  c.beginPath();
  c.arc(50, 62, 7, Math.PI, 0);
  c.stroke();
  c.fillStyle = "#f0b44c";
  drawRoundedBox(c, 40, 62, 20, 15, 3);
  c.fill();

  c.fillStyle = "rgba(246, 232, 204, 0.82)";
  drawRoundedBox(c, 72, 54, 126, 6, 3);
  c.fill();
  c.fillStyle = "rgba(214, 194, 160, 0.44)";
  drawRoundedBox(c, 72, 67, 94, 5, 2.5);
  c.fill();

  c.fillStyle = "#e8a53c";
  drawRoundedBox(c, 72, 92, 68, 18, 9);
  c.fill();
  c.fillStyle = "#221d16";
  drawRoundedBox(c, 88, 99, 36, 4, 2);
  c.fill();

  c.strokeStyle = "rgba(214, 194, 160, 0.35)";
  c.lineWidth = 1.5;
  drawRoundedBox(c, 148, 92, 54, 18, 9);
  c.stroke();
}

function paintIdleCell(c: CanvasRenderingContext2D) {
  c.fillStyle = "#131924";
  c.fillRect(0, 0, SCREEN_CELL_W, SCREEN_CELL_H);
  paintChromeHeader(
    c,
    "#192130",
    "rgba(154, 174, 204, 0.48)",
    "rgba(148, 166, 194, 0.22)",
  );
  c.fillStyle = "#171f2d";
  drawRoundedBox(c, 22, 34, SCREEN_CELL_W - 44, 76, 8);
  c.fill();
  c.strokeStyle = "rgba(168, 186, 212, 0.14)";
  c.lineWidth = 1;
  drawRoundedBox(c, 22, 34, SCREEN_CELL_W - 44, 76, 8);
  c.stroke();
  c.fillStyle = "rgba(182, 198, 222, 0.36)";
  drawRoundedBox(c, 74, 58, 108, 6, 3);
  c.fill();
  c.fillStyle = "rgba(148, 166, 194, 0.22)";
  drawRoundedBox(c, 96, 74, 64, 4, 2);
  c.fill();
  c.fillStyle = "rgba(148, 166, 194, 0.16)";
  drawRoundedBox(c, 84, 88, 88, 4, 2);
  c.fill();
  c.fillStyle = "rgba(164, 180, 204, 0.18)";
  drawRoundedBox(c, 76, 124, 104, 5, 2.5);
  c.fill();
}

function paintDoneCell(c: CanvasRenderingContext2D) {
  c.fillStyle = "#111a17";
  c.fillRect(0, 0, SCREEN_CELL_W, SCREEN_CELL_H);
  paintChromeHeader(c, "#15211d", "#45cf92", "rgba(160,214,190,0.38)");
  c.fillStyle = "rgba(69, 207, 146, 0.16)";
  c.beginPath();
  c.arc(62, 78, 22, 0, Math.PI * 2);
  c.fill();
  c.strokeStyle = "#45cf92";
  c.lineWidth = 3;
  c.lineCap = "round";
  c.lineJoin = "round";
  c.beginPath();
  c.moveTo(52, 78);
  c.lineTo(59, 85);
  c.lineTo(73, 70);
  c.stroke();
  c.fillStyle = "rgba(196, 228, 212, 0.72)";
  drawRoundedBox(c, 100, 64, 114, 6, 3);
  c.fill();
  c.fillStyle = "rgba(142, 186, 168, 0.42)";
  drawRoundedBox(c, 100, 78, 86, 5, 2.5);
  c.fill();
  c.fillStyle = "rgba(142, 186, 168, 0.28)";
  drawRoundedBox(c, 100, 91, 64, 4, 2);
  c.fill();
}

function paintQuotaCell(c: CanvasRenderingContext2D, time: number) {
  c.fillStyle = "#151722";
  c.fillRect(0, 0, SCREEN_CELL_W, SCREEN_CELL_H);
  const cx = 128;
  const cy = 68;
  for (let r = 0; r < 3; r++) {
    const phase = (time * 0.22 + r * 0.33) % 1;
    const radius = 16 + phase * 38;
    const alpha = Math.max(0, (1 - phase) * 0.28);
    c.strokeStyle = `rgba(218, 182, 118, ${alpha.toFixed(2)})`;
    c.lineWidth = 1.5;
    c.beginPath();
    c.arc(cx, cy, radius, 0, Math.PI * 2);
    c.stroke();
  }
  c.fillStyle = "#d9b472";
  c.beginPath();
  c.arc(cx, cy, 13, 0, Math.PI * 2);
  c.fill();
  c.fillStyle = "#151722";
  c.beginPath();
  c.arc(cx + 6, cy - 3, 11, 0, Math.PI * 2);
  c.fill();
  c.fillStyle = "rgba(218, 182, 118, 0.26)";
  drawRoundedBox(c, 74, 116, 108, 4, 2);
  c.fill();
}

function paintLookAroundCell(c: CanvasRenderingContext2D, time: number) {
  c.fillStyle = "#121823";
  c.fillRect(0, 0, SCREEN_CELL_W, SCREEN_CELL_H);
  paintChromeHeader(c, "#17202e", "#67b7f7", "rgba(164,196,232,0.34)");
  const scanX = 24 + ((time * 42) % 208);
  c.fillStyle = "rgba(103, 183, 247, 0.14)";
  c.fillRect(scanX - 18, 28, 36, 102);
  c.fillStyle = "rgba(103, 183, 247, 0.55)";
  c.fillRect(scanX, 28, 2, 102);
  for (let i = 0; i < 4; i++) {
    const nx = 44 + i * 54;
    const ny = 52 + (i % 2) * 38;
    c.fillStyle = "rgba(196, 214, 236, 0.5)";
    drawRoundedBox(c, nx - 16, ny - 10, 32, 20, 5);
    c.fill();
  }
}

function paintConferenceCell(c: CanvasRenderingContext2D) {
  c.fillStyle = "#151a24";
  c.fillRect(0, 0, SCREEN_CELL_W, SCREEN_CELL_H);
  paintChromeHeader(c, "#1b2230", "#76c8b8", "rgba(184,202,224,0.34)");
  const tones = ["#4ca6c8", "#5bb89a", "#c99a5e"];
  for (let i = 0; i < 3; i++) {
    const x = 22 + i * 74;
    c.fillStyle = "#202838";
    drawRoundedBox(c, x, 34, 64, 42, 7);
    c.fill();
    c.fillStyle = tones[i]!;
    c.beginPath();
    c.arc(x + 32, 55, 10, 0, Math.PI * 2);
    c.fill();
  }
  c.fillStyle = "rgba(184, 200, 220, 0.44)";
  drawRoundedBox(c, 22, 92, 148, 6, 3);
  c.fill();
  c.fillStyle = "rgba(156, 174, 198, 0.28)";
  drawRoundedBox(c, 22, 106, 198, 5, 2.5);
  c.fill();
}

function paintErrorCell(c: CanvasRenderingContext2D) {
  c.fillStyle = "#1e1316";
  c.fillRect(0, 0, SCREEN_CELL_W, SCREEN_CELL_H);
  c.fillStyle = "#df575c";
  c.fillRect(0, 0, SCREEN_CELL_W, 5);
  paintChromeHeader(c, "#28181c", "#ef6b70", "rgba(236,160,164,0.45)");
  c.fillStyle = "rgba(223, 87, 92, 0.18)";
  c.beginPath();
  c.arc(46, 76, 18, 0, Math.PI * 2);
  c.fill();
  c.fillStyle = "#ef6b70";
  drawRoundedBox(c, 44, 65, 4, 13, 2);
  c.fill();
  c.beginPath();
  c.arc(46, 84, 2.4, 0, Math.PI * 2);
  c.fill();
  c.fillStyle = "rgba(244, 196, 198, 0.78)";
  drawRoundedBox(c, 78, 60, 146, 6, 3);
  c.fill();
  c.fillStyle = "rgba(223, 128, 132, 0.48)";
  drawRoundedBox(c, 78, 74, 118, 5, 2.5);
  c.fill();
  c.fillStyle = "rgba(223, 128, 132, 0.3)";
  drawRoundedBox(c, 78, 88, 92, 5, 2.5);
  c.fill();
}

function paintArcadeCell(c: CanvasRenderingContext2D, time: number) {
  c.fillStyle = "#121626";
  c.fillRect(0, 0, SCREEN_CELL_W, SCREEN_CELL_H);
  for (let row = 0; row < 3; row++) {
    c.fillStyle = ["#e9a74b", "#5ecab3", "#6faef2"][row]!;
    for (let col = 0; col < 7; col++) {
      drawRoundedBox(c, 20 + col * 31, 20 + row * 15, 24, 9, 2);
      c.fill();
    }
  }
  const px = 104 + Math.cos(time * 1.4) * 58;
  c.fillStyle = "#eef2f8";
  drawRoundedBox(c, px, 120, 48, 7, 3.5);
  c.fill();
  const bx = 128 + Math.sin(time * 2.3) * 68;
  const by = 88 + Math.abs(Math.sin(time * 3.1)) * -24;
  c.fillStyle = "#ffe5a8";
  c.beginPath();
  c.arc(bx, by, 5, 0, Math.PI * 2);
  c.fill();
}

/** Paints a single 256×144 channel cell into the translated screen atlas context. */
export function paintScreenChannelCell(
  c: CanvasRenderingContext2D,
  channelIndex: number,
  time: number,
) {
  if (channelIndex <= 3) paintWorkingCell(c, channelIndex, time);
  else if (channelIndex === 4) paintNeedsYouCell(c, time);
  else if (channelIndex === 5) paintIdleCell(c);
  else if (channelIndex === 6) paintDoneCell(c);
  else if (channelIndex === 7) paintQuotaCell(c, time);
  else if (channelIndex === 8) paintLookAroundCell(c, time);
  else if (channelIndex === 9) paintConferenceCell(c);
  else if (channelIndex === 10) paintErrorCell(c);
  else paintArcadeCell(c, time);
}
