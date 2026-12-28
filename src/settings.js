import { parseAddress } from './shipping.js';

/** The shop settings edited in admin: the ship from address and the handling fee. */
export function settingsStore(pool) {
  return {
    async get() {
      const { rows: [row] } = await pool.query('SELECT * FROM settings');
      return { handlingCents: row?.handling_cents || 0, from: row?.ship_from || null };
    },
    save: ({ handlingCents, from }) => pool.query(
      `INSERT INTO settings (id, handling_cents, ship_from) VALUES (true, $1, $2)
       ON CONFLICT (id) DO UPDATE SET handling_cents = $1, ship_from = $2`, [handlingCents, from]),
  };
}

export function parseSettings(body = {}) {
  const { address, errors } = parseAddress(body);
  const phone = typeof body.phone === 'string' ? body.phone.trim().slice(0, 30) : '';
  const fee = (typeof body.handling === 'string' ? body.handling : '').trim().replace(/^\$\s*/, '');
  const valid = fee === '' || /^\d{1,4}(\.\d{1,2})?$/.test(fee);
  if (!valid) errors.push('Handling fee must be an amount in dollars, such as 3 or 3.50.');
  return {
    values: { handlingCents: valid ? Math.round(Number(fee) * 100) : 0, from: { ...address, phone } }, errors,
  };
}
