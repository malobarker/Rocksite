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
import { formulaHtml, specimenPath } from '../src/format.js';

const PASSWORD = 'correct horse battery';
const env = { DATABASE_URL: process.env.TEST_DATABASE_URL, ADMIN_PASSWORD: PASSWORD, SESSION_SECRET: 'x'.repeat(40), CONTACT_EMAIL: 'hello@example.com' };
let pool, server, base, dir, cookie;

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
  const { app, prepare } = createApp({ config: { ...loadConfig(env), photoDir: dir }, pool });
  await prepare();
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server?.close();
  server?.closeAllConnections();
  await pool?.end();
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

test('config refuses unsafe setups', () => {
  assert.throws(() => loadConfig({}), /DATABASE_URL[\s\S]*ADMIN_PASSWORD[\s\S]*SESSION_SECRET/);
  assert.throws(() => loadConfig({ ...env, RAILWAY_ENVIRONMENT_NAME: 'production' }), /volume/);
  assert.equal(loadConfig({ ...env, RAILWAY_ENVIRONMENT_NAME: 'p', RAILWAY_VOLUME_MOUNT_PATH: '/data' }).photoDir, '/data/photos');
});

test('formulas are escaped and links are readable', () => {
  assert.equal(formulaHtml('Cu3(CO3)2(OH)2'), 'Cu<sub>3</sub>(CO<sub>3</sub>)<sub>2</sub>(OH)<sub>2</sub>');
  assert.equal(formulaHtml('CaSO4·2H2O'), 'CaSO<sub>4</sub>·2H<sub>2</sub>O');
  assert.doesNotMatch(formulaHtml('<script>'), /</);
  assert.equal(specimenPath({ id: 4, name: 'Blue Kyänite!' }), '/specimens/blue-kyanite-4');
});

test('admin is closed without a session', async () => {
  for (const url of ['/admin', '/admin/specimens/new', '/admin/specimens/1']) {
    const res = await send(url);
    assert.equal(res.headers.get('location'), '/admin/login', url);
  }
  const res = await send('/admin/specimens', { method: 'POST', body: form({ name: 'Nope', kind: 'rock' }) });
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
    method: 'POST', body: form({ name: 'Evil', kind: 'rock' }), headers: { origin: 'https://evil.example' },
  });
  assert.equal(crossSite.status, 403);

  const fields = { name: 'Amethyst <b>', kind: 'mineral', formula: 'SiO2', color: 'Purple 100%', hardness_min: '7', locality: 'Uruguay' };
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
  for (const query of ['q=amethyst', 'q=uruguay+PURPLE', 'q=sio2', 'q=100%25', 'hardness=7', 'kind=mineral', 'page=99']) {
    assert.equal(await count(query), 1, query);
  }
  for (const query of ['q=amethyst+brazil', 'q=1%250', 'hardness=6', 'hardness=8', 'kind=rock']) {
    assert.equal(await count(query), 0, query);
  }

  const old = await send(`/specimens/old-name-${id}`);
  assert.equal(old.status, 301);
  const page = await (await send(old.headers.get('location'))).text();
  assert.match(page, /Amethyst &lt;b&gt;/);
  assert.match(page, /SiO<sub>2<\/sub>/);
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

  const invalid = await send('/admin/specimens', { method: 'POST', body: form({ name: '', kind: 'rock', color: 'keep me' }) });
  assert.equal(invalid.status, 400);
  assert.match(await invalid.text(), /Enter a name[\s\S]*keep me/);

  const tooBig = await send('/admin/specimens', {
    method: 'POST', body: form({ name: 'Big one', kind: 'rock' }, [['big.jpg', Buffer.alloc(26 * 1024 * 1024)]]),
  });
  assert.equal(tooBig.status, 400);
  assert.match(await tooBig.text(), /larger than 25 MB[\s\S]*Big one/);

  assert.equal((await send(`/admin/specimens/${id}/delete`, { method: 'POST' })).status, 303);
  assert.deepEqual(await fs.readdir(dir), []);
  assert.equal((await send(`/specimens/amethyst-${id}`)).status, 404);
});

test('home page: search by name and place, color buttons, one featured specimen', async () => {
  const add = async (fields) => {
    const res = await send('/admin/specimens', { method: 'POST', body: form({ kind: 'mineral', ...fields }) });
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
  await send(`/admin/specimens/${sunstone}`, { method: 'POST', body: form({ name: 'Sunstone', kind: 'mineral', color_group: 'Gold', featured: 'on' }) });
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

test('odd addresses are 404s, not crashes', async () => {
  for (const url of ['/specimens/abc', '/specimens/x-99999999999', '/admin/specimens/zzz', '/photos/../../package.json']) {
    assert.equal((await send(url)).status, 404, url);
  }
  assert.equal((await send('/specimens?q[a]=1&page=-1&hardness=zz')).status, 200);
  assert.equal((await send('/healthz')).status, 200);
});

test('repeated wrong passwords are locked out', async () => {
  let status;
  for (let i = 0; i < 11; i++) status = (await login('wrong')).status;
  assert.equal(status, 429);
});
