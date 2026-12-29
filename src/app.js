import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import express from 'express';
import helmet from 'helmet';
import multer from 'multer';
import { createAlerts } from './alerts.js';
import { createAuth } from './auth.js';
import { checkoutRoutes, forSale } from './checkout.js';
import * as format from './format.js';
import { describeError } from './log.js';
import { addressLines, orderStore } from './orders.js';
import { isPacked } from './packing.js';
import { photoStore } from './photos.js';
import { parseSettings, settingsStore } from './settings.js';
import { createShipping, STATES } from './shipping.js';
import { createShop } from './shop.js';
import { videoStore } from './videos.js';
import { COLORS, NAME_AND_PLACE, parseForm, specimenStore } from './specimens.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEBHOOK_PATH = '/webhooks/stripe';
const MAX_PHOTOS = 10;
const MAX_PHOTO_MB = 25;
const MAX_VIDEOS = 3;
const MAX_VIDEO_MB = 300;

export function createApp({ config, pool, stripeOptions, shippoUrl, resendUrl }) {
  const app = express();
  const auth = createAuth(config);
  const specimens = specimenStore(pool);
  const photos = photoStore(config.photoDir);
  const videos = videoStore({ dir: config.videoDir, pool, photos });
  const orders = orderStore(pool);
  const alerts = createAlerts({ orders, apiKey: config.resendApiKey, to: config.orderEmail, baseUrl: resendUrl });
  const shop = createShop({ pool, orders, alerts, secretKey: config.stripeSecretKey, webhookSecret: config.stripeWebhookSecret, stripeOptions });
  const shipping = createShipping({ apiKey: config.shippoApiKey, baseUrl: shippoUrl });
  const settings = settingsStore(pool);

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
    isPacked, addressLines, forSale, inCart: () => false,
    COLORS, STATES, MAX_PHOTOS, MAX_PHOTO_MB, MAX_VIDEOS, MAX_VIDEO_MB,
    description: '', image: '', isAdmin: false, cartCount: 0, ordersToShip: 0,
  });

  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        upgradeInsecureRequests: config.onRailway ? [] : null,
        // The payment form post is redirected to Stripe.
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

  // Stripe reports payments here. The signature covers the exact bytes, so the body stays raw.
  app.post(WEBHOOK_PATH, express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
    if (!shop.webhookEnabled) {
      console.error('Stripe sent a message, but STRIPE_SECRET_KEY or STRIPE_WEBHOOK_SECRET is not set.');
      return res.status(503).send('Webhook is not set up');
    }
    let act;
    try {
      act = shop.webhook(req.body, req.get('stripe-signature') || '');
    } catch (err) {
      console.error('Rejected a webhook message:', err.message.split('\n')[0]);
      return res.status(400).send('Invalid signature');
    }
    await act(); // if the database is down this fails, and Stripe sends the message again
    res.send('ok');
  });

  app.use('/photos', express.static(config.photoDir, { immutable: true, maxAge: '1y', index: false }));
  app.use('/videos', express.static(config.videoDir, { immutable: true, maxAge: '1y', index: false }));
  app.use('/fonts', express.static(
    path.join(ROOT, 'node_modules/@fontsource-variable/hanken-grotesk/files'), { maxAge: '30d', index: false }));
  app.use(express.static(path.join(ROOT, 'public'), { maxAge: config.onRailway ? '1h' : 0 }));

  app.use((req, res, next) => {
    res.locals.isAdmin = auth.isAdmin(req);
    res.locals.origin = `${req.protocol}://${req.host}`;
    next();
  });

  app.use(async (req, res, next) => {
    res.locals.settings = await settings.get();
    if (res.locals.isAdmin) res.locals.ordersToShip = await orders.toShip();
    // What the owner still has to do before anyone can pay.
    res.locals.setupMissing = [
      !shop.enabled && 'Add STRIPE_SECRET_KEY in Railway.',
      !shipping.enabled && 'Add SHIPPO_API_KEY in Railway.',
      !res.locals.settings.from && 'Add your ship from address in Shipping settings.',
    ].filter(Boolean);
    next();
  });
  app.use(checkoutRoutes({ config, pool, auth, shop, shipping, specimens }));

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

  app.get('/specimens/:slug', async (req, res, next) => {
    const id = parseId(req.params.slug.split('-').at(-1));
    const specimen = id && await specimens.get(id);
    if (!specimen) return next();
    const canonical = format.specimenPath(specimen);
    if (req.path !== canonical) return res.redirect(301, canonical);
    res.render('specimen', {
      title: specimen.name,
      specimen,
      description: specimen.description.replace(/\s+/g, ' ').slice(0, 200),
      image: specimen.cover_key ? format.photoUrl(specimen.cover_key, 'large') : '',
    });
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
      webhookUrl: shop.webhookEnabled ? '' : res.locals.origin + WEBHOOK_PATH,
    });
  });

  admin.get('/orders', async (req, res) => {
    res.render('admin/orders', { title: 'Orders', orders: await orders.all(), alertsEnabled: alerts.enabled });
  });
  admin.post('/orders/:orderId/shipped', express.urlencoded({ extended: false, limit: '5kb' }), async (req, res, next) => {
    const id = parseId(req.params.orderId);
    if (!id) return next();
    await orders.setShipped(id, req.body?.shipped === '1');
    res.redirect(303, '/admin/orders');
  });

  const showSettings = (res, values, { errors = [], notice = '', status = 200 } = {}) =>
    res.status(status).render('admin/settings', { title: 'Shipping settings', values, errors, notice });
  admin.get('/settings', (req, res) => {
    showSettings(res, res.locals.settings, { notice: req.query.saved === '1' ? 'Saved.' : '' });
  });
  admin.post('/settings', express.urlencoded({ extended: false, limit: '10kb' }), async (req, res) => {
    const { values, errors } = parseSettings(req.body);
    if (errors.length) {
      return showSettings(res, { ...values, handlingText: req.body?.handling }, { errors, status: 400 });
    }
    await settings.save(values);
    res.redirect(303, '/admin/settings?saved=1');
  });

  const upload = multer({
    storage: multer.diskStorage({ destination: os.tmpdir() }),
    limits: { files: MAX_PHOTOS + MAX_VIDEOS, fileSize: MAX_VIDEO_MB * 1024 * 1024, fields: 50, fieldSize: 100 * 1024 },
  }).fields([{ name: 'photos', maxCount: MAX_PHOTOS }, { name: 'videos', maxCount: MAX_VIDEOS }]);

  const TOO_MANY = `Upload at most ${MAX_PHOTOS} photos and ${MAX_VIDEOS} videos at a time.`;
  const fileName = (file) => Buffer.from(file.originalname, 'latin1').toString('utf8');

  /** Runs the upload, turning "too big" and similar into a message for the form. */
  const receiveForm = (req, res, next) => upload(req, res, (err) => {
    if (err && !(err instanceof multer.MulterError)) return next(err);
    if (err) {
      req.uploadError = {
        LIMIT_FILE_SIZE: `A file is too large. Photos can be up to ${MAX_PHOTO_MB} MB and videos up to ${MAX_VIDEO_MB} MB.`,
        LIMIT_FILE_COUNT: TOO_MANY,
        LIMIT_UNEXPECTED_FILE: TOO_MANY,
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
        failed.push(fileName(file));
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
    const { photos: photoFiles = [], videos: videoFiles = [] } = req.files || {};
    const files = [...photoFiles, ...videoFiles];
    try {
      const { values, errors } = parseForm(req.body);
      const wasSelling = existing && (existing.price_cents !== values.price_cents
        || (values.soldChanged && values.sold));
      const bigPhoto = photoFiles.find((f) => f.size > MAX_PHOTO_MB * 1024 * 1024);
      if (bigPhoto) errors.push(`${fileName(bigPhoto)} is larger than ${MAX_PHOTO_MB} MB. Choose a smaller one.`);
      // A failed upload stops reading the form, so the other fields may be missing too.
      const problems = req.uploadError ? [req.uploadError] : errors;
      if (problems.length) {
        if (files.length) problems.push('Your photos and videos were not saved. Choose them again.');
        return showForm(res, {
          specimen: { photos: [], videos: [], ...existing, ...values, was_sold: req.body?.was_sold === '1' }, errors: problems, status: 400,
        });
      }
      const id = existing ? existing.id : await specimens.create(values);
      // End a checkout that is open at the old price before changing what is for sale.
      if (wasSelling) await shop.release(id);
      if (existing) await specimens.update(id, values);

      for (const file of videoFiles) await videos.add(id, { path: file.path, name: fileName(file) });
      if (videoFiles.length) videos.processAll(); // not waited for: it can take minutes
      const failed = await savePhotos(id, photoFiles);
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
    showForm(res, { specimen: { ...parseForm().values, photos: [], videos: [] } });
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
    await Promise.all([
      ...req.specimen.photos.map((p) => photos.remove(p.key)), ...req.specimen.videos.map((v) => videos.removeFiles(v)),
    ]);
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

  admin.post('/specimens/:id/videos/:videoId/delete', async (req, res) => {
    const videoId = parseId(req.params.videoId);
    if (videoId) await videos.remove(req.specimen.id, videoId);
    res.redirect(303, `/admin/specimens/${req.specimen.id}#videos`);
  });

  // ---- Errors ----

  app.use((req, res) => {
    res.status(404).render('message', {
      title: 'Page not found', text: 'There is no page at this address. The specimen may have been removed.',
    });
  });
  app.use((err, req, res, next) => {
    const status = res.statusCode >= 400 ? res.statusCode : err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status >= 500) console.error(describeError(err));
    if (res.headersSent) return next(err);
    res.status(status).render('message', status === 500
      ? { title: 'Something went wrong', text: 'The page could not be loaded. Try again in a moment.' }
      : { title: 'Request not accepted', text: 'Go back, reload the page and try again.' });
  });

  return {
    app,
    prepare: () => Promise.all([photos.prepare(), videos.prepare()]),
    processVideos: videos.processAll,
    settleSales: shop.settleAll,
  };
}
