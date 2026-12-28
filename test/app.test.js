// Runs against a throwaway database: TEST_DATABASE_URL=postgres://... npm test
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import sharp from 'sharp';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createPool, prepareDatabase } from '../src/db.js';
import { priceText, sizeText, specimenPath, weightText } from '../src/format.js';
import { sizeFromText, weightFromText } from '../src/measure.js';
import { startFakeStripe } from './fake-stripe.js';

const PASSWORD = 'correct horse battery';
const env = { DATABASE_URL: process.env.TEST_DATABASE_URL, ADMIN_PASSWORD: PASSWORD, SESSION_SECRET: 'x'.repeat(40), CONTACT_EMAIL: 'hello@example.com', STRIPE_SECRET_KEY: 'sk_test_x' };
let stripe, settleSales, pool, server, base, dir, cookie;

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
  pool = createPool(env.DATABASE_URL);
  await prepareDatabase(pool, 1);
  await prepareDatabase(pool, 1); // starting twice must be harmless
  const { count } = (await pool.query('SELECT count(*)::int FROM specimens')).rows[0];
  if (count) throw new Error('TEST_DATABASE_URL is not empty. Refusing to touch it.');
  stripe = await startFakeStripe();
  const created = createApp({ config: { ...loadConfig(env), photoDir: dir }, pool, stripeOptions: stripe.options });
  const { app, prepare } = created;
  settleSales = created.settleSales;
  await prepare();
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server?.close();
  server?.closeAllConnections();
  stripe?.close();
  await pool?.end();
  if (dir) await fs.rm(dir, { recursive: true, force: true });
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
  assert.doesNotMatch(page, /Buy now/);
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

test('selling: price, Stripe ID, one buyer at a time, sold', async () => {
  const save = (fields, id = '') => send(`/admin/specimens${id && `/${id}`}`, { method: 'POST', body: form({ name: 'Geode', ...fields }) });
  const row = async (id) => (await pool.query('SELECT * FROM specimens WHERE id = $1', [id])).rows[0];
  const buy = async (id, buyer = '') => {
    const res = await send(`/buy/${id}`, { method: 'POST', headers: { cookie: buyer } });
    return { to: res.headers.get('location'), cookie: res.headers.get('set-cookie')?.split(';')[0] };
  };

  for (const [fields, problem] of [
    [{ price: 'lots' }, /Price must be/], [{ price: '0.10' }, /Price must be/],
    [{ stripe_id: 'plink_1' }, /starts with prod_/], [{ stripe_id: 'price_nope' }, /does not have that ID/],
    [{ stripe_id: 'price_monthly' }, /one-time/], [{ stripe_id: 'price_good', price: '50' }, /\$45\.00/],
    [{ length_in: 'big' }, /Length must be/],
  ]) {
    const res = await save(fields);
    assert.equal(res.status, 400);
    assert.match(await res.text(), problem);
  }

  const id = (await save({ stripe_id: 'price_good' })).headers.get('location').match(/\d+/)[0];
  assert.equal((await row(id)).price_cents, 4500, 'blank price comes from Stripe');
  const page = await send(`/specimens/geode-${id}`);
  assert.match(page.headers.get('content-security-policy'), /form-action 'self' https:\/\/checkout\.stripe\.com/);
  assert.match(await page.text(), /\$45<[\s\S]*Buy now/);

  const crossSite = await send(`/buy/${id}`, { method: 'POST', headers: { origin: 'https://evil.example' } });
  assert.equal(crossSite.status, 403);

  // Two people press Buy at the same moment: one gets the checkout.
  const both = await Promise.all([buy(id), buy(id)]);
  const winner = both.find((b) => b.to.startsWith('https://checkout.stripe.com/'));
  assert.match(both.find((b) => b !== winner).to, /problem=held/);
  const request = stripe.created.at(-1);
  assert.equal(request['line_items[0][price]'], 'price_good');
  assert.equal(request['shipping_address_collection[allowed_countries][0]'], 'US');
  assert.equal(request.success_url, `${base}/thank-you?session_id={CHECKOUT_SESSION_ID}`);
  assert.equal((await buy(id, winner.cookie)).to, winner.to, 'the same buyer can continue');

  // A stranger cannot cancel it; the buyer can, which frees the piece.
  await send(`/buy/${id}/cancel`, { headers: { cookie: '' } });
  assert.match((await buy(id)).to, /problem=held/);
  await send(`/buy/${id}/cancel`, { headers: { cookie: winner.cookie } });
  const second = await buy(id);
  const session = second.cookie.split('=')[1];
  assert.equal((await send(`/thank-you?session_id=${session}`)).status, 404, 'not paid yet');

  // The buyer pays and closes the browser. The regular check marks it sold.
  stripe.sessions.get(session).status = 'complete';
  await settleSales();
  assert.equal((await row(id)).sold, true);
  assert.match(await (await send(`/thank-you?session_id=${session}`)).text(), /Geode/);
  assert.doesNotMatch(await (await send(`/specimens/geode-${id}`)).text(), /Buy now/);
  assert.doesNotMatch((await buy(id)).to, /stripe/);

  // Saving a form opened before the sale must not relist it; unchecking Sold must.
  await save({ stripe_id: 'price_good', price: '45' }, id);
  assert.equal((await row(id)).sold, true);
  await save({ stripe_id: 'price_good', price: '45', was_sold: '1' }, id);
  assert.equal((await row(id)).sold, false);
  await send(`/thank-you?session_id=${session}`);
  assert.equal((await row(id)).sold, false, 'an old thank-you link does not mark it sold again');

  // A product ID charges the price typed here, and a price change ends the open checkout.
  await save({ stripe_id: 'prod_good', price: '1,200.50' }, id);
  const third = await buy(id);
  assert.equal(stripe.created.at(-1)['line_items[0][price_data][unit_amount]'], '120050');
  assert.equal(stripe.created.at(-1)['line_items[0][price_data][product]'], 'prod_good');
  await save({ stripe_id: 'prod_good', price: '900' }, id);
  assert.equal(stripe.sessions.get(third.cookie.split('=')[1]).status, 'expired');

  // A price that no longer matches Stripe is never charged.
  await pool.query("UPDATE specimens SET stripe_id = 'price_good', price_cents = 9900 WHERE id = $1", [id]);
  const sessionsBefore = stripe.created.length;
  assert.match((await buy(id)).to, /problem=unavailable/);
  assert.equal(stripe.created.length, sessionsBefore);

  // Older text sizes become inches; unclear ones stay as typed.
  await pool.query("UPDATE specimens SET dimensions = '10 cm', weight = 'heavy' WHERE id = $1", [id]);
  await prepareDatabase(pool, 1);
  const converted = await row(id);
  assert.deepEqual([converted.length_in, converted.dimensions, converted.weight], [3.94, '', 'heavy']);
  await send(`/admin/specimens/${id}/delete`, { method: 'POST' });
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
