// Works out which box an order ships in. A box is [longest, middle, shortest] in inches.
const LAYOUTS_KEPT = 30;

/** Inside measurements from the USPS flat rate quick reference, cheapest first. */
const FLAT_RATE_BOXES = [
  { template: 'USPS_SmallFlatRateBox', name: 'Small Flat Rate Box', inside: [8.625, 5.375, 1.625] },
  { template: 'USPS_MediumFlatRateBox1', name: 'Medium Flat Rate Box (top loading)', inside: [11, 8.5, 5.5] },
  { template: 'USPS_MediumFlatRateBox2', name: 'Medium Flat Rate Box (side loading)', inside: [13.625, 11.875, 3.375] },
  { template: 'USPS_LargeFlatRateBox', name: 'Large Flat Rate Box', inside: [12, 11.75, 5.5] },
];
const FLAT_RATE_MAX_OUNCES = 70 * 16;

export const packedOunces = (s) => (s.packed_lbs || 0) * 16 + (s.packed_ozs || 0);

/** Whether the form has everything needed to work out shipping. */
export const isPacked = (s) => Boolean(
  packedOunces(s) && s.box_length_in && s.box_width_in && s.box_height_in);

const volume = ([a, b, c]) => a * b * c;
const descending = (box) => box.map((n) => Math.round(n * 100) / 100).sort((a, b) => b - a);
const total = (boxes, measure) => boxes.reduce((sum, box) => sum + measure(box), 0);

/** Every box made by putting two boxes side by side, whichever way each is turned. */
function join(a, [x, y, z]) {
  const results = [];
  for (const b of [[x, y, z], [x, z, y], [y, x, z], [y, z, x], [z, x, y], [z, y, x]]) {
    for (let axis = 0; axis < 3; axis++) {
      results.push(descending(a.map((n, i) => (i === axis ? n + b[i] : Math.max(n, b[i])))));
    }
  }
  return results;
}

/**
 * Boxes that would hold all the given boxes, least volume first. Joins the smallest box to
 * another until one is left, keeping the most compact layouts at each step.
 */
export function combinedBoxes(boxes) {
  let layouts = [boxes.map(descending)];
  for (let left = boxes.length; left > 1; left--) {
    const next = new Map();
    for (const layout of layouts) {
      const [smallest, ...others] = [...layout].sort((a, b) => volume(a) - volume(b));
      others.forEach((other, i) => {
        for (const joined of join(other, smallest)) {
          const result = [...others.slice(0, i), joined, ...others.slice(i + 1)];
          next.set(result.map(String).sort().join('|'), result);
        }
      });
    }
    const rank = (a, b) => total(a, volume) - total(b, volume) || total(a, (x) => x[0]) - total(b, (x) => x[0]);
    layouts = [...next.values()].sort(rank).slice(0, LAYOUTS_KEPT);
  }
  return layouts.map(([box]) => box);
}

/** One parcel for the whole order, and the cheapest flat rate box it fits, if any. */
export function packOrder(specimens) {
  const boxes = combinedBoxes(specimens.map((s) => [s.box_length_in, s.box_width_in, s.box_height_in]));
  const ounces = Math.round(specimens.reduce((sum, s) => sum + packedOunces(s), 0) * 100) / 100;
  const flatRate = ounces <= FLAT_RATE_MAX_OUNCES
    && FLAT_RATE_BOXES.find(({ inside }) => boxes.some((box) => box.every((n, i) => n <= inside[i])));
  return { box: boxes[0], ounces, flatRate: flatRate || null };
}
