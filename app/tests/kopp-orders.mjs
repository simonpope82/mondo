// Rensa orders: Shopify HMAC, idempotency, mock shipment, older brand env fallback. Starts its own server.
//   node tests/kopp-orders.mjs
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const shipping = require('../server/shipping.js');
const orders = require('../server/orders.js');
const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PORT = 4377;
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = 'shpss_test_secret';
const TOKEN = 'kopp-test-token';
const EMAIL = 'kopp-test@example.com';
const PASSWORD = 'Test-Pass-12';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kopp-orders-'));
const failed = [];

function sign(raw, secret = SECRET) {
  return crypto.createHmac('sha256', secret).update(raw).digest('base64');
}
function cookieHeader(res) {
  const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
  return raw.map((c) => c.split(';')[0]).join('; ');
}
async function api(urlPath, { method = 'GET', body, headers = {}, cookie } = {}) {
  const res = await fetch(BASE + urlPath, {
    method,
    headers: { ...(body != null ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
    body: body != null ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text, cookie: cookieHeader(res) };
}
async function check(name, fn) {
  try { await fn(); console.log('ok  ' + name); }
  catch (e) { failed.push(name); console.error('FAIL ' + name + '\n' + (e && e.stack || e)); }
}

const shopifyOrder = {
  name: '#1001',
  email: 'kari@example.com',
  created_at: '2026-12-08T18:04:00+01:00',
  total_price: '298.00',
  currency: 'NOK',
  phone: '+4791234567',
  shipping_address: {
    first_name: 'Kari', last_name: 'Nygård', address1: 'Øvre gate 2', zip: '0150', city: 'Oslo', country_code: 'NO', phone: '+4791234567',
  },
  line_items: [{ title: 'Rengjøringstabletter', quantity: 2, price: '149.00', sku: 'KOPP-30' }],
  shipping_lines: [{ title: 'Pakke i postkassen' }],
};
const SHOPIFY_ID = '820982911946154508';
const shopifyRaw = `{"id":${SHOPIFY_ID},` + JSON.stringify(shopifyOrder).slice(1);

await check('HMAC valid and invalid', async () => {
  if (!orders.verifyShopifyHmac(Buffer.from(shopifyRaw), sign(shopifyRaw), SECRET)) throw new Error('valid hmac rejected');
  if (orders.verifyShopifyHmac(Buffer.from(shopifyRaw), sign(shopifyRaw, 'other'), SECRET)) throw new Error('wrong secret accepted');
  if (orders.verifyShopifyHmac(Buffer.from(shopifyRaw), 'nope', SECRET)) throw new Error('garbage hmac accepted');
  if (orders.verifyShopifyHmac(Buffer.from(shopifyRaw), '', SECRET)) throw new Error('empty hmac accepted');
  const order = orders.normalizeShopifyOrder(JSON.parse(shopifyRaw), shopifyRaw);
  if (order.id !== SHOPIFY_ID) throw new Error('id rounded to ' + order.id);
  if (order.name !== 'Kari Nygård') throw new Error('name ' + order.name);
  if (order.address !== 'Øvre gate 2') throw new Error('address ' + order.address);
  if (order.total !== 298) throw new Error('total ' + order.total);
  if (!/Rengjøringstabletter/.test(order.lines[0].title)) throw new Error('line');
});

await check('mock shipment PDF and tracking number', async () => {
  const shipment = await new shipping.MockAdapter({}).createShipment({
    id: 'kleen-1', orderNumber: '1001', name: 'Ola', address: 'Storgata 1', zip: '0150', city: 'Oslo', country: 'NO',
    lines: [{ title: 'Rengjøringstabletter', qty: 1 }],
  });
  if (shipment.carrier !== 'mock') throw new Error(shipment.carrier);
  if (shipment.productId !== '3584') throw new Error(shipment.productId);
  if (!/^MOCK\d{10}NO$/.test(shipment.trackingNumber)) throw new Error(shipment.trackingNumber);
  if (!/sporing\.posten\.no/.test(shipment.trackingUrl)) throw new Error(shipment.trackingUrl);
  if (shipment.labelPdf.slice(0, 4).toString() !== '%PDF') throw new Error('not a pdf');
  if (!/Pakke i postkassen/.test(shipment.method)) throw new Error(shipment.method);
});

await check('Bring payload is product 3584 (stubbed fetch)', async () => {
  const calls = [];
  const fetchStub = async (url, opts) => {
    calls.push({ url: String(url), opts });
    if (String(url).includes('/booking/')) {
      return { ok: true, json: async () => ({ consignments: [{ confirmation: { consignmentNumber: '70438101263797410', links: { labels: 'https://labels.example.test/label.pdf', tracking: 'https://sporing.posten.no/sporing/370438101263797410' }, packages: [{ packageNumber: '370438101263797410' }] } }] }) };
    }
    return { ok: true, arrayBuffer: async () => Uint8Array.from(Buffer.from('%PDF-1.4\n')).buffer };
  };
  const adapter = new shipping.BringAdapter({
    BRING_API_UID: 'api@kopp.example', BRING_API_KEY: 'test-key', BRING_CUSTOMER_NUMBER: '10012345678',
    BRING_SENDER_ADDRESS: 'Lageret 1', BRING_SENDER_POSTAL: '0151', BRING_SENDER_CITY: 'Oslo',
    BRING_TEST: '1', PUBLIC_URL: 'https://mondo.example', KOPP_PARCEL_WEIGHT_KG: '1.25',
  }, { fetch: fetchStub });
  const shipment = await adapter.createShipment({
    id: 'kopp-9', orderNumber: 'KOPP-9', name: 'Kari Nygård', email: 'kari@example.com', phone: '+4791234567',
    address: 'Øvre gate 2', zip: '0150', city: 'Oslo', country: 'NO', lines: [{ title: 'Rengjøringstabletter', qty: 2 }],
  });
  if (calls[0].url !== shipping.BRING_BOOKING_URL) throw new Error(calls[0].url);
  if (calls[0].opts.headers['X-Bring-Test-Indicator'] !== 'true') throw new Error('test indicator');
  if (calls[0].opts.headers['X-Mybring-API-Uid'] !== 'api@kopp.example') throw new Error('uid');
  const body = JSON.parse(calls[0].opts.body);
  const c = body.consignments[0];
  if (c.product.id !== '3584') throw new Error('product ' + c.product.id);
  if (c.product.customerNumber !== '10012345678') throw new Error('customer');
  if (c.parties.recipient.postalCode !== '0150') throw new Error('zip');
  if (c.parties.recipient.name !== 'Kari Nygård') throw new Error('recipient');
  if (c.parties.sender.addressLine !== 'Lageret 1') throw new Error('sender');
  if (c.parties.sender.name !== 'Rensa') throw new Error('sender name ' + c.parties.sender.name);
  if (c.packages[0].weightInKg !== 1.25) throw new Error('old parcel weight ' + c.packages[0].weightInKg);
  if (!c.shippingDateTime) throw new Error('no handover time');
  if (shipment.carrier !== 'bring') throw new Error(shipment.carrier);
  if (shipment.trackingNumber !== '370438101263797410') throw new Error(shipment.trackingNumber);
  if (shipment.labelPdf.slice(0, 4).toString() !== '%PDF') throw new Error('label bytes');
  if (shipping.brandEnv({ RENSA_ORDER_TOKEN: 'r', KLEEN_ORDER_TOKEN: 'k', KOPP_ORDER_TOKEN: 'p' }, 'ORDER_TOKEN') !== 'r') throw new Error('RENSA_ should win');
  if (shipping.brandEnv({ KLEEN_SHIPPING: 'mock', KOPP_SHIPPING: 'bring' }, 'SHIPPING') !== 'mock') throw new Error('KLEEN_ fallback');
  if (shipping.brandEnv({ KOPP_PARCEL_WEIGHT_KG: '1.5' }, 'PARCEL_WEIGHT_KG') !== '1.5') throw new Error('KOPP_ parcel fallback');
  if (shipping.createShippingAdapter({}).id !== 'mock') throw new Error('expected mock without keys');
  if (shipping.createShippingAdapter({ BRING_API_UID: 'a', BRING_API_KEY: 'b', BRING_CUSTOMER_NUMBER: 'c' }).id !== 'bring') throw new Error('expected bring');
  if (shipping.createShippingAdapter({ KLEEN_SHIPPING: 'mock', BRING_API_UID: 'a', BRING_API_KEY: 'b', BRING_CUSTOMER_NUMBER: 'c' }).id !== 'mock') throw new Error('old KLEEN_SHIPPING should force mock');
  if (shipping.createShippingAdapter({ KOPP_SHIPPING: 'mock', BRING_API_UID: 'a', BRING_API_KEY: 'b', BRING_CUSTOMER_NUMBER: 'c' }).id !== 'mock') throw new Error('old KOPP_SHIPPING should force mock');
  let threw = false;
  try { await new shipping.PostNordAdapter().createShipment({}); } catch (e) { threw = /PostNord/.test(e.message); }
  if (!threw) throw new Error('PostNord adapter should refuse');
});

await check('renames an existing Kopp or Kleen workspace and board', async () => {
  const Database = require('better-sqlite3');
  const parse = (s, d) => { try { return JSON.parse(s); } catch { return d; } };
  async function run(seed) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rensa-rename-'));
    const db = new Database(path.join(dir, 't.db'));
    db.exec(`create table workspaces(id text primary key, name text, color text, pos integer, created text);
      create table boards(id text primary key, workspace_id text, name text, description text, icon text, columns text, sub_columns text, groups_ text, views text, favorite integer, pos integer, created text, updated text);`);
    seed(db);
    const api = orders.setup(db, {
      createBoard() { throw new Error('should rename, not create another board'); },
      insertItem() { throw new Error('no item'); },
      getBoard(id) {
        const b = db.prepare('select * from boards where id=?').get(id);
        if (!b) return null;
        return { id: b.id, workspace_id: b.workspace_id, name: b.name, description: b.description || '', columns: parse(b.columns, []), groups: parse(b.groups_, []) };
      },
      log() {}, touch() {}, now: () => 't', cid: (p) => p + '1', DATA_DIR: dir,
    });
    const board = api.ensureBoard();
    const names = db.prepare('select name from workspaces order by name').all().map((r) => r.name);
    db.close();
    return { board, names };
  }
  const insertBoard = (db, id, ws, name, description) => db.prepare('insert into boards values(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id, ws, name, description, '📦', '[]', '[]', '[]', '[]', 0, 1, 't', 't');
  const kopp = await run((db) => {
    db.prepare('insert into workspaces values(?,?,?,?,?)').run('w_kopp', 'Kopp', '#7f5347', 1, 't');
    insertBoard(db, 'b1', 'w_kopp', 'Kopp', 'Ordrer fra nettbutikken Kopp. (kopp:ordre)');
  });
  if (kopp.names.join(',') !== 'Rensa') throw new Error('kopp workspaces ' + kopp.names.join(','));
  if (kopp.board.name !== 'Rensa – Ordre') throw new Error('kopp board ' + kopp.board.name);
  if (!String(kopp.board.description).includes('nettbutikken Rensa')) throw new Error(kopp.board.description);
  const kleen = await run((db) => {
    db.prepare('insert into workspaces values(?,?,?,?,?)').run('w_kleen', 'Kleen', '#7f5347', 1, 't');
    insertBoard(db, 'b1', 'w_kleen', 'Ordre', 'Ordrer fra nettbutikken Kleen. (kopp:ordre)');
  });
  if (kleen.names.join(',') !== 'Rensa') throw new Error('kleen workspaces ' + kleen.names.join(','));
  if (kleen.board.name !== 'Rensa – Ordre') throw new Error('kleen board ' + kleen.board.name);
  if (String(kleen.board.description).includes('Kleen')) throw new Error(kleen.board.description);
});

let child;
let serverLog = '';
const env = { ...process.env, DATA_DIR: dataDir, PORT: String(PORT), HOST: '127.0.0.1', SEED_DEMO: '0', ADMIN_EMAIL: EMAIL, ADMIN_PASSWORD: PASSWORD, ADMIN_NAME: 'Rensa Test', SHOPIFY_WEBHOOK_SECRET: SECRET, RENSA_ORDER_TOKEN: TOKEN, RENSA_SHIPPING: 'mock' };
for (const k of ['BRING_API_UID', 'BRING_API_KEY', 'BRING_CUSTOMER_NUMBER', 'KOPP_ORDER_TOKEN', 'KOPP_SHIPPING', 'KLEEN_ORDER_TOKEN', 'KLEEN_SHIPPING']) delete env[k];
child = spawn(process.execPath, ['server/index.js'], { cwd: appDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
child.stdout.on('data', (d) => { serverLog += d; });
child.stderr.on('data', (d) => { serverLog += d; });
const deadline = Date.now() + 20000;
let up = false;
while (Date.now() < deadline) {
  if (child.exitCode != null) break;
  try { const r = await fetch(BASE + '/api/health'); if (r.ok) { up = true; break; } } catch { /* starting */ }
  await new Promise((r) => setTimeout(r, 200));
}
if (!up) { console.error(serverLog); console.error('server did not start'); process.exit(1); }

try {
  let cookie;
  await check('Ordre board columns', async () => {
    const login = await api('/api/auth/login', { method: 'POST', body: { email: EMAIL, password: PASSWORD } });
    if (login.status !== 200) throw new Error(login.text);
    cookie = login.cookie;
    const boot = await api('/api/bootstrap', { cookie });
    const ws = boot.json.workspaces.find((w) => w.name === 'Rensa');
    if (!ws) throw new Error('no Rensa workspace: ' + boot.json.workspaces.map((w) => w.name).join(','));
    if (boot.json.workspaces.some((w) => w.name === 'Kopp' || w.name === 'Kleen')) throw new Error('old workspace was not renamed');
    const board = boot.json.boards.find((b) => b.name === 'Rensa – Ordre' && b.workspace_id === ws.id);
    if (!board) throw new Error('no Rensa – Ordre board');
    const full = await api('/api/boards/' + board.id, { cookie });
    if (!String(full.json.board.description).includes('nettbutikken Rensa')) throw new Error(full.json.board.description);
    const titles = full.json.board.columns.map((c) => c.title);
    for (const t of ['ordrenummer', 'dato', 'kunde navn', 'e-post', 'telefon', 'adresse', 'postnummer', 'sted', 'produkter', 'sum', 'status', 'fraktmetode', 'sporingsnummer', 'sporingslenke', 'fraktetikett']) {
      if (!titles.includes(t)) throw new Error('missing ' + t);
    }
    const labels = full.json.board.columns.find((c) => c.title === 'status').settings.labels.map((l) => l.label);
    for (const name of ['Ny', 'Pakkes', 'Sendt', 'Levert', 'Avbrutt']) if (!labels.includes(name)) throw new Error('status ' + name);
  });

  await check('webhook HMAC and idempotency', async () => {
    const bad = await api('/api/webhooks/shopify/orders-create', { method: 'POST', body: shopifyRaw, headers: { 'X-Shopify-Hmac-Sha256': sign(shopifyRaw, 'wrong') } });
    if (bad.status !== 401 || bad.json.error !== 'invalid hmac') throw new Error('bad hmac ' + bad.status + ' ' + bad.text);
    const missing = await api('/api/webhooks/shopify/orders-create', { method: 'POST', body: shopifyRaw });
    if (missing.status !== 401) throw new Error('missing hmac ' + missing.status);

    const labelDir = path.join(dataDir, 'kopp-labels');
    const before = fs.existsSync(labelDir) ? fs.readdirSync(labelDir).length : 0;
    const created = await api('/api/webhooks/shopify/orders-create', {
      method: 'POST', body: shopifyRaw, headers: { 'X-Shopify-Hmac-Sha256': sign(shopifyRaw), 'X-Shopify-Topic': 'orders/create' },
    });
    if (created.status !== 201) throw new Error(created.text);
    if (!created.json.created || created.json.duplicate) throw new Error('expected create');
    if (created.json.id !== SHOPIFY_ID) throw new Error('id ' + created.json.id);
    if (created.json.status !== 'Pakkes') throw new Error(created.json.status);
    if (created.json.shipment.carrier !== 'mock') throw new Error(created.json.shipment.carrier);
    if (!/^MOCK\d{10}NO$/.test(created.json.shipment.trackingNumber)) throw new Error(created.json.shipment.trackingNumber);
    if (!/^\/api\/orders\/labels\/lab_[a-f0-9]{16}\.pdf$/.test(created.json.shipment.labelUrl)) throw new Error(created.json.shipment.labelUrl);
    if (!/sporing\.posten\.no/.test(created.json.shipment.trackingUrl)) throw new Error(created.json.shipment.trackingUrl);

    const again = await api('/api/webhooks/shopify/orders-create', { method: 'POST', body: shopifyRaw, headers: { 'X-Shopify-Hmac-Sha256': sign(shopifyRaw) } });
    if (again.status !== 200 || !again.json.duplicate || again.json.itemId !== created.json.itemId) throw new Error('idempotency ' + again.text);
    const after = fs.readdirSync(labelDir).length;
    if (after !== before + 1) throw new Error('labels ' + before + ' -> ' + after);

    const anon = await api(created.json.shipment.labelUrl);
    if (anon.status !== 401) throw new Error('label should require login, got ' + anon.status);
    const pdf = await fetch(BASE + created.json.shipment.labelUrl, { headers: { cookie } });
    const buf = Buffer.from(await pdf.arrayBuffer());
    if (pdf.status !== 200 || buf.slice(0, 4).toString() !== '%PDF') throw new Error('pdf ' + pdf.status);

    const full = await api('/api/boards/' + created.json.boardId, { cookie });
    const items = full.json.items.filter((i) => i.name === '#1001');
    if (items.length !== 1) throw new Error('items ' + items.length);
    const byTitle = Object.fromEntries(full.json.board.columns.map((c) => [c.title, c]));
    const item = items[0];
    const v = (title) => item.vals[byTitle[title].id];
    if (v('kunde navn') !== 'Kari Nygård') throw new Error(v('kunde navn'));
    if (v('adresse') !== 'Øvre gate 2') throw new Error(v('adresse'));
    if (v('postnummer') !== '0150' || v('sted') !== 'Oslo') throw new Error(v('postnummer') + ' ' + v('sted'));
    if (!/2 × Rengjøringstabletter/.test(v('produkter'))) throw new Error(v('produkter'));
    if (v('sum') !== 298) throw new Error('sum ' + v('sum'));
    if (v('sporingsnummer') !== created.json.shipment.trackingNumber) throw new Error(v('sporingsnummer'));
    if (v('fraktetikett').url !== created.json.shipment.labelUrl) throw new Error(JSON.stringify(v('fraktetikett')));
    const status = byTitle.status.settings.labels.find((l) => l.id === v('status'));
    if (status.label !== 'Pakkes') throw new Error(status.label);
    if (full.json.board.groups.find((g) => g.id === item.group_id).name !== 'Pakkes') throw new Error('group');
  });

  await check('generic order endpoint idempotency', async () => {
    const denied = await api('/api/orders', { method: 'POST', body: { id: 'nope', name: 'X' }, headers: { Authorization: 'Bearer wrong' } });
    if (denied.status !== 401) throw new Error('denied ' + denied.status);
    const body = {
      id: 'kopp-1001', orderNumber: 'KOPP-1001', name: 'Ola Nordmann', email: 'ola@example.com', phone: '+4790000000',
      address: 'Storgata 1', zip: '0182', city: 'Oslo', lines: [{ title: 'Rengjøringstabletter', qty: 1, price: 149 }], total: 149,
    };
    const created = await api('/api/orders', { method: 'POST', body, headers: { Authorization: 'Bearer ' + TOKEN } });
    if (created.status !== 201) throw new Error(created.text);
    if (created.json.status !== 'Pakkes' || !/^MOCK/.test(created.json.shipment.trackingNumber)) throw new Error(created.text);
    const again = await api('/api/orders', { method: 'POST', body, headers: { Authorization: 'Bearer ' + TOKEN } });
    if (again.status !== 200 || !again.json.duplicate || again.json.itemId !== created.json.itemId) throw new Error('dup ' + again.text);
    const missingId = await api('/api/orders', { method: 'POST', body: { name: 'Uten id' }, headers: { Authorization: 'Bearer ' + TOKEN } });
    if (missingId.status !== 400) throw new Error('missing id ' + missingId.status + ' ' + missingId.text);
  });
} finally {
  if (child && child.exitCode == null) child.kill('SIGTERM');
}

if (failed.length) { console.error('\n' + failed.length + ' failed'); process.exit(1); }
console.log('\nall kopp order tests passed');
