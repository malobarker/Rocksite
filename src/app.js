import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import express from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import multer from 'multer';
import { createAuth } from './auth.js';
import * as format from './format.js';
import { photoStore } from './photos.js';
import { createShop, ShopError } from './shop.js';
import { COLORS, NAME_AND_PLACE, parseForm, specimenStore } from './specimens.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_PHOTOS = 10;
const MAX_PHOTO_MB = 25;

export function createApp({ config, pool, stripeOptions }) {
  const app = express();
  const auth = createAuth(config);
  const specimens = specimenStore(pool);
  const photos = photoStore(config.photoDir);
  const shop = createShop({ pool, secretKey: config.stripeSecretKey, stripeOptions });

  app.set('trust proxy', config.onRailway ? 1 : false);
  app.set('views', path.join(ROOT, 'views'));
  app.engine('ejs', ejs.renderFile);
  app.set('view engine', 'ejs');
  if (config.onRailway) app.enable('view cache');
  // Adds a fingerprint of the file to its address, so a new deploy never shows old cached styles.
  const fingerprints = new Map();
  const asset = (name) => {
    if (!fingerprints.has(name) || !config.onRailway) {
      const file = readFileSync(path.join(ROOT, 'public', name));
      fingerprints.set(name, createHash('sha256').update(file).digest('hex').slice(0, 10));
    }
    return `/${name}?v=${fingerprints.get(name)}`;
  };
  Object.assign(app.locals, format, {
    asset,
    siteName: "R&M's Rocks and Minerals",
    contactEmail: config.contactEmail,
    shopEnabled: shop.enabled, canBuy: shop.canBuy,
    COLORS, MAX_PHOTOS, MAX_PHOTO_MB,
    description: '', image: '', isAdmin: false,
  });

  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        upgradeInsecureRequests: config.onRailway ? [] : null,
        // The Buy button's form post is redirected to Stripe.
        formAction: ["'self'", 'https://checkout.stripe.com'],
      },
    },
    // Helmet's default (no-referrer) makes browsers send "Origin: null" on form posts.
    referrerPolicy: { policy: 'same-origin' },
  }));

  app.get('/healthz', async (req, res) => {
    await pool.query('SELECT 1');
    res.send('ok');
  });

  app.use('/photos', express.static(config.photoDir, { immutable: true, maxAge: '1y', index: false }));
  app.use('/fonts', express.static(
    path.join(ROOT, 'node_modules/@fontsource-variable/hanken-grotesk/files'), { maxAge: '30d', index: false }));
  app.use(express.static(path.join(ROOT, 'public'), { maxAge: config.onRailway ? '1h' : 0 }));

  app.use((req, res, next) => {
    res.locals.isAdmin = auth.isAdmin(req);
    res.locals.origin = `${req.protocol}://${req.host}`;
    next();
  });

  const parseId = (text) => (/^\d{1,9}$/.test(text) ? Number(text) : null);

  // ---- Public pages ----

  const text = (v) => (typeof v === 'string' ? v.trim() : '');
  const colorFrom = (v) => (COLORS.includes(text(v)) ? text(v) : '');
  /** Builds links to other pages of the same results. */
  const pager = (base, filters, hash = '') => (page) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...filters, page })) if (v) params.set(k, v);
    return `${base}?${params}${hash}`;
  };

  app.get('/', async (req, res) => {
    const filters = { q: text(req.query.q).slice(0, 200), color: colorFrom(req.query.color) };
    const [featured, result] = await Promise.all([
      specimens.featured(),
      specimens.search({ ...filters, fields: NAME_AND_PLACE, page: parseId(text(req.query.page)) || 1 }),
    ]);
    res.render('home', { title: '', featured, filters, result, pageUrl: pager('/', filters, '#gallery') });
  });

  app.get('/specimens', async (req, res) => {
    const filters = {
      q: text(req.query.q).slice(0, 200),
      color: colorFrom(req.query.color),
      sort: req.query.sort === 'name' ? 'name' : 'newest',
    };
    const result = await specimens.search({ ...filters, page: parseId(text(req.query.page)) || 1 });
    res.render('gallery', { title: 'Search the collection', filters, result, pageUrl: pager('/specimens', filters) });
  });

  const PROBLEMS = {
    held: 'Someone else is buying this piece right now. If they do not finish, it will be free again within about 30 minutes.',
    unavailable: 'This piece cannot be bought online right now.',
    error: 'The payment page could not be opened. Try again in a moment.',
  };

  app.get('/specimens/:slug', async (req, res, next) => {
    const id = parseId(req.params.slug.split('-').at(-1));
    const specimen = id && await specimens.get(id);
    if (!specimen) return next();
    const canonical = format.specimenPath(specimen);
    if (req.path !== canonical) return res.redirect(301, canonical);
    res.render('specimen', {
      title: specimen.name,
      specimen,
      problem: PROBLEMS[req.query.problem] || '',
      description: specimen.description.replace(/\s+/g, ' ').slice(0, 200),
      image: specimen.cover_key ? format.photoUrl(specimen.cover_key, 'large') : '',
    });
  });

  // ---- Buying ----

  const HOLD_COOKIE = 'rm_checkout';
  const ownSession = (req) => (req.headers.cookie || '').match(/(?:^|;\s*)rm_checkout=(cs_\w{1,200})/)?.[1];
  const buyLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator((config.onRailway && req.get('x-real-ip')) || req.ip),
    handler: (req, res) => res.status(429).render('message', {
      title: 'Too many tries', text: 'Wait 15 minutes, then try again.',
    }),
  });

  app.post('/buy/:id', auth.sameOriginOnly, buyLimiter, async (req, res, next) => {
    const specimen = await specimens.get(parseId(req.params.id));
    if (!specimen) return next();
    const page = format.specimenPath(specimen);
    let result;
    try {
      result = await shop.buy(specimen.id, {
        ownSession: ownSession(req),
        successUrl: `${res.locals.origin}/thank-you?session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${res.locals.origin}/buy/${specimen.id}/cancel`,
      });
    } catch (err) {
      console.error('Checkout could not be started:', err.message);
      result = { problem: 'error' };
    }
    if (result?.session) {
      res.cookie(HOLD_COOKIE, result.session.id, {
        httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/', maxAge: 60 * 60 * 1000,
      });
      return res.redirect(303, result.session.url);
    }
    // A sold piece needs no message: its page says so.
    res.redirect(303, result?.problem === 'sold' ? page : `${page}?problem=${result?.problem}`);
  });

  /** Where Stripe's back link leads. Frees the piece at once if this visitor was holding it. */
  app.get('/buy/:id/cancel', async (req, res, next) => {
    const specimen = await specimens.get(parseId(req.params.id));
    if (!specimen) return next();
    const own = ownSession(req);
    if (own) {
      await shop.release(specimen.id, own)
        .catch((err) => console.error('Checkout could not be cancelled:', err.message));
    }
    res.redirect(303, format.specimenPath(specimen));
  });

  app.get('/thank-you', async (req, res, next) => {
    const id = text(req.query.session_id);
    const order = /^cs_\w{1,200}$/.test(id) && await shop.completed(id);
    if (!order) return next();
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
    res.render('thank-you', { title: 'Thank you', order });
  });

  // ---- Admin ----

  const admin = express.Router();
  app.use('/admin', admin);
  admin.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
    next();
  });
  admin.use(auth.sameOriginOnly);

  admin.get('/login', (req, res) => {
    if (res.locals.isAdmin) return res.redirect('/admin');
    res.render('admin/login', { title: 'Sign in', error: '' });
  });
  admin.post('/login', auth.loginLimiter, express.urlencoded({ extended: false, limit: '5kb' }), (req, res) => {
    if (!auth.passwordMatches(req.body?.password)) {
      return res.status(401).render('admin/login', { title: 'Sign in', error: 'That password is not right.' });
    }
    auth.signIn(req, res);
    res.redirect(303, '/admin');
  });

  admin.use(auth.requireAdmin); // everything below needs a signed-in admin

  admin.post('/logout', (req, res) => {
    auth.signOut(req, res);
    res.redirect(303, '/');
  });

  admin.get('/', async (req, res) => {
    res.render('admin/list', {
      title: 'Admin', items: await specimens.all(), deleted: req.query.deleted === '1',
    });
  });

  const upload = multer({
    storage: multer.diskStorage({ destination: os.tmpdir() }),
    limits: { files: MAX_PHOTOS, fileSize: MAX_PHOTO_MB * 1024 * 1024, fields: 40, fieldSize: 100 * 1024 },
  }).array('photos', MAX_PHOTOS);

  /** Runs the upload, turning "too big" and similar into a message for the form. */
  const receiveForm = (req, res, next) => upload(req, res, (err) => {
    if (err && !(err instanceof multer.MulterError)) return next(err);
    if (err) {
      req.uploadError = {
        LIMIT_FILE_SIZE: `A photo is larger than ${MAX_PHOTO_MB} MB. Choose a smaller one.`,
        LIMIT_FILE_COUNT: `Upload at most ${MAX_PHOTOS} photos at a time.`,
        LIMIT_UNEXPECTED_FILE: `Upload at most ${MAX_PHOTOS} photos at a time.`,
      }[err.code] || 'The upload failed. Try again.';
    }
    next();
  });

  /** Stores the uploaded photos and returns the names of any that could not be read. */
  async function savePhotos(id, files) {
    const failed = [];
    for (const file of files) {
      let saved;
      try {
        saved = await photos.save(file.path);
      } catch (err) {
        console.error('Photo could not be processed:', err.message);
        failed.push(Buffer.from(file.originalname, 'latin1').toString('utf8'));
        continue;
      }
      try {
        await specimens.addPhoto(id, saved);
      } catch (err) {
        await photos.remove(saved.key);
        throw err;
      }
    }
    return failed;
  }

  const showForm = (res, { specimen, errors = [], notice = '', status = 200 }) =>
    res.status(status).render('admin/form', {
      title: specimen.id ? `Edit ${specimen.name}` : 'Add a specimen', specimen, errors, notice,
    });

  /** Shared by "add" and "edit": existing is null when adding. */
  async function submitForm(req, res, existing) {
    const files = req.files || [];
    try {
      const { values, errors } = parseForm(req.body);
      const wasSelling = existing && (existing.price_cents !== values.price_cents
        || existing.stripe_id !== values.stripe_id || (values.soldChanged && values.sold));
      const idIsNew = values.stripe_id && (!existing || existing.stripe_id !== values.stripe_id
        || existing.price_cents !== values.price_cents);
      if (!errors.length && !req.uploadError && idIsNew && shop.enabled) {
        try {
          values.price_cents = await shop.checkId(values.stripe_id, values.price_cents);
        } catch (err) {
          if (!(err instanceof ShopError)) throw err;
          errors.push(err.message);
        }
      }
      // A failed upload stops reading the form, so the other fields may be missing too.
      const problems = req.uploadError ? [req.uploadError] : errors;
      if (problems.length) {
        if (files.length) problems.push('Your photos were not saved. Choose them again.');
        return showForm(res, {
          specimen: { photos: [], ...existing, ...values, was_sold: req.body?.was_sold === '1' }, errors: problems, status: 400,
        });
      }
      const id = existing ? existing.id : await specimens.create(values);
      // End a checkout that is open at the old price before changing what is for sale.
      if (wasSelling) await shop.release(id);
      if (existing) await specimens.update(id, values);

      const failed = await savePhotos(id, files);
      if (failed.length) {
        return showForm(res, {
          specimen: await specimens.get(id),
          errors: [`The specimen was saved, but these photos could not be read: ${failed.join(', ')}. `
            + 'If they are HEIC files from an iPhone, export them as JPEG and add them again.'],
          status: 422,
        });
      }
      res.redirect(303, `/admin/specimens/${id}?saved=1`);
    } finally {
      await Promise.all(files.map((f) => fs.rm(f.path, { force: true })));
    }
  }

  admin.get('/specimens/new', (req, res) => {
    showForm(res, { specimen: { ...parseForm().values, photos: [] } });
  });
  admin.post('/specimens', receiveForm, (req, res) => submitForm(req, res, null));

  admin.param('id', async (req, res, next, value) => {
    const id = parseId(value);
    req.specimen = id && await specimens.get(id);
    next(req.specimen ? undefined : 'route');
  });
  admin.get('/specimens/:id', (req, res) => {
    showForm(res, { specimen: req.specimen, notice: req.query.saved === '1' ? 'Saved.' : '' });
  });
  admin.post('/specimens/:id', receiveForm, (req, res) => submitForm(req, res, req.specimen));

  admin.post('/specimens/:id/delete', async (req, res) => {
    await shop.release(req.specimen.id);
    await specimens.remove(req.specimen.id);
    await Promise.all(req.specimen.photos.map((p) => photos.remove(p.key)));
    res.redirect(303, '/admin?deleted=1');
  });
  admin.post('/specimens/:id/photos/:photoId/cover', async (req, res) => {
    const photo = req.specimen.photos.find((p) => p.id === parseId(req.params.photoId));
    if (photo) await specimens.setCover(req.specimen.id, photo.id);
    res.redirect(303, `/admin/specimens/${req.specimen.id}#photos`);
  });
  admin.post('/specimens/:id/photos/:photoId/delete', async (req, res) => {
    const photoId = parseId(req.params.photoId);
    const removed = photoId && await specimens.removePhoto(req.specimen.id, photoId);
    if (removed) await photos.remove(removed.key);
    res.redirect(303, `/admin/specimens/${req.specimen.id}#photos`);
  });

  // ---- Errors ----

  app.use((req, res) => {
    res.status(404).render('message', {
      title: 'Page not found', text: 'There is no page at this address. The specimen may have been removed.',
    });
  });
  app.use((err, req, res, next) => {
    const status = res.statusCode >= 400 ? res.statusCode : err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status >= 500) console.error(err);
    if (res.headersSent) return next(err);
    res.status(status).render('message', status === 500
      ? { title: 'Something went wrong', text: 'The page could not be loaded. Try again in a moment.' }
      : { title: 'Request not accepted', text: 'Go back, reload the page and try again.' });
  });

  return { app, prepare: photos.prepare, settleSales: shop.settleAll };
}
