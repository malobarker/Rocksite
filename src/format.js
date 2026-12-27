export const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** "SiO2" -> "SiO<sub>2</sub>". Leaves hydrate counts such as the 2 in "·2H2O" alone. */
export const formulaHtml = (formula) =>
  escapeHtml(formula).replace(/([A-Za-z)\]])(\d+(?:\.\d+)?)/g, '$1<sub>$2</sub>');

export const hardnessText = ({ hardness_min: min, hardness_max: max }) =>
  (min === null ? '' : min === max ? String(min) : `${min} to ${max}`);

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

export const photoUrl = (key, size) => `/photos/${key}-${size}.webp`;
