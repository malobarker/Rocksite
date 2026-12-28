import Stripe from 'stripe';

const HOLD_MINUTES = 31; // Stripe's minimum is 30
const isMissing = (err) => err?.code === 'resource_missing';

/** A problem the person filling in the admin form can fix. */
export class ShopError extends Error {}

/** What a buyer agreed to for one specimen. If any of it changes, they must look again. */
export const snapshot = (s) => ({
  id: s.id, name: s.name, price_cents: s.price_cents, packed: [s.packed_lbs, s.packed_ozs],
  box: [s.box_length_in, s.box_width_in, s.box_height_in],
});

/**
 * Sells specimens through Stripe Checkout. Each specimen is one of a kind, so it can be in
 * only one open checkout at a time, and a finished checkout marks everything in it sold.
 */
export function createShop({ pool, secretKey, stripeOptions = {} }) {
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

  const lineItem = ({ stripe_id: id, price_cents: cents }) => (id.startsWith('price_')
    ? { price: id, quantity: 1 }
    : { price_data: { currency: 'usd', unit_amount: cents, product: id }, quantity: 1 });

  const shop = {
    enabled: Boolean(stripe),
    canSell: (s) => Boolean(stripe && s.price_cents && s.stripe_id && !s.sold),

    /**
     * Checks a Stripe ID and returns the price in cents. Fills in a blank price from Stripe,
     * and refuses a price that differs from what Stripe would charge.
     */
    async checkId(id, cents) {
      let price;
      try {
        if (id.startsWith('price_')) {
          price = await stripe.prices.retrieve(id);
          if (!price.active) throw new ShopError('That price is archived in Stripe.');
        } else {
          const product = await stripe.products.retrieve(id, { expand: ['default_price'] });
          if (!product.active) throw new ShopError('That product is archived in Stripe.');
          if (cents) return cents;
          price = product.default_price;
          if (!price) throw new ShopError('That Stripe product has no price. Type a price here.');
        }
      } catch (err) {
        if (err instanceof ShopError) throw err;
        if (isMissing(err)) {
          throw new ShopError('Stripe does not have that ID. Check it, and that the ID and your '
            + 'Stripe key are both live or both test.');
        }
        console.error('Stripe lookup failed:', err.message);
        throw new ShopError('Stripe could not check that ID. Check STRIPE_SECRET_KEY, then try again.');
      }
      if (price.type !== 'one_time' || price.currency !== 'usd' || !price.unit_amount) {
        throw new ShopError('That Stripe price must be a one-time amount in US dollars.');
      }
      if (cents && cents !== price.unit_amount) {
        throw new ShopError(`Stripe charges $${(price.unit_amount / 100).toFixed(2)} for that ID, which differs `
          + 'from the price here. Make them match, or leave the price blank to use Stripe’s.');
      }
      return price.unit_amount;
    },

    /**
     * Starts a checkout for a quote and the shipping option chosen from it.
     * Returns { session }, or { problem: 'sold' | 'held' | 'changed' | 'unavailable' }.
     */
    buy: ({ quote, option, ownSession, successUrl, cancelUrl }) => oneAtATime(async (client) => {
      const ids = quote.items.map((item) => item.id);
      const load = async () => (await client.query(
        'SELECT * FROM specimens WHERE id = ANY($1::int[]) ORDER BY id', [ids])).rows;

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

      // An ID may have been saved before the Stripe key was added, so was never compared.
      for (const s of specimens.filter((x) => x.stripe_id.startsWith('price_'))) {
        try {
          await shop.checkId(s.stripe_id, s.price_cents);
        } catch (err) {
          console.error(`Specimen ${s.id} cannot be sold:`, err.message);
          return { problem: 'unavailable' };
        }
      }

      const { address: to, parcel } = quote;
      const names = specimens.map((s) => s.name).join(', ').slice(0, 450);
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
        payment_method_types: ['card'], // paid at once, so "complete" always means paid
        line_items: [
          ...specimens.map(lineItem),
          {
            quantity: 1,
            price_data: {
              currency: 'usd',
              unit_amount: option.cents,
              product_data: { name: `${option.handling_cents ? 'Shipping and handling' : 'Shipping'}: ${service}` },
            },
          },
        ],
        phone_number_collection: { enabled: true },
        expires_at: Math.floor(Date.now() / 1000) + HOLD_MINUTES * 60,
        success_url: successUrl,
        cancel_url: cancelUrl,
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
      return { name: session.metadata.specimen };
    },

    /** Marks sales whose buyer never came back to the site, and frees abandoned checkouts. */
    async settleAll() {
      await pool.query("DELETE FROM quotes WHERE created_at < now() - interval '1 day'");
      if (!stripe) return;
      const { rows } = await pool.query(
        'SELECT DISTINCT checkout_session AS id FROM specimens WHERE checkout_session IS NOT NULL');
      for (const { id } of rows) {
        try {
          await oneAtATime((client) => settle(id, client));
        } catch (err) {
          console.error(`Could not check the sale ${id}:`, err.message);
        }
      }
    },
  };
  return shop;
}
