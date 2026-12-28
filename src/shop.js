import Stripe from 'stripe';

const HOLD_MINUTES = 31; // Stripe's minimum is 30
const isMissing = (err) => err?.code === 'resource_missing';

/** A problem the person filling in the admin form can fix. */
export class ShopError extends Error {}

/**
 * Sells specimens through Stripe Checkout. Each specimen is one of a kind, so only one
 * checkout can be open for it at a time, and a finished checkout marks it sold.
 */
export function createShop({ pool, secretKey, stripeOptions = {} }) {
  const stripe = secretKey
    ? new Stripe(secretKey, { timeout: 10_000, maxNetworkRetries: 1, ...stripeOptions })
    : null;

  /** Runs work on one specimen while holding its row, so two buyers cannot overlap. */
  async function withSpecimen(id, work) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [specimen] } = await client.query('SELECT * FROM specimens WHERE id = $1 FOR UPDATE', [id]);
      const result = specimen && await work(specimen, client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** Looks up the specimen's checkout: 'sold', 'free', or the session if it is still open. */
  async function settle(specimen, client, { cancel = false } = {}) {
    if (specimen.sold) return 'sold';
    if (!specimen.checkout_session || !stripe) return 'free';
    let session;
    try {
      session = await stripe.checkout.sessions.retrieve(specimen.checkout_session);
      if (session.status === 'open' && cancel) {
        // If the buyer pays at this very moment Stripe refuses to expire it, so look again.
        session = await stripe.checkout.sessions.expire(session.id)
          .catch(() => stripe.checkout.sessions.retrieve(session.id));
      }
    } catch (err) {
      if (!isMissing(err)) throw err; // missing: the key was swapped, e.g. from test to live
    }
    if (session?.status === 'open') return session;
    const sold = session?.status === 'complete';
    await client.query(
      'UPDATE specimens SET sold = $2, checkout_session = NULL WHERE id = $1', [specimen.id, sold]);
    return sold ? 'sold' : 'free';
  }

  const lineItem = ({ stripe_id: id, price_cents: cents }) => (id.startsWith('price_')
    ? { price: id, quantity: 1 }
    : { price_data: { currency: 'usd', unit_amount: cents, product: id }, quantity: 1 });

  const shop = {
    enabled: Boolean(stripe),
    canBuy: (s) => Boolean(stripe && s.price_cents && s.stripe_id && !s.sold),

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

    /** Starts a checkout. Returns { session }, or { problem: 'sold' | 'held' | 'unavailable' }. */
    buy: (id, { ownSession, successUrl, cancelUrl }) => withSpecimen(id, async (specimen, client) => {
      const state = await settle(specimen, client);
      if (state === 'sold') return { problem: 'sold' };
      if (state !== 'free') return state.id === ownSession ? { session: state } : { problem: 'held' };
      if (!stripe || !specimen.price_cents || !specimen.stripe_id) return { problem: 'unavailable' };
      // The ID may have been saved before the Stripe key was added, so was never compared.
      if (specimen.stripe_id.startsWith('price_')) {
        try {
          await shop.checkId(specimen.stripe_id, specimen.price_cents);
        } catch (err) {
          console.error(`Specimen ${id} cannot be sold:`, err.message);
          return { problem: 'unavailable' };
        }
      }
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        payment_method_types: ['card'], // paid at once, so "complete" always means paid
        line_items: [lineItem(specimen)],
        shipping_address_collection: { allowed_countries: ['US'] },
        phone_number_collection: { enabled: true },
        expires_at: Math.floor(Date.now() / 1000) + HOLD_MINUTES * 60,
        success_url: successUrl,
        cancel_url: cancelUrl,
        metadata: { specimen_id: String(specimen.id), specimen: specimen.name },
        payment_intent_data: { description: specimen.name, metadata: { specimen_id: String(specimen.id) } },
      });
      await client.query('UPDATE specimens SET checkout_session = $2 WHERE id = $1', [id, session.id]);
      return { session };
    }),

    /** Ends any open checkout. Pass a session to end it only if it is that one. */
    release: (id, onlySession) => withSpecimen(id, (specimen, client) => {
      if (onlySession && specimen.checkout_session !== onlySession) return null;
      return settle(specimen, client, { cancel: true });
    }),

    /** For the thank-you page: the specimen just bought, or null if the session is not paid. */
    async completed(sessionId) {
      if (!stripe) return null;
      let session;
      try {
        session = await stripe.checkout.sessions.retrieve(sessionId);
      } catch (err) {
        if (isMissing(err)) return null;
        throw err;
      }
      const id = Number(session.metadata?.specimen_id);
      if (session.status !== 'complete' || !Number.isInteger(id)) return null;
      await withSpecimen(id, (s, client) => (s.checkout_session === sessionId ? settle(s, client) : null));
      return { name: session.metadata.specimen };
    },

    /** Marks sales whose buyer never came back to the site, and frees abandoned checkouts. */
    async settleAll() {
      if (!stripe) return;
      const { rows } = await pool.query(
        'SELECT id FROM specimens WHERE checkout_session IS NOT NULL AND NOT sold');
      for (const { id } of rows) {
        try {
          await withSpecimen(id, settle);
        } catch (err) {
          console.error(`Could not check the sale of specimen ${id}:`, err.message);
        }
      }
    },
  };
  return shop;
}
