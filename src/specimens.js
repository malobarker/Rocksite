export const PAGE_SIZE = 24;

export const MOHS = ['Talc', 'Gypsum', 'Calcite', 'Fluorite', 'Apatite',
  'Orthoclase', 'Quartz', 'Topaz', 'Corundum', 'Diamond'];

/** The color buttons on the home page, with the swatch each one shows. */
export const COLORS = {
  Purple: '#9767d3', Green: '#1f8f62', Blue: '#2653cf', Pink: '#e65a5c', Gold: '#c9a53a', Clear: '#bdd3de',
};

export const CRYSTAL_SYSTEMS = ['Isometric (cubic)', 'Tetragonal', 'Orthorhombic', 'Hexagonal',
  'Trigonal', 'Monoclinic', 'Triclinic', 'Amorphous'];

// Text columns and their maximum lengths.
const TEXT_FIELDS = {
  name: 200, catalog_no: 50, classification: 200, formula: 200, color: 200, crystal_system: 100,
  locality: 300, dimensions: 100, weight: 100, description: 10000,
};
const ALL_FIELDS = ['name', 'catalog_no', 'classification', 'formula', 'color', 'crystal_system',
  'locality', 'description', 'kind', 'color_group'];
export const NAME_AND_PLACE = ['name', 'locality'];

const WITH_COVER = `
  SELECT s.*, c.key AS cover_key
  FROM specimens s
  LEFT JOIN LATERAL (
    SELECT key FROM photos WHERE specimen_id = s.id ORDER BY is_cover DESC, id LIMIT 1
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

  values.kind = body.kind;
  if (!['mineral', 'rock'].includes(values.kind)) {
    values.kind = 'mineral';
    errors.push('Choose mineral or rock.');
  }

  values.color_group = Object.hasOwn(COLORS, body.color_group) ? body.color_group : '';

  for (const field of ['hardness_min', 'hardness_max']) {
    const raw = text(body[field]);
    values[field] = raw === '' ? null : Number(raw);
    if (values[field] !== null && !(values[field] >= 1 && values[field] <= 10)) {
      errors.push('Hardness must be a number from 1 to 10.');
      values[field] = null;
    }
  }
  values.hardness_min ??= values.hardness_max;
  values.hardness_max ??= values.hardness_min;
  if (values.hardness_min > values.hardness_max) {
    [values.hardness_min, values.hardness_max] = [values.hardness_max, values.hardness_min];
  }

  values.featured = body.featured === 'on';
  return { values, errors: [...new Set(errors)] };
}

const COLUMNS = [...Object.keys(TEXT_FIELDS), 'kind', 'color_group', 'hardness_min', 'hardness_max', 'featured'];

export function specimenStore(pool) {
  // Only one specimen is featured at a time, so ticking the box always changes the home page.
  const unfeatureOthers = (id) => pool.query(
    'UPDATE specimens SET featured = false WHERE featured AND id <> $1', [id]);
  const rows = async (sql, params) => (await pool.query(sql, params)).rows;

  return {
    async search({ q = '', fields = ALL_FIELDS, kind = '', color = '', hardness = null, sort = 'newest', page = 1 }) {
      const where = [];
      const params = [];
      const bind = (v) => `$${params.push(v)}`;

      // Every word must appear somewhere in the record.
      for (const word of q.split(/\s+/).filter(Boolean).slice(0, 10)) {
        const p = bind(`%${word.replace(/[\\%_]/g, '\\$&')}%`);
        where.push(`concat_ws(' ', ${fields.map((c) => `s.${c}`).join(', ')}) ILIKE ${p}`);
      }
      if (kind) where.push(`s.kind = ${bind(kind)}`);
      if (color) where.push(`s.color_group = ${bind(color)}`);
      if (hardness) {
        const p = bind(hardness);
        where.push(`s.hardness_min < ${p}::int + 1 AND s.hardness_max >= ${p}::int`);
      }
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
      return specimen;
    },

    async create(values) {
      const [row] = await rows(
        `INSERT INTO specimens (${COLUMNS.join(', ')})
         VALUES (${COLUMNS.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
        COLUMNS.map((c) => values[c]));
      if (values.featured) await unfeatureOthers(row.id);
      return row.id;
    },

    async update(id, values) {
      await rows(
        `UPDATE specimens SET ${COLUMNS.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = now()
         WHERE id = $1`,
        [id, ...COLUMNS.map((c) => values[c])]);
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
