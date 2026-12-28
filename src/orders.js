/** Paid orders: what was bought and where to send it. */
export function orderStore(pool) {
  const rows = async (sql, params) => (await pool.query(sql, params)).rows;
  return {
    all: () => rows('SELECT * FROM orders ORDER BY (shipped_at IS NOT NULL), created_at DESC, id DESC LIMIT 500'),
    toShip: async () => (await rows('SELECT count(*)::int AS n FROM orders WHERE shipped_at IS NULL'))[0].n,
    setShipped: (id, shipped) => rows(
      'UPDATE orders SET shipped_at = CASE WHEN $2 THEN now() END WHERE id = $1', [id, shipped]),
    missing: async (sessionIds) => {
      const saved = new Set((await rows('SELECT session_id FROM orders WHERE session_id = ANY($1)', [sessionIds]))
        .map((r) => r.session_id));
      return sessionIds.filter((id) => !saved.has(id));
    },

    /** Saves a paid Stripe checkout, with its payment included. Saving it again does nothing. */
    async save(session) {
      const { metadata: m } = session;
      const payment = typeof session.payment_intent === 'object' ? session.payment_intent : null;
      const to = payment?.shipping;
      const ids = (m.specimen_ids || '').split(',').filter((id) => /^\d{1,9}$/.test(id)).map(Number);
      const items = await rows(
        'SELECT id, name, catalog_no, price_cents FROM specimens WHERE id = ANY($1::int[]) ORDER BY id', [ids]);
      await rows(
        `INSERT INTO orders (session_id, payment_id, test, created_at, site, email, phone, address, items, names,
           shipping, total_cents)
         VALUES ($1, $2, $3, to_timestamp($4), $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (session_id) DO NOTHING`,
        [session.id, payment?.id || session.payment_intent || '', !session.livemode, session.created,
          session.success_url ? new URL(session.success_url).origin : '',
          session.customer_details?.email || '', session.customer_details?.phone || '',
          to && {
            name: to.name, street1: to.address.line1, street2: to.address.line2 || '',
            city: to.address.city, state: to.address.state, zip: to.address.postal_code,
          },
          JSON.stringify(items), m.specimen,
          {
            service: m.shipping_service || '', box: m.box || '', weight: m.packed_weight || '',
            cost: m.shipping_cost || '', handling: m.handling_fee || '',
          },
          session.amount_total]);
    },

    /** Orders from the last week that no email has gone out for. */
    unannounced: () => rows(
      "SELECT * FROM orders WHERE announced_at IS NULL AND created_at > now() - interval '7 days' ORDER BY id"),
    announced: (id) => rows("UPDATE orders SET announced_at = now(), email_error = '' WHERE id = $1", [id]),
    emailFailed: (id, reason) => rows('UPDATE orders SET email_error = $2 WHERE id = $1', [id, reason]),
  };
}

export const addressLines = (a) => (a
  ? [a.name, a.street1, a.street2, `${a.city}, ${a.state} ${a.zip}`].filter(Boolean) : []);
