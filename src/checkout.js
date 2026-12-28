import { randomBytes } from 'node:crypto';
import express from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { describeError } from './log.js';
import { isPacked } from './packing.js';
import { parseAddress } from './shipping.js';
import { snapshot } from './shop.js';

const MAX_ITEMS = 10;
const HOUR = 60 * 60 * 1000;

const PROBLEMS = {
  held: 'Someone else is buying a piece in your cart right now. If they do not finish, it will be free again within about 30 minutes.',
  sold: 'A piece in your cart has just been sold.',
  changed: 'A piece in your cart was changed since you chose shipping. Check your cart, then get shipping prices again.',
  unavailable: 'A piece in your cart cannot be bought online right now.',
  expired: 'Those shipping prices are out of date. Get them again below.',
  full: `A cart holds up to ${MAX_ITEMS} pieces, because each order ships in one box. Order these first.`,
  error: 'The payment page could not be opened. Try again in a moment.',
};

/** Whether a piece can go in the cart. Paying also needs its box size and a finished shop setup. */
export const forSale = (specimen) => Boolean(specimen.price_cents && !specimen.sold);

/** Cart, address, shipping choice and payment. */
export function checkoutRoutes({ config, pool, auth, shop, shipping, specimens }) {
  const router = express.Router();
  const form = express.urlencoded({ extended: false, limit: '10kb' });
  const readCookie = (req, name) => (req.headers.cookie || '')
    .match(new RegExp(`(?:^|;\\s*)${name}=([\\w.]{1,300})`))?.[1] || '';
  const setCookie = (req, res, name, value, maxAge) => res.cookie(name, value, {
    httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/', maxAge,
  });
  // One allowance for shipping prices and one for payments, per visitor.
  const limiter = () => rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator((config.onRailway && req.get('x-real-ip')) || req.ip),
    handler: (req, res) => res.status(429).render('message', {
      title: 'Too many tries', text: 'Wait 15 minutes, then try again.',
    }),
  });
  const cartIds = (req) => [...new Set(readCookie(req, 'rm_cart').split('.')
    .filter((id) => /^\d{1,9}$/.test(id)).map(Number))].slice(0, MAX_ITEMS);
  const saveCart = (req, res, ids) => (ids.length
    ? setCookie(req, res, 'rm_cart', ids.join('.'), 30 * 24 * HOUR)
    : res.clearCookie('rm_cart', { path: '/' }));

  router.use((req, res, next) => {
    const ids = cartIds(req);
    res.locals.cartCount = ids.length;
    res.locals.inCart = (specimen) => ids.includes(specimen.id) && forSale(specimen);
    next();
  });
  router.use(['/cart', '/thank-you'], (req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
    next();
  });

  async function loadCart(req, res) {
    const ids = cartIds(req);
    const found = await specimens.many(ids);
    const items = ids.map((id) => found.find((s) => s.id === id)).filter((s) => s && forSale(s));
    const removed = found.filter((s) => !items.includes(s)).map((s) => s.name);
    if (items.length !== ids.length) saveCart(req, res, items.map((s) => s.id));
    res.locals.cartCount = items.length;
    return {
      items,
      removed,
      open: !res.locals.setupMissing.length,
      unpacked: items.filter((s) => !isPacked(s)).map((s) => s.name),
      subtotal: items.reduce((sum, s) => sum + s.price_cents, 0),
    };
  }

  /** The address and prices this visitor was last given, or null once they are out of date. */
  async function loadQuote(req) {
    const { rows: [quote] } = await pool.query(
      "SELECT * FROM quotes WHERE token = $1 AND created_at > now() - interval '1 hour'", [readCookie(req, 'rm_quote')]);
    return quote || null;
  }

  const showCart = (res, cart, { address = {}, errors = [], status = 200 } = {}) =>
    res.status(status).render('cart', { title: 'Your cart', ...cart, address, errors });

  router.post('/cart/add/:id', auth.sameOriginOnly, async (req, res, next) => {
    const id = /^\d{1,9}$/.test(req.params.id) && Number(req.params.id);
    if (!id || !await specimens.get(id)) return next();
    const ids = cartIds(req);
    if (!ids.includes(id) && ids.length >= MAX_ITEMS) return res.redirect(303, '/cart?problem=full');
    saveCart(req, res, [...new Set([...ids, id])]);
    res.redirect(303, '/cart');
  });
  router.post('/cart/remove/:id', auth.sameOriginOnly, (req, res) => {
    saveCart(req, res, cartIds(req).filter((id) => id !== Number(req.params.id)));
    res.redirect(303, '/cart');
  });
  router.get('/cart', async (req, res) => {
    const [cart, quote] = [await loadCart(req, res), await loadQuote(req)];
    const errors = Object.hasOwn(PROBLEMS, req.query.problem) ? [PROBLEMS[req.query.problem]] : [];
    showCart(res, cart, { address: quote?.address, errors });
  });

  router.post('/cart/shipping', auth.sameOriginOnly, limiter(), form, async (req, res) => {
    const cart = await loadCart(req, res);
    if (!cart.items.length || cart.removed.length || !cart.open || cart.unpacked.length) return showCart(res, cart, parseAddress(req.body));
    const { address, errors } = parseAddress(req.body);
    if (errors.length) return showCart(res, cart, { address, errors, status: 400 });

    const { from, handlingCents } = res.locals.settings;
    let parcel;
    try {
      parcel = await shipping.quote(cart.items, { from, to: address, handlingCents });
    } catch {
      return showCart(res, cart, {
        address, errors: ['Shipping prices could not be loaded. Try again in a moment.'], status: 502,
      });
    }
    if (!parcel.options.length) {
      return showCart(res, cart, {
        address,
        errors: [`No carrier can take this order to that address. Check the address${
          cart.items.length > 1 ? ', or order fewer pieces at a time' : ''}.`],
        status: 422,
      });
    }
    const token = randomBytes(24).toString('hex');
    await pool.query('INSERT INTO quotes (token, items, address, parcel) VALUES ($1, $2, $3, $4)',
      [token, JSON.stringify(cart.items.map(snapshot)), address, parcel]);
    setCookie(req, res, 'rm_quote', token, HOUR);
    res.redirect(303, '/cart/shipping');
  });

  /** The visitor's quote, if it is still for exactly what is in the cart. */
  async function currentQuote(req, res) {
    const [cart, quote] = [await loadCart(req, res), await loadQuote(req)];
    const same = quote && JSON.stringify(cart.items.map(snapshot)) === JSON.stringify(quote.items);
    return { cart, quote: same ? quote : null };
  }

  router.get('/cart/shipping', async (req, res) => {
    const { cart, quote } = await currentQuote(req, res);
    if (!quote) return res.redirect(303, '/cart?problem=expired');
    res.render('shipping', { title: 'Choose shipping', ...cart, quote });
  });

  router.post('/cart/pay', auth.sameOriginOnly, limiter(), form, async (req, res) => {
    const { quote } = await currentQuote(req, res);
    // The browser only says which option. Its price comes from the saved quote.
    const option = quote && /^\d$/.test(req.body?.option) && quote.parcel.options[Number(req.body.option)];
    if (!option) return res.redirect(303, '/cart?problem=expired');
    let result;
    try {
      result = await shop.buy({
        quote,
        option,
        ownSession: readCookie(req, 'rm_checkout'),
        origin: res.locals.origin,
      });
    } catch (err) {
      console.error('Checkout could not be started:', describeError(err));
      result = { problem: 'error' };
    }
    if (result.problem) return res.redirect(303, `/cart?problem=${result.problem}`);
    setCookie(req, res, 'rm_checkout', result.session.id, HOUR);
    res.redirect(303, result.session.url);
  });

  /** Where Stripe's back link leads. Frees the pieces this visitor was holding. */
  router.get('/cart/cancel', async (req, res) => {
    const own = readCookie(req, 'rm_checkout');
    if (own) {
      await shop.cancel(own).catch((err) => console.error('Checkout could not be cancelled:', describeError(err)));
    }
    res.redirect(303, '/cart');
  });

  router.get('/thank-you', async (req, res, next) => {
    const id = typeof req.query.session_id === 'string' ? req.query.session_id : '';
    const order = /^cs_\w{1,200}$/.test(id) && await shop.completed(id);
    if (!order) return next();
    if (readCookie(req, 'rm_checkout') === id) {
      for (const name of ['rm_cart', 'rm_quote', 'rm_checkout']) res.clearCookie(name, { path: '/' });
      res.locals.cartCount = 0;
    }
    res.render('thank-you', { title: 'Thank you', order });
  });

  return router;
}
