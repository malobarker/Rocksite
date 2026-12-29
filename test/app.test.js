// Runs against a throwaway database: TEST_DATABASE_URL=postgres://... npm test
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import ffmpegPath from 'ffmpeg-static';
import sharp from 'sharp';
import Stripe from 'stripe';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createPool, prepareDatabase } from '../src/db.js';
import { priceText, sizeText, specimenPath, weightText } from '../src/format.js';
import { sizeFromText, weightFromText } from '../src/measure.js';
import { combinedBoxes, packOrder } from '../src/packing.js';
import { startFakeResend } from './fake-resend.js';
import { startFakeShippo } from './fake-shippo.js';
import { startFakeStripe } from './fake-stripe.js';

const PASSWORD = 'correct horse battery';
const env = { DATABASE_URL: process.env.TEST_DATABASE_URL, ADMIN_PASSWORD: PASSWORD, SESSION_SECRET: 'x'.repeat(40), CONTACT_EMAIL: 'hello@example.com', STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_test', SHIPPO_API_KEY: 'shippo_test_x', RESEND_API_KEY: 're_test', ORDER_EMAIL: 'owner@example.com' };
let processVideos, videoRoot, resend, shippo, stripe, settleSales, pool, server, base, dir, cookie;

const send = (url, { headers = {}, ...options } = {}) =>
  fetch(base + url, { redirect: 'manual', ...options, headers: { origin: base, cookie: cookie || '', ...headers } });
const login = (password) => send('/admin/login', { method: 'POST', body: new URLSearchParams({ password }) });
const form = (fields, files = []) => {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  for (const [name, data] of files) body.append('photos', new Blob([data]), name);
  return body;
};
const photo = () => sharp({ create: { width: 900, height: 600, channels: 3, background: '#63c' } })
  .withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '40/1 0/1 0/1' } }).jpeg().toBuffer();

before(async () => {
  if (!env.DATABASE_URL) throw new Error('Set TEST_DATABASE_URL to an empty test database.');
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rm-test-'));
  videoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rm-test-'));
  pool = createPool(env.DATABASE_URL);
  await prepareDatabase(pool, 1);
  await prepareDatabase(pool, 1); // starting twice must be harmless
  const { count } = (await pool.query('SELECT count(*)::int FROM specimens')).rows[0];
  if (count) throw new Error('TEST_DATABASE_URL is not empty. Refusing to touch it.');
  stripe = await startFakeStripe();
  shippo = await startFakeShippo();
  resend = await startFakeResend();
  const created = createApp({ config: { ...loadConfig(env), photoDir: dir, videoDir: path.join(videoRoot, 'videos') }, pool, stripeOptions: stripe.options, shippoUrl: shippo.url, resendUrl: resend.url });
  const { app, prepare } = created;
  ({ settleSales, processVideos } = created);
  await prepare();
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server?.close();
  server?.closeAllConnections();
  stripe?.close();
  shippo?.close();
  resend?.close();
  await pool?.end();
  if (dir) await fs.rm(dir, { recursive: true, force: true });
  if (videoRoot) await fs.rm(videoRoot, { recursive: true, force: true });
});

test('config refuses unsafe setups', () => {
  assert.throws(() => loadConfig({}), /DATABASE_URL[\s\S]*ADMIN_PASSWORD[\s\S]*SESSION_SECRET/);
  assert.throws(() => loadConfig({ ...env, RAILWAY_ENVIRONMENT_NAME: 'production' }), /volume/);
  assert.equal(loadConfig({ ...env, RAILWAY_ENVIRONMENT_NAME: 'p', RAILWAY_VOLUME_MOUNT_PATH: '/data' }).photoDir, '/data/photos');
});

test('sizes, weights, prices and links read well', () => {
  assert.equal(sizeText({ length_in: 3.5, width_in: 2, height_in: 1.25 }), '3.5 × 2 × 1.25 in');
  assert.equal(sizeText({ length_in: null, width_in: null, height_in: null, dimensions: 'fist sized' }), 'fist sized');
  assert.equal(weightText({ weight_lbs: 1, weight_ozs: 4 }), '1 lb 4 oz');
  assert.equal(weightText({ weight_lbs: null, weight_ozs: 4.5 }), '4.5 oz');
  assert.equal(priceText({ price_cents: 120000 }), '$1,200');
  assert.equal(priceText({ price_cents: 4550 }), '$45.50');
  assert.deepEqual(sizeFromText('6 × 4 x 3 cm'), [2.36, 1.57, 1.18]);
  assert.deepEqual(sizeFromText('9 cm'), [3.54, null, null]);
  assert.equal(sizeFromText('about 9 cm'), null);
  assert.equal(sizeFromText('6 x 4'), null, 'no unit, so do not guess');
  assert.deepEqual(weightFromText('120 g'), [null, 4.23]);
  assert.deepEqual(weightFromText('1 kg'), [2, 3.27]);
  assert.deepEqual(weightFromText('1.5 lbs'), [1, 8]);
  assert.equal(specimenPath({ id: 4, name: 'Blue Kyänite!' }), '/specimens/blue-kyanite-4');
});

test('admin is closed without a session', async () => {
  for (const url of ['/admin', '/admin/specimens/new', '/admin/specimens/1']) {
    const res = await send(url);
    assert.equal(res.headers.get('location'), '/admin/login', url);
  }
  const res = await send('/admin/specimens', { method: 'POST', body: form({ name: 'Nope' }) });
  assert.equal(res.headers.get('location'), '/admin/login');
  assert.equal((await send('/admin', { headers: { cookie: `rm_admin=${Date.now() + 1e9}.forged` } })).status, 303);
  assert.equal((await login('wrong')).status, 401);
});

test('add, find, edit and delete a specimen with photos', async () => {
  const signedIn = await login(PASSWORD);
  assert.equal(signedIn.status, 303);
  assert.match(signedIn.headers.get('set-cookie'), /HttpOnly; SameSite=Lax/);
  cookie = signedIn.headers.get('set-cookie').split(';')[0];

  const crossSite = await send('/admin/specimens', {
    method: 'POST', body: form({ name: 'Evil' }), headers: { origin: 'https://evil.example' },
  });
  assert.equal(crossSite.status, 403);

  const fields = { name: 'Amethyst <b>', color: 'Purple 100%', length_in: '3.5', width_in: '2', weight_lbs: '1', weight_ozs: '20', locality: 'Uruguay' };
  const added = await send('/admin/specimens', { method: 'POST', body: form(fields, [['a.jpg', await photo()], ['b.jpg', await photo()]]) });
  assert.equal(added.status, 303);
  const id = added.headers.get('location').match(/\d+/)[0];

  const files = await fs.readdir(dir);
  assert.equal(files.length, 4);
  const meta = await sharp(path.join(dir, files[0])).metadata();
  assert.equal(meta.format, 'webp');
  assert.equal(meta.exif, undefined, 'location data must be stripped');
  assert.equal((await send(`/photos/${files[0]}`)).status, 200);

  const count = async (query) => Number((await (await send(`/specimens?${query}`)).text()).match(/role="status">\s*(\d+)/)[1]);
  for (const query of ['q=amethyst', 'q=uruguay+PURPLE', 'q=100%25', 'page=99']) {
    assert.equal(await count(query), 1, query);
  }
  for (const query of ['q=amethyst+brazil', 'q=1%250']) {
    assert.equal(await count(query), 0, query);
  }

  const old = await send(`/specimens/old-name-${id}`);
  assert.equal(old.status, 301);
  const page = await (await send(old.headers.get('location'))).text();
  assert.match(page, /Amethyst &lt;b&gt;/);
  assert.match(page, /3\.5 × 2 in/);
  assert.match(page, /2 lbs 4 oz/);
  assert.doesNotMatch(page, /Add to cart/);
  assert.equal((await send('/')).status, 200);

  const photoIds = (await pool.query('SELECT id FROM photos ORDER BY id')).rows.map((r) => r.id);
  await send(`/admin/specimens/${id}/photos/${photoIds[1]}/cover`, { method: 'POST' });
  await send(`/admin/specimens/${id}/photos/${photoIds[0]}/delete`, { method: 'POST' });
  assert.equal((await fs.readdir(dir)).length, 2);

  const edited = await send(`/admin/specimens/${id}`, { method: 'POST', body: form({ ...fields, name: 'Citrine' }) });
  assert.equal(edited.status, 303);
  assert.equal(await count('q=citrine'), 1);

  const bad = await send(`/admin/specimens/${id}`, { method: 'POST', body: form(fields, [['notes.heic', 'not an image']]) });
  assert.equal(bad.status, 422);
  assert.match(await bad.text(), /notes\.heic/);

  const invalid = await send('/admin/specimens', { method: 'POST', body: form({ name: '', color: 'keep me' }) });
  assert.equal(invalid.status, 400);
  assert.match(await invalid.text(), /Enter a name[\s\S]*keep me/);

  const tooBig = await send('/admin/specimens', {
    method: 'POST', body: form({ name: 'Big one' }, [['big.jpg', Buffer.alloc(26 * 1024 * 1024)]]),
  });
  assert.equal(tooBig.status, 400);
  assert.match(await tooBig.text(), /larger than 25 MB[\s\S]*Big one/);

  assert.equal((await send(`/admin/specimens/${id}/delete`, { method: 'POST' })).status, 303);
  assert.deepEqual(await fs.readdir(dir), []);
  assert.equal((await send(`/specimens/amethyst-${id}`)).status, 404);
});

test('videos: converted, private location removed, deleted', async () => {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'rm-clip-'));
  const run = (...args) => spawnSync(ffmpegPath, ['-hide_banner', '-y', ...args], { encoding: 'utf8' }).stderr;
  // Like an iPhone: HEVC in HDR, in a MOV, with sound and a position.
  const clip = path.join(work, 'clip.mov');
  run('-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=1', '-f', 'lavfi', '-i', 'sine=duration=1',
    '-vf', 'setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc', '-c:v', 'libx265', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p10le',
    '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc',
    '-movflags', 'use_metadata_tags', '-metadata', 'com.apple.quicktime.location.ISO6709=+40.0150-105.2705/', clip);
  assert.match(run('-i', clip), /40\.0150[\s\S]*hevc[^\n]*arib-std-b67/);

  const body = form({ name: 'Moving opal' });
  body.append('videos', new Blob([await fs.readFile(clip)]), 'clip.mov');
  body.append('videos', new Blob(['not a video']), 'notes.mov');
  const saved = await send('/admin/specimens', { method: 'POST', body });
  assert.equal(saved.status, 303);
  const id = saved.headers.get('location').match(/\d+/)[0];
  await processVideos();

  const { rows } = await pool.query('SELECT * FROM videos ORDER BY id');
  assert.deepEqual(rows.map((v) => [v.name, v.status]), [['clip.mov', 'ready'], ['notes.mov', 'failed']]);
  assert.deepEqual([rows[0].width, rows[0].height], [1280, 720]);
  assert.deepEqual(await fs.readdir(path.join(videoRoot, 'videos-incoming')), [], 'originals are not kept');

  const url = `/videos/${rows[0].key}.mp4`;
  const part = await send(url, { headers: { range: 'bytes=0-99', cookie: '' } });
  assert.deepEqual([part.status, part.headers.get('content-type')], [206, 'video/mp4'], 'iPhones need parts of the file');
  const result = path.join(work, 'result.mp4');
  await fs.writeFile(result, Buffer.from(await (await send(url)).arrayBuffer()));
  const info = run('-i', result);
  assert.match(info, /h264[^\n]*yuv420p\([^\n]*bt709/);
  assert.match(info, /Audio: aac/);
  assert.doesNotMatch(info, /location|40\.0150/);
  assert.equal((await fs.readFile(result)).includes('40.0150'), false);

  const page = await (await send(`/specimens/moving-opal-${id}`, { headers: { cookie: '' } })).text();
  assert.equal(page.match(/<video/g).length, 1);
  assert.ok(page.includes(url));
  assert.doesNotMatch(page, /No photo yet/);
  assert.ok((await (await send('/')).text()).includes(`/photos/${rows[0].poster_key}-small.webp`), 'a still stands in for a photo');
  assert.match(await (await send(`/admin/specimens/${id}`)).text(), /could not be read/);

  await send(`/admin/specimens/${id}/videos/${rows[1].id}/delete`, { method: 'POST' });
  await send(`/admin/specimens/${id}/delete`, { method: 'POST' });
  assert.deepEqual([await fs.readdir(path.join(videoRoot, 'videos')), await fs.readdir(dir)], [[], []]);
  await fs.rm(work, { recursive: true });
});

test('home page: search by name and place, color buttons, one featured specimen', async () => {
  const add = async (fields) => {
    const res = await send('/admin/specimens', { method: 'POST', body: form(fields) });
    return res.headers.get('location').match(/\d+/)[0];
  };
  const names = async (query) => {
    const html = await (await send(`/?${query}`)).text();
    return [...html.matchAll(/<h3>(.*?)<\/h3>/g)].map((m) => m[1]).sort();
  };
  const featured = async () => (await (await send('/')).text()).match(/<section class="featured"[\s\S]*?<h2><a[^>]*>(.*?)</)[1];

  await add({ name: 'Fluorite', locality: 'Illinois', color_group: 'Purple', featured: 'on', description: 'mentions Oregon' });
  const sunstone = await add({ name: 'Sunstone', locality: 'Plush, Oregon', color_group: 'Gold' });
  await add({ name: 'Basalt', color_group: 'Beige' });

  assert.deepEqual(await names(''), ['Basalt', 'Fluorite', 'Sunstone']);
  assert.deepEqual(await names('q=oregon'), ['Sunstone'], 'place, but not description');
  assert.deepEqual(await names('q=FLUOR'), ['Fluorite']);
  assert.deepEqual(await names('color=Purple'), ['Fluorite']);
  assert.deepEqual(await names('color=Purple&q=oregon'), []);
  assert.deepEqual(await names('color=constructor'), ['Basalt', 'Fluorite', 'Sunstone']);

  assert.equal(await featured(), 'Fluorite');
  await send(`/admin/specimens/${sunstone}`, { method: 'POST', body: form({ name: 'Sunstone', color_group: 'Gold', featured: 'on' }) });
  assert.equal(await featured(), 'Sunstone');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM specimens WHERE featured')).rows[0].n, 1);
  const stylesheet = (await (await send('/')).text()).match(/\/styles\.css\?v=[0-9a-f]{10}/)[0];
  assert.equal((await send(stylesheet)).status, 200, 'fingerprinted so browsers drop old styles');
  assert.match(await (await send('/')).text(), /mailto:hello@example\.com/);

  // Specimens saved before the color buttons existed get a color from their description, once.
  await pool.query(`UPDATE specimens SET color_group = NULL, color = 'Deep blue to green' WHERE name = 'Basalt'`);
  await prepareDatabase(pool, 1);
  assert.deepEqual(await names('color=Blue'), ['Basalt']);
  await pool.query(`UPDATE specimens SET color_group = '' WHERE name = 'Basalt'`);
  await prepareDatabase(pool, 1);
  assert.deepEqual(await names('color=Blue'), []);
  await pool.query('DELETE FROM specimens');
});

test('orders are packed into one box, and flat rate only when it fits', () => {
  assert.deepEqual(combinedBoxes([[4, 6, 5]])[0], [6, 5, 4]);
  assert.deepEqual(combinedBoxes(Array(4).fill([5, 5, 5]))[0], [10, 10, 5]);
  const piece = (l, w, h, lbs, ozs) => ({ box_length_in: l, box_width_in: w, box_height_in: h, packed_lbs: lbs, packed_ozs: ozs });
  const flat = (...pieces) => packOrder(pieces).flatRate?.template;
  assert.equal(flat(piece(1.5, 5, 8, 1, null)), 'USPS_SmallFlatRateBox', 'turned to fit');
  assert.equal(flat(piece(6, 6, 4, 1, null)), 'USPS_MediumFlatRateBox1');
  assert.equal(flat(piece(13, 11, 3, 1, null)), 'USPS_MediumFlatRateBox2');
  assert.equal(flat(piece(11.9, 11, 5, 1, null)), 'USPS_LargeFlatRateBox');
  assert.equal(flat(piece(12, 12, 6, 1, null)), undefined, 'outside size of the large box');
  assert.equal(flat(piece(6, 6, 4, 70, null)), 'USPS_MediumFlatRateBox1');
  assert.equal(flat(piece(6, 6, 4, 70, 1)), undefined, 'over 70 lbs');
  assert.equal(flat(piece(5, 5, 5, 1, null), piece(5, 5, 5, 1, null)), 'USPS_MediumFlatRateBox1');
  assert.equal(packOrder([piece(5, 5, 5, 1, 12), piece(5, 5, 5, null, 6.5)]).ounces, 34.5);
});

test('selling: cart, shipping choice, one buyer at a time, sold', async () => {
  const save = (fields, id = '') => send(`/admin/specimens${id && `/${id}`}`, { method: 'POST', body: form({ name: 'Geode', ...fields }) });
  const row = async (id) => (await pool.query('SELECT * FROM specimens WHERE id = $1', [id])).rows[0];
  const post = (fields = {}) => ({ method: 'POST', body: new URLSearchParams(fields) });
  const packed = { packed_lbs: '1', packed_ozs: '20', box_length_in: '6', box_width_in: '5', box_height_in: '4' };
  const address = { name: 'Bo Buyer', street1: '1 Main St', street2: 'Apt 2', city: 'Austin', state: 'TX', zip: '78701' };

  // A visitor with their own cookies.
  const visitor = () => {
    const jar = new Map();
    const go = async (url, options = {}) => {
      const res = await send(url, { ...options, headers: { cookie: [...jar].map((c) => c.join('=')).join('; ') } });
      for (const line of res.headers.getSetCookie()) {
        const [, name, value] = line.match(/^([^=]+)=([^;]*)/);
        if (value) jar.set(name, value); else jar.delete(name);
      }
      return res;
    };
    const to = async (...args) => (await go(...args)).headers.get('location');
    return {
      jar, go, to,
      choose: async (...ids) => {
        for (const id of ids) await go(`/cart/add/${id}`, post());
        return to('/cart/shipping', post(address));
      },
      pay: (option = '0') => to('/cart/pay', post({ option })),
    };
  };

  for (const [fields, problem] of [
    [{ price: 'lots' }, /Price must be/], [{ price: '0.10' }, /Price must be/],
    [{ length_in: 'big' }, /Length must be/], [{ box_width_in: '-1' }, /Box width must be/],
  ]) {
    const res = await save(fields);
    assert.equal(res.status, 400);
    assert.match(await res.text(), problem);
  }

  const create = async (fields) => Number((await save(fields)).headers.get('location').match(/\d+/)[0]);
  const id = await create({ price: '45', ...packed });
  const other = await create({ name: 'Agate', price: '1,200.50', ...packed, packed_ozs: '' });
  const unpacked = await create({ name: 'Loose', price: '5' });
  const unpriced = await create({ name: 'Bare', ...packed });
  assert.deepEqual([(await row(id)).packed_lbs, (await row(id)).packed_ozs], [2, 4]);

  // A priced rock can always go in the cart, but nobody can pay until the setup is done.
  const page = async (n, slug = 'geode') => (await send(`/specimens/${slug}-${n}`)).text();
  const early = visitor();
  for (const url of ['/', '/specimens']) assert.match(await (await early.go(url)).text(), new RegExp(`action="/cart/add/${id}"`));
  assert.match(await (await early.go(`/specimens/geode-${id}`)).text(), /Add to cart/);
  assert.doesNotMatch(await (await early.go(`/specimens/geode-${id}`)).text(), /Only you can see this/);
  assert.match(await page(unpacked, 'loose'), /Only you can see this[\s\S]*box size[\s\S]*ship from address/);
  await early.go(`/cart/add/${id}`, post());
  assert.match(await (await early.go('/cart')).text(), /Online payment is not open yet[\s\S]*hello@example\.com/);
  assert.equal(await early.to('/cart/shipping', post(address)), null);
  assert.match(await (await early.go('/')).text(), /In your cart/);
  assert.match(await (await send('/admin')).text(), /Add your ship from address/);
  assert.equal((await send('/admin/settings', { headers: { cookie: '' } })).headers.get('location'), '/admin/login');
  assert.equal((await send('/admin/settings', post({ ...address, zip: '1' }))).status, 400);
  assert.equal((await send('/admin/settings', post({ ...address, handling: '-3' }))).status, 400);
  const shop = { ...address, name: 'R&M', street2: '', city: 'Denver', state: 'CO', zip: '80202', phone: '555-0100' };
  assert.equal((await send('/admin/settings', post({ ...shop, handling: '$3.50' }))).status, 303);
  assert.match(await (await send('/admin/settings')).text(), /value="3\.50"/);
  assert.match(await page(id), /\$45<[\s\S]*Add to cart/);
  assert.match(await page(unpacked, 'loose'), /Add to cart/);
  await early.go(`/cart/add/${unpacked}`, post());
  assert.match(await (await early.go('/cart')).text(), /Shipping is not ready for Loose/);
  assert.equal(await early.to('/cart/shipping', post(address)), null);
  await early.go(`/cart/remove/${unpacked}`, post());
  assert.match(await (await early.go('/cart')).text(), /See shipping prices/);
  assert.doesNotMatch(await page(unpriced, 'bare'), /Add to cart/);
  assert.doesNotMatch(await (await send(`/admin/specimens/${id}`)).text(), /Stripe ID/);
  assert.match((await send('/cart')).headers.get('content-security-policy'), /form-action 'self' https:\/\/checkout\.stripe\.com/);
  assert.equal((await send(`/cart/add/${id}`, { ...post(), headers: { origin: 'https://evil.example' } })).status, 403);

  await send(`/admin/specimens/${id}`, { method: 'POST', body: form({ name: 'Geode', price: '45', ...packed }, [['g.jpg', await photo()]]) });
  const { rows: [{ key }] } = await pool.query('SELECT key FROM photos WHERE specimen_id = $1', [id]);

  // Two rocks: one box, weights added up, three cheapest rates with the handling fee.
  const ann = visitor();
  await ann.go(`/cart/add/${id}`, post());
  assert.equal((await ann.go('/cart/shipping', post({ ...address, zip: 'x' }))).status, 400);
  assert.equal(shippo.requests.length, 0);
  assert.equal(await ann.choose(other), '/cart/shipping');
  assert.equal(shippo.requests.length, 2);
  const [own, flat] = [shippo.requests.find((q) => !q.parcels[0].template), shippo.requests.find((q) => q.parcels[0].template)];
  assert.deepEqual(own.parcels, [{ length: '8', width: '6', height: '5', distance_unit: 'in', weight: '52', mass_unit: 'oz' }]);
  assert.deepEqual(flat.parcels, [{ template: 'USPS_MediumFlatRateBox1', weight: '52', mass_unit: 'oz' }]);
  assert.equal(own.key, 'ShippoToken shippo_test_x');
  assert.equal(own.url, '/shipments/');
  assert.equal(own.async, false);
  assert.equal(own.address_from.zip, '80202');
  assert.deepEqual(own.address_to, { ...address, country: 'US' });
  const choices = (await (await ann.go('/cart/shipping')).text()).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  assert.match(choices, /USPS Ground Advantage Delivery in 2 to 5 days \$11\.55 Total \$1,257\.05 USPS Priority Mail Medium Flat Rate Box \(top loading\) About 2 days \$13\.90 .*?USPS Priority Mail About 2 days \$15\.60/);
  assert.doesNotMatch(choices, /UPS Ground|Express|Odd/);

  // The server adds the chosen price. A made-up option or price from the browser is ignored.
  assert.match(await ann.pay('7'), /problem=expired/);
  assert.match(await ann.to('/cart/pay', post({ option: '1', cents: '1' })), /^https:\/\/checkout\.stripe\.com\//);
  const request = stripe.created.at(-1);
  assert.equal(request['allowed_payment_method_types[0]'], 'card');
  assert.equal(request['line_items[0][price_data][product_data][name]'], 'Geode');
  assert.equal(request['line_items[0][price_data][product_data][images][0]'], `${base}/photos/${key}-small.webp`);
  assert.equal(request['line_items[0][price_data][unit_amount]'], '4500');
  assert.equal(request['line_items[1][price_data][product_data][name]'], 'Agate');
  assert.equal(request['line_items[1][price_data][product_data][images][0]'], undefined);
  assert.equal(request['line_items[1][price_data][unit_amount]'], '120050');
  assert.equal(request['line_items[2][price_data][unit_amount]'], '1390');
  assert.match(request['line_items[2][price_data][product_data][name]'], /^Shipping and handling: USPS Priority Mail, .*Flat Rate Box/);
  assert.equal(request['payment_intent_data[shipping][address][postal_code]'], '78701');
  assert.equal(request['payment_intent_data[metadata][packed_weight]'], '3 lbs 4 ozs');
  assert.equal(request['payment_intent_data[metadata][handling_fee]'], '3.50');
  assert.equal(request.success_url, `${base}/thank-you?session_id={CHECKOUT_SESSION_ID}`);

  // If Stripe refuses, the log says why, without keys.
  const logged = [];
  const original = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  stripe.error = { type: 'invalid_request_error', code: 'some_code', param: 'line_items', message: 'Full reason from Stripe. Key: sk_live_abc***123' };
  const refused = await ann.pay();
  stripe.error = null;
  console.error = original;
  assert.match(refused, /problem=error/);
  assert.match(logged.join('\n'), /Full reason from Stripe\. Key: \[key hidden\] \(type=StripeInvalidRequestError, code=some_code, param=line_items, status=400/);
  assert.doesNotMatch(logged.join('\n'), /sk_live|sk_test|123/);
  assert.match(await ann.pay(), /^https:/, 'and trying again works');

  // Someone else cannot buy a piece that is being paid for, or cancel that payment.
  const bob = visitor();
  assert.equal(await bob.choose(id), '/cart/shipping');
  assert.match(await bob.pay(), /problem=held/);
  await bob.go('/cart/cancel');
  assert.match(await bob.pay(), /problem=held/);

  // Trying again replaces the same buyer's payment page. Going back frees the pieces.
  const first = ann.jar.get('rm_checkout');
  assert.match(await ann.pay(), /^https:/);
  assert.equal(stripe.sessions.get(first).status, 'expired');
  await ann.go('/cart/cancel');
  assert.equal((await row(other)).checkout_session, null);

  // Two people pay at the same moment: one gets the checkout.
  const both = await Promise.all([ann.pay(), bob.pay()]);
  assert.equal(both.filter((u) => u.startsWith('https://')).length, 1);
  assert.equal(both.filter((u) => /problem=held/.test(u)).length, 1);
  await ann.go('/cart/cancel');
  await bob.go('/cart/cancel');

  // A price change after the shipping page was shown, or a changed cart, asks the buyer to look again.
  await save({ name: 'Agate', price: '900', ...packed }, other);
  assert.match(await ann.pay(), /problem=expired/);
  assert.equal(await ann.choose(id, other), '/cart/shipping');
  await ann.go(`/cart/remove/${other}`, post());
  assert.equal(await ann.to('/cart/shipping'), '/cart?problem=expired');

  // Ann buys both and closes the browser. Only a message signed by Stripe marks them sold.
  await ann.choose(id, other);
  await ann.pay();
  const session = ann.jar.get('rm_checkout');
  assert.equal((await send(`/thank-you?session_id=${session}`)).status, 404, 'not paid yet');
  const webhook = (type, object, secret = 'whsec_test') => {
    const payload = JSON.stringify({ id: 'evt_1', object: 'event', type, data: { object } });
    const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret });
    return fetch(`${base}/webhooks/stripe`, {
      method: 'POST', body: payload, headers: { 'stripe-signature': signature, 'content-type': 'application/json' },
    });
  };
  const paid = { id: session, payment_status: 'paid' };
  assert.equal((await webhook('checkout.session.completed', paid, 'whsec_wrong')).status, 400);
  assert.equal((await fetch(`${base}/webhooks/stripe`, { method: 'POST', body: '{}' })).status, 400);
  assert.equal((await webhook('checkout.session.completed', { ...paid, payment_status: 'unpaid' })).status, 200);
  assert.equal((await webhook('customer.created', { id: 'cus_1' })).status, 200);
  assert.equal((await row(id)).sold, false);
  assert.match(await page(id), /Add to cart/);
  stripe.sessions.get(session).status = 'complete';
  resend.refuse = true;
  assert.equal((await webhook('checkout.session.completed', paid)).status, 200);
  assert.equal((await webhook('checkout.session.completed', paid)).status, 200, 'sent twice');
  assert.deepEqual([(await row(id)).sold, (await row(other)).sold], [true, true]);
  assert.match(await (await ann.go(`/thank-you?session_id=${session}`)).text(), /Geode, Agate/);

  // The owner sees where to ship it, once, however many times Stripe reports it.
  await settleSales();
  const plain = (html) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const list = plain(await (await send('/admin/orders')).text());
  assert.equal(list.match(/Order \d+ Test/g).length, 1);
  assert.match(list, /Orders \(1\)/);
  assert.match(list, /Ship to Bo Buyer 1 Main St Apt 2 Austin, TX 78701 bo@example\.com \+15555550100/);
  assert.match(list, /Pack Geode Agate USPS Ground Advantage Box: .*? in Packed weight: /);
  assert.match(list, /Includes shipping \$8\.05 and handling \$3\.50/);
  assert.match(list, /email about this order was not sent\. Resend answered 403: You can only send/);
  assert.equal((await ann.go('/admin/orders')).headers.get('location'), '/admin/login');
  assert.doesNotMatch(await (await ann.go('/')).text(), /admin\/orders/);

  // A failed email is sent at the next check, and only once.
  resend.refuse = false;
  await settleSales();
  await settleSales();
  assert.equal(resend.emails.length, 1);
  const [email] = resend.emails;
  assert.deepEqual([email.to, email.reply_to, email.auth], [['owner@example.com'], 'bo@example.com', 'Bearer re_test']);
  assert.match(email.subject, /^TEST New order #\d+: Geode, Agate$/);
  assert.match(email.text, /SHIP TO\nBo Buyer\n1 Main St\nApt 2\nAustin, TX 78701\nPhone/);
  assert.ok(email.text.includes(`${base}/admin/orders`));

  // An order from before this page existed is picked up from Stripe.
  const { rows: [{ id: orderId }] } = await pool.query('DELETE FROM orders RETURNING id');
  await settleSales();
  const { rows: [again] } = await pool.query('SELECT * FROM orders');
  assert.notEqual(again.id, orderId);
  assert.equal(again.address.zip, '78701');
  await send(`/admin/orders/${again.id}/shipped`, post({ shipped: '1' }));
  assert.match(plain(await (await send('/admin/orders')).text()), /Shipped [A-Z][a-z]+ \d+, \d{4}/);
  assert.equal(ann.jar.size, 0, 'the cart is emptied');
  assert.match(await (await bob.go('/cart')).text(), /taken out of your cart: Geode/);
  assert.doesNotMatch(await page(id), /Add to cart/);

  // Saving a form opened before the sale must not relist it; unchecking Sold must.
  const good = { price: '45', ...packed };
  await save(good, id);
  assert.equal((await row(id)).sold, true);
  await save({ ...good, was_sold: '1' }, id);
  assert.equal((await row(id)).sold, false);
  await send(`/thank-you?session_id=${session}`);
  assert.equal((await row(id)).sold, false, 'an old thank-you link does not mark it sold again');

  // Changing the price ends the open checkout.
  const cat = visitor();
  await cat.choose(id);
  await cat.pay();
  await save({ ...good, price: '900' }, id);
  assert.equal(stripe.sessions.get(cat.jar.get('rm_checkout')).status, 'expired');

  // Stripe reports an abandoned checkout, which frees the piece. If the message about
  // a payment never arrives, the regular check still marks it sold.
  await cat.choose(id);
  await cat.pay();
  await webhook('checkout.session.expired', { id: cat.jar.get('rm_checkout') });
  assert.deepEqual([(await row(id)).sold, (await row(id)).checkout_session], [false, null]);
  await cat.pay();
  stripe.sessions.get(cat.jar.get('rm_checkout')).status = 'complete';
  await settleSales();
  assert.equal((await row(id)).sold, true);
  await save({ ...good, was_sold: '1' }, id);

  // Shippo being down or having no rates never lets an order through without shipping.
  const dan = visitor();
  await dan.choose(id);
  dan.jar.delete('rm_quote');
  shippo.none = true;
  assert.match(await (await dan.go('/cart/shipping', post(address))).text(), /No carrier can take this order/);
  Object.assign(shippo, { none: false, status: 500 });
  assert.equal((await dan.go('/cart/shipping', post(address))).status, 502);
  shippo.status = 201;
  assert.match(await dan.pay(), /problem=expired/);

  // Buyers' addresses are deleted after a day.
  await pool.query("UPDATE quotes SET created_at = now() - interval '2 days'");
  await settleSales();
  assert.equal((await pool.query('SELECT FROM quotes')).rowCount, 0);

  // Older text sizes become inches; unclear ones stay as typed.
  await pool.query("UPDATE specimens SET length_in = NULL, dimensions = '10 cm', weight = 'heavy' WHERE id = $1", [id]);
  await prepareDatabase(pool, 1);
  const converted = await row(id);
  assert.deepEqual([converted.length_in, converted.dimensions, converted.weight], [3.94, '', 'heavy']);
  for (const n of [id, other, unpacked, unpriced]) await send(`/admin/specimens/${n}/delete`, { method: 'POST' });
  await pool.query('DELETE FROM settings');
  await pool.query('DELETE FROM orders');
});

test('odd addresses are 404s, not crashes', async () => {
  for (const url of ['/specimens/abc', '/specimens/x-99999999999', '/admin/specimens/zzz', '/photos/../../package.json']) {
    assert.equal((await send(url)).status, 404, url);
  }
  assert.equal((await send('/specimens?q[a]=1&page=-1')).status, 200);
  assert.equal((await send('/healthz')).status, 200);
});

test('repeated wrong passwords are locked out', async () => {
  let status;
  for (let i = 0; i < 11; i++) status = (await login('wrong')).status;
  assert.equal(status, 429);
});
