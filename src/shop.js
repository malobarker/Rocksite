import Stripe from 'stripe';
import { photoUrl } from './format.js';
import { describeError } from './log.js';

const HOLD_MINUTES = 31; // Stripe's minimum is 30
const isMissing = (err) => err?.code === 'resource_missing';

/** What a buyer agreed to for one specimen. If any of it changes, they must look again. */
export const snapshot = (s) => ({
  id: s.id, name: s.name, price_cents: s.price_cents, packed: [s.packed_lbs, s.packed_ozs],
  box: [s.box_length_in, s.box_width_in, s.box_height_in],
});

/**
 * Sells specimens through Stripe Checkout. Each specimen is one of a kind, so it can be in
 * only one open checkout at a time, and a finished checkout marks everything in it sold.
 */
export function createShop({ pool, orders, alerts, secretKey, webhookSecret, stripeOptions = {} }) {
  const stripe = secretKey
    ? new Stripe(secretKey, { timeout: 10_000, maxNetworkRetries: 1, ...stripeOptions })
    : null;

  let queue = Promise.resolve();
  /**
   * Runs one checkout step at a time, so two buyers cannot overlap. The queue keeps waiting
   * steps from using up database connections, and the lock covers a second copy of the site
   * during a deploy.
   */
  function oneAtATime(work) {
    const result = queue.then(async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(72160001)');
        const value = await work(client);
        await client.query('COMMIT');
        return value;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    });
    queue = result.catch(() => {});
    return result;
  }

  /** Looks up a checkout and returns true if it is still open. Otherwise records how it ended. */
  async function settle(sessionId, client, { cancel = false } = {}) {
    if (!stripe) return false;
    let session;
    try {
      session = await stripe.checkout.sessions.retrieve(sessionId);
      if (session.status === 'open' && cancel) {
        // If the buyer pays at this very moment Stripe refuses to expire it, so look again.
        session = await stripe.checkout.sessions.expire(session.id)
          .catch(() => stripe.checkout.sessions.retrieve(session.id));
      }
    } catch (err) {
      if (!isMissing(err)) throw err; // missing: the key was swapped, e.g. from test to live
    }
    if (session?.status === 'open') return true;
    await client.query(
      'UPDATE specimens SET sold = sold OR $2, checkout_session = NULL WHERE checkout_session = $1',
      [sessionId, session?.status === 'complete']);
    return false;
  }

  const isOurs = (session) => session.status === 'complete' && session.payment_status === 'paid'
    && Boolean(session.metadata?.specimen);

  /** Saves one paid checkout as an order and emails the owner. If it fails, the regular check retries. */
  async function saveOrder(sessionId) {
    try {
      if (!(await orders.missing([sessionId])).length) return;
      const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['payment_intent'] });
      if (isOurs(session)) await orders.save(session);
    } catch (err) {
      console.error('An order could not be saved yet:', describeError(err));
    }
    alerts.sendPending(); // not waited for, so a slow email never holds up the buyer
  }

  let lookBackDays = 30; // at startup, to pick up older orders
  /** Saves any paid checkout that is not in the orders list yet. */
  async function syncOrders() {
    const paid = [];
    const since = Math.floor(Date.now() / 1000) - lookBackDays * 24 * 60 * 60;
    const list = stripe.checkout.sessions.list({
      status: 'complete', created: { gte: since }, limit: 100, expand: ['data.payment_intent'],
    });
    for await (const session of list) if (isOurs(session)) paid.push(session);
    const missing = await orders.missing(paid.map((s) => s.id));
    for (const session of paid.reverse()) if (missing.includes(session.id)) await orders.save(session);
    lookBackDays = 2;
  }

  const usd = (cents, product) => ({
    quantity: 1, price_data: { currency: 'usd', unit_amount: cents, product_data: product },
  });

  const shop = {
    enabled: Boolean(stripe),
    webhookEnabled: Boolean(stripe && webhookSecret),
    canSell: (s) => Boolean(stripe && s.price_cents && !s.sold),

    /**
     * Starts a checkout for a quote and the shipping option chosen from it.
     * Returns { session }, or { problem: 'sold' | 'held' | 'changed' | 'unavailable' }.
     */
    buy: ({ quote, option, ownSession, origin }) => oneAtATime(async (client) => {
      const ids = quote.items.map((item) => item.id);
      const load = async () => (await client.query(
        `SELECT s.*, (SELECT key FROM photos WHERE specimen_id = s.id
           ORDER BY is_cover DESC, id LIMIT 1) AS cover_key
         FROM specimens s WHERE id = ANY($1::int[]) ORDER BY id`, [ids])).rows;

      const sessions = new Set((await load()).map((s) => s.checkout_session).filter(Boolean));
      for (const id of sessions) {
        // This buyer's own earlier checkout is replaced by the new one.
        if (await settle(id, client, { cancel: id === ownSession })) return { problem: 'held' };
      }
      const specimens = await load();
      if (specimens.some((s) => s.sold)) return { problem: 'sold' };
      if (specimens.length !== ids.length || !specimens.every(shop.canSell)) return { problem: 'unavailable' };
      const agreed = new Map(quote.items.map((item) => [item.id, JSON.stringify(item)]));
      if (specimens.some((s) => agreed.get(s.id) !== JSON.stringify(snapshot(s)))) return { problem: 'changed' };

      const { address: to, parcel } = quote;
      // Stripe allows 500 characters. Array.from keeps an emoji from being cut in half.
      const names = Array.from(specimens.map((s) => s.name).join(', ')).slice(0, 240).join('');
      const service = [option.name, option.box].filter(Boolean).join(', ');
      // Shown with the payment in Stripe: everything needed to pack and send the order.
      const metadata = {
        specimen_ids: ids.join(','),
        specimen: names,
        shipping_service: service,
        box: option.box || `${parcel.box.join(' x ')} in`,
        packed_weight: `${Math.floor(parcel.ounces / 16)} lbs ${Math.round((parcel.ounces % 16) * 100) / 100} ozs`,
        shipping_cost: (option.shipping_cents / 100).toFixed(2),
        handling_fee: (option.handling_cents / 100).toFixed(2),
        shippo_rate: option.rate_id,
      };
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        allowed_payment_method_types: ['card'], // paid at once, so "complete" always means paid
        line_items: [
          ...specimens.map((s) => usd(s.price_cents, {
            name: s.name, ...(s.cover_key && { images: [origin + photoUrl(s.cover_key, 'small')] }),
          })),
          usd(option.cents, {
            name: `${option.handling_cents ? 'Shipping and handling' : 'Shipping'}: ${service}`,
          }),
        ],
        phone_number_collection: { enabled: true },
        expires_at: Math.floor(Date.now() / 1000) + HOLD_MINUTES * 60,
        success_url: `${origin}/thank-you?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${origin}/cart/cancel`,
        metadata,
        payment_intent_data: {
          description: names,
          metadata,
          // The address the price was worked out for, so it cannot be changed while paying.
          shipping: {
            name: to.name,
            address: {
              line1: to.street1, ...(to.street2 && { line2: to.street2 }),
              city: to.city, state: to.state, postal_code: to.zip, country: 'US',
            },
          },
        },
      });
      await client.query(
        'UPDATE specimens SET checkout_session = $2 WHERE id = ANY($1::int[])', [ids, session.id]);
      return { session };
    }),

    /**
     * Checks that a message really came from Stripe, throwing if not, and returns the function
     * that acts on it. Stripe may send a message more than once, which is harmless here.
     */
    webhook(rawBody, signature) {
      const { type, data: { object: session } } = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
      if (type === 'checkout.session.completed' && session.payment_status === 'paid') {
        return async () => {
          await pool.query(
            'UPDATE specimens SET sold = true, checkout_session = NULL WHERE checkout_session = $1', [session.id]);
          if (session.metadata?.specimen) await saveOrder(session.id);
        };
      }
      if (type === 'checkout.session.expired') {
        return () => pool.query(
          'UPDATE specimens SET checkout_session = NULL WHERE checkout_session = $1', [session.id]);
      }
      return () => {}; // a type of message the shop does not need
    },

    /** Ends the open checkout a specimen is in, if any. */
    release: (id) => oneAtATime(async (client) => {
      const { rows: [row] } = await client.query('SELECT checkout_session FROM specimens WHERE id = $1', [id]);
      if (row?.checkout_session) await settle(row.checkout_session, client, { cancel: true });
    }),

    /** Ends a checkout, if any specimen is still in it. */
    cancel: (sessionId) => oneAtATime(async (client) => {
      const { rowCount } = await client.query('SELECT FROM specimens WHERE checkout_session = $1', [sessionId]);
      if (rowCount) await settle(sessionId, client, { cancel: true });
    }),

    /** For the thank-you page: the names of what was bought, or null if the session is not paid. */
    async completed(sessionId) {
      if (!stripe) return null;
      let session;
      try {
        session = await stripe.checkout.sessions.retrieve(sessionId);
      } catch (err) {
        if (isMissing(err)) return null;
        throw err;
      }
      if (session.status !== 'complete' || !session.metadata?.specimen) return null;
      await oneAtATime((client) => settle(sessionId, client));
      await saveOrder(sessionId);
      return { name: session.metadata.specimen };
    },

    /** Backup for a webhook that is missing or late: asks Stripe how each open checkout ended. */
    async settleAll() {
      await pool.query("DELETE FROM quotes WHERE created_at < now() - interval '1 day'");
      if (!stripe) return;
      const { rows } = await pool.query(
        'SELECT DISTINCT checkout_session AS id FROM specimens WHERE checkout_session IS NOT NULL');
      for (const { id } of rows) {
        try {
          await oneAtATime((client) => settle(id, client));
        } catch (err) {
          console.error(`Could not check the sale ${id}:`, describeError(err));
        }
      }
      try {
        await syncOrders();
      } catch (err) {
        console.error('Orders could not be read from Stripe:', describeError(err));
      }
      await alerts.sendPending();
    },
  };
  return shop;
}
