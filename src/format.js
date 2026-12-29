const joined = (numbers) => numbers.filter((n) => n !== null);

/** "3.5 × 2 × 1.25 in", or the older free text if no inches were entered. */
export function sizeText(s) {
  const sizes = joined([s.length_in, s.width_in, s.height_in]);
  return sizes.length ? `${sizes.join(' × ')} in` : s.dimensions || '';
}

export function weightText(s) {
  const parts = joined([
    s.weight_lbs && `${s.weight_lbs} ${s.weight_lbs === 1 ? 'lb' : 'lbs'}`,
    s.weight_ozs && `${s.weight_ozs} oz`,
  ]);
  return parts.length ? parts.join(' ') : s.weight || '';
}

export const money = (cents) => (cents / 100).toLocaleString('en-US', {
  style: 'currency', currency: 'USD', minimumFractionDigits: cents % 100 ? 2 : 0,
});
export const dateText = (date) => date.toLocaleDateString('en-US', {
  month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/New_York',
});
export const priceText = ({ price_cents: cents }) => (cents ? money(cents) : '');

export function specimenPath({ id, name }) {
  const slug = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').slice(0, 80).replace(/^-|-$/g, '');
  return `/specimens/${slug ? `${slug}-` : ''}${id}`;
}

/** Shortens long text at a word boundary. */
export function excerpt(text, max) {
  if (text.length <= max) return text;
  return `${text.slice(0, max).replace(/\s+\S*$/, '')}…`;
}

export const videoUrl = (key) => `/videos/${key}.mp4`;
export const photoUrl = (key, size) => `/photos/${key}-${size}.webp`;
