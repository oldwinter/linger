// The calibrated 9 by 9 sheets group families, unlike the interleaved picker.
export function tile(figure: string) {
  const match = /^(note|beat|band)_(0[1-9]|1\d|2[0-7])$/.exec(figure);
  if (!match) return;
  const index =
    ["note", "beat", "band"].indexOf(match[1]!) * 27 + Number(match[2]) - 1;
  return `${(index % 9) * 12.5}% ${Math.floor(index / 9) * 12.5}%`;
}
