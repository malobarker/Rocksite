import { splitOunces } from './measure.js';

export const PAGE_SIZE = 24;

/** The color tabs on the home page. */
export const COLORS = ['Purple', 'Green', 'Blue', 'Pink', 'Gold', 'Clear'];

// Text columns and their maximum lengths.
const TEXT_FIELDS = {
  name: 200, catalog_no: 50, color: 200, locality: 300, description: 10000,
};
// Number boxes, with the largest value each accepts.
const NUMBER_FIELDS = {
  length_in: ['Length', 1000], width_in: ['Width', 1000], height_in: ['Height', 1000],
  weight_lbs: ['Pounds', 100000], weight_ozs: ['Ounces', 100000],
  packed_lbs: ['Packed weight pounds', 1000], packed_ozs: ['Packed weight ounces', 16000],
  box_length_in: ['Box length', 200], box_width_in: ['Box width', 200], box_height_in: ['Box height', 200],
};
const ALL_FIELDS = ['name', 'catalog_no', 'color', 'locality', 'description', 'color_group'];
export const NAME_AND_PLACE = ['name', 'locality'];

// The cover photo, or a still from the first video if there are no photos.
export const WITH_COVER = `
  SELECT s.*, c.key AS cover_key
  FROM specimens s
  LEFT JOIN LATERAL (
    SELECT COALESCE(
      (SELECT key FROM photos WHERE specimen_id = s.id ORDER BY is_cover DESC, id LIMIT 1),
      (SELECT poster_key FROM videos WHERE specimen_id = s.id AND status = 'ready' ORDER BY id LIMIT 1)
    ) AS key
  ) c ON true`;

/** Turns submitted form fields into a clean record plus a list of problems to show. */
export function parseForm(body = {}) {
  const values = {};
  const errors = [];
  const text = (v) => (typeof v === 'string' ? v.trim() : '');

  for (const [field, max] of Object.entries(TEXT_FIELDS)) {
    values[field] = text(body[field]);
    if (values[field].length > max) {
      errors.push(`${field.replace('_', ' ')} is too long (maximum ${max} characters).`);
    }
  }
  if (!values.name) errors.push('Enter a name.');

  values.color_group = COLORS.includes(body.color_group) ? body.color_group : '';

  for (const [field, [label, max]] of Object.entries(NUMBER_FIELDS)) {
    const raw = text(body[field]);
    const number = Number(raw);
    values[field] = number || null; // blank and 0 both mean "not given"
    if (raw && !(number >= 0 && number <= max)) {
      errors.push(`${label} must be a number, such as 2.5.`);
      values[field] = null;
    }
  }
  for (const [lbs, ozs] of [['weight_lbs', 'weight_ozs'], ['packed_lbs', 'packed_ozs']]) {
    if (values[ozs] >= 16) [values[lbs], values[ozs]] = splitOunces((values[lbs] || 0) * 16 + values[ozs]);
  }

  const price = text(body.price).replace(/^\$\s*/, '').replace(/,(?=\d{3})/g, '');
  values.price_cents = null;
  if (price) {
    const cents = /^\d{1,6}(\.\d{1,2})?$/.test(price) ? Math.round(Number(price) * 100) : 0;
    if (cents >= 50) values.price_cents = cents;
    else errors.push('Price must be an amount in dollars of at least 0.50, such as 45 or 45.00.');
  }

  values.featured = body.featured === 'on';
  values.sold = body.sold === 'on';
  // The specimen may sell while this form is open. Saving must not put it back on sale,
  // so the box only counts if it differs from what the form showed.
  values.soldChanged = values.sold !== (body.was_sold === '1');
  return { values, errors: [...new Set(errors)] };
}

const COLUMNS = [...Object.keys(TEXT_FIELDS), ...Object.keys(NUMBER_FIELDS),
  'color_group', 'price_cents', 'featured'];

export function specimenStore(pool) {
  // Only one specimen is featured at a time, so ticking the box always changes the home page.
  const unfeatureOthers = (id) => pool.query(
    'UPDATE specimens SET featured = false WHERE featured AND id <> $1', [id]);
  const rows = async (sql, params) => (await pool.query(sql, params)).rows;

  return {
    async search({ q = '', fields = ALL_FIELDS, color = '', sort = 'newest', page = 1 }) {
      const where = [];
      const params = [];
      const bind = (v) => `$${params.push(v)}`;

      // Every word must appear somewhere in the record.
      for (const word of q.split(/\s+/).filter(Boolean).slice(0, 10)) {
        const p = bind(`%${word.replace(/[\\%_]/g, '\\$&')}%`);
        where.push(`concat_ws(' ', ${fields.map((c) => `s.${c}`).join(', ')}) ILIKE ${p}`);
      }
      if (color) where.push(`s.color_group = ${bind(color)}`);
      const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';

      const [{ total }] = await rows(`SELECT count(*)::int AS total FROM specimens s ${filter}`, params);
      const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
      const current = Math.min(page, pages);
      const order = sort === 'name' ? 'lower(s.name), s.id' : 's.created_at DESC, s.id DESC';
      const items = await rows(
        `${WITH_COVER} ${filter} ORDER BY ${order} LIMIT ${PAGE_SIZE} OFFSET ${(current - 1) * PAGE_SIZE}`,
        params,
      );
      return { items, total, pages, page: current };
    },

    all: () => rows(`${WITH_COVER} ORDER BY lower(s.name), s.id`),

    many: (ids) => rows(`${WITH_COVER} WHERE s.id = ANY($1::int[])`, [ids]),

    /** The featured specimen. If none is ticked, the newest one, preferably with a photo. */
    async featured() {
      return (await rows(`${WITH_COVER}
        ORDER BY s.featured DESC, (c.key IS NOT NULL) DESC, s.updated_at DESC, s.id DESC LIMIT 1`))[0];
    },

    async get(id) {
      const [specimen] = await rows(`${WITH_COVER} WHERE s.id = $1`, [id]);
      if (!specimen) return null;
      specimen.photos = await rows(
        'SELECT * FROM photos WHERE specimen_id = $1 ORDER BY is_cover DESC, id', [id]);
      specimen.videos = await rows('SELECT * FROM videos WHERE specimen_id = $1 ORDER BY id', [id]);
      return specimen;
    },

    async create(values) {
      const [row] = await rows(
        `INSERT INTO specimens (${COLUMNS.join(', ')})
         VALUES (${COLUMNS.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
        COLUMNS.map((c) => values[c]));
      if (values.sold) await rows('UPDATE specimens SET sold = true WHERE id = $1', [row.id]);
      if (values.featured) await unfeatureOthers(row.id);
      return row.id;
    },

    async update(id, values) {
      await rows(
        `UPDATE specimens SET ${COLUMNS.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = now()
         WHERE id = $1`,
        [id, ...COLUMNS.map((c) => values[c])]);
      if (values.soldChanged) {
        await rows('UPDATE specimens SET sold = $2, checkout_session = NULL WHERE id = $1', [id, values.sold]);
      }
      // Old size and weight text gives way once the new boxes are filled in.
      await rows(`UPDATE specimens SET
          dimensions = CASE WHEN COALESCE(length_in, width_in, height_in) IS NULL THEN dimensions ELSE '' END,
          weight = CASE WHEN COALESCE(weight_lbs, weight_ozs) IS NULL THEN weight ELSE '' END
        WHERE id = $1`, [id]);
      if (values.featured) await unfeatureOthers(id);
    },

    remove: (id) => rows('DELETE FROM specimens WHERE id = $1', [id]),

    addPhoto: (id, { key, width, height }) => rows(
      'INSERT INTO photos (specimen_id, key, width, height) VALUES ($1, $2, $3, $4)',
      [id, key, width, height]),

    setCover: (id, photoId) => rows(
      'UPDATE photos SET is_cover = (id = $2) WHERE specimen_id = $1', [id, photoId]),

    async removePhoto(id, photoId) {
      return (await rows(
        'DELETE FROM photos WHERE specimen_id = $1 AND id = $2 RETURNING key', [id, photoId]))[0];
    },
  };
}
