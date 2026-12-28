// Reads the size and weight text typed before the form had separate inch, pound and ounce boxes.
const round = (n) => Math.round(n * 100) / 100;

/** "6 × 4 × 3 cm" -> [2.36, 1.57, 1.18] inches. Null if the text or its unit is unclear. */
export function sizeFromText(text) {
  const m = text.trim().toLowerCase()
    .match(/^(\d+(?:\.\d+)?(?:\s*[x×]\s*\d+(?:\.\d+)?){0,2})\s*(mm|cm|in|inch|inches|")\.?$/);
  if (!m) return null;
  const perInch = { mm: 25.4, cm: 2.54 }[m[2]] || 1;
  const sizes = m[1].split(/[x×]/).map((n) => round(Number(n) / perInch));
  if (sizes.some((n) => n <= 0)) return null;
  return [0, 1, 2].map((i) => sizes[i] ?? null);
}

/** "120 g" -> [null, 4.23] pounds and ounces. Null if the text or its unit is unclear. */
export function weightFromText(text) {
  const m = text.trim().toLowerCase()
    .match(/^(\d+(?:\.\d+)?)\s*(g|grams?|kg|oz|ounces?|lbs?|pounds?)\.?$/);
  if (!m) return null;
  const unit = m[2];
  const ounces = Number(m[1])
    * (unit === 'kg' ? 35.27396 : unit.startsWith('g') ? 0.03527396 : unit.startsWith('o') ? 1 : 16);
  return splitOunces(ounces);
}

export function splitOunces(total) {
  let lbs = Math.floor(total / 16);
  let ozs = round(total - lbs * 16);
  if (ozs >= 16) { lbs += 1; ozs = 0; }
  return lbs || ozs ? [lbs || null, ozs || null] : null;
}
