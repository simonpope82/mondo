// Rensa order intake: Shopify orders/create webhook + bearer-token mock checkout.
// Idempotent on source + order id. A successful booking sets status to Pakkes.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { TEMPLATES } = require('./templates');
const { createShippingAdapter, MAILBOX_NAME, brandEnv } = require('./shipping');

const MARKER = 'kopp:ordre';
const COLS = ['ordrenummer', 'dato', 'kunde navn', 'e-post', 'telefon', 'adresse', 'postnummer', 'sted', 'produkter', 'sum', 'status', 'fraktmetode', 'sporingsnummer', 'sporingslenke', 'fraktetikett'];

function verifyShopifyHmac(rawBody, header, secret) {
  if (!secret || !header || rawBody == null) return false;
  const digest = crypto.createHmac('sha256', secret).update(rawBody).digest('base64');
  const a = Buffer.from(digest);
  const b = Buffer.from(String(header));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function rawShopifyId(raw) {
  const s = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || '');
  const m = s.match(/"id"\s*:\s*"?(\d+)"?/);
  return m ? m[1] : '';
}

function osloToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Oslo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function asDate(v) {
  if (!v) return osloToday();
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? osloToday() : new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Oslo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

function asLines(raw) {
  if (typeof raw === 'string') {
    return raw.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
      const m = line.match(/^(\d+)\s*[x×]\s*(.+)$/i);
      return m ? { title: m[2].trim(), qty: Number(m[1]) || 1, sku: '', price: 0 } : { title: line, qty: 1, sku: '', price: 0 };
    });
  }
  if (!Array.isArray(raw)) return [];
  return raw.map((li) => ({
    title: String((li && (li.title || li.name || li.produkt)) || 'Vare'),
    qty: Number(li && (li.qty ?? li.quantity)) || 1,
    sku: (li && li.sku) || '',
    price: Number(li && (li.price ?? li.unitPrice)) || 0,
  }));
}

function formatLines(lines) {
  if (!lines.length) return '';
  return lines.map((l) => `${l.qty} × ${l.title}${l.sku ? ' (' + l.sku + ')' : ''}`).join('\n');
}

function lineSum(lines) {
  return Math.round(lines.reduce((s, l) => s + (Number(l.price) || 0) * (Number(l.qty) || 0), 0) * 100) / 100;
}

function money(v, lines) {
  if (v == null || v === '') return lineSum(lines);
  const n = Number(String(v).replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : lineSum(lines);
}

function personName(body, addr) {
  const joined = [addr && addr.first_name, addr && addr.last_name].filter(Boolean).join(' ');
  const cust = body.customer || {};
  return joined || [cust.first_name, cust.last_name].filter(Boolean).join(' ') || body.customerName || body.kunde || '';
}

function normalizeShopifyOrder(body, raw) {
  const b = body && typeof body === 'object' ? body : {};
  const addr = b.shipping_address || b.billing_address || {};
  const lines = asLines(b.line_items);
  const id = rawShopifyId(raw) || (b.id != null ? String(b.id) : '');
  return {
    id,
    source: 'shopify',
    orderNumber: String(b.name || b.order_number || id || '').slice(0, 80),
    date: asDate(b.created_at || b.processed_at),
    name: personName(b, addr) || 'Ukjent kunde',
    email: b.email || (b.customer && b.customer.email) || '',
    phone: addr.phone || b.phone || (b.customer && b.customer.phone) || '',
    address: [addr.address1, addr.address2].filter(Boolean).join(', '),
    zip: String(addr.zip || '').replace(/\s/g, ''),
    city: addr.city || '',
    country: addr.country_code || 'NO',
    lines,
    total: money(b.total_price ?? b.current_total_price, lines),
    shippingMethod: (b.shipping_lines && b.shipping_lines[0] && b.shipping_lines[0].title) || MAILBOX_NAME,
  };
}

function normalizeGenericOrder(body) {
  const b = body && typeof body === 'object' ? body : {};
  const lines = asLines(b.lines || b.produkter || b.line_items);
  const id = b.id != null ? String(b.id) : (b.orderId != null ? String(b.orderId) : (b.order_id != null ? String(b.order_id) : ''));
  return {
    id: id.slice(0, 80),
    source: 'kopp',
    orderNumber: String(b.orderNumber || b.ordrenummer || b.number || id || '').slice(0, 80),
    date: asDate(b.date || b.dato || b.created_at),
    name: String(b.name || b.customerName || b.kunde || b.customer || 'Ukjent kunde').slice(0, 120),
    email: String(b.email || b.epost || b['e-post'] || ''),
    phone: String(b.phone || b.telefon || b.phoneNumber || ''),
    address: String(b.address || b.adresse || b.address1 || ''),
    zip: String(b.zip || b.postalCode || b.postnummer || b.postal || '').replace(/\s/g, ''),
    city: String(b.city || b.sted || ''),
    country: String(b.country || b.countryCode || 'NO'),
    lines,
    total: money(b.total ?? b.sum ?? b.amount, lines),
    shippingMethod: String(b.shippingMethod || b.fraktmetode || MAILBOX_NAME),
  };
}

function setup(db, deps) {
  const { createBoard, insertItem, getBoard, log, now, cid, DATA_DIR } = deps;
  const labelDir = path.join(DATA_DIR, 'kopp-labels');
  fs.mkdirSync(labelDir, { recursive: true });

  db.exec(`create table if not exists kopp_orders(
    external_id text primary key,
    item_id text not null,
    source text,
    created text
  )`);
  db.exec('create table if not exists meta(key text primary key, value text)');

  function isOrdre(board) {
    if (!board) return false;
    if ((board.description || '').includes(MARKER)) return true;
    if ((board.columns || []).some((c) => c.settings && c.settings.kopp === 'ordre')) return true;
    const titles = new Set(board.columns.map((c) => c.title));
    return COLS.every((t) => titles.has(t));
  }

  function ensureColumns(board) {
    const fresh = TEMPLATES.kopp_ordre.make();
    const have = new Set(board.columns.map((c) => c.title));
    const columns = board.columns.slice();
    let changed = false;
    for (const c of fresh.columns) if (!have.has(c.title)) { columns.push(c); changed = true; }
    const num = columns.find((c) => c.title === 'ordrenummer');
    if (num && (num.settings || {}).kopp !== 'ordre') {
      num.settings = { ...(num.settings || {}), kopp: 'ordre' };
      changed = true;
    }
    if (!changed) return board;
    db.prepare('update boards set columns=? where id=?').run(JSON.stringify(columns), board.id);
    return getBoard(board.id);
  }

  const BOARD_NAME = 'Rensa – Ordre';

  // A database created while the shop was called Kopp or Kleen is renamed in place.
  function rensaWorkspace(preferredId) {
    const rensa = db.prepare("select id from workspaces where name=?").get('Rensa');
    if (rensa) return rensa;
    let target = null;
    if (preferredId) {
      const row = db.prepare('select id, name from workspaces where id=?').get(preferredId);
      if (row && (row.name === 'Kleen' || row.name === 'Kopp')) target = row;
    }
    if (!target) target = db.prepare("select id, name from workspaces where name='Kleen'").get() || db.prepare("select id, name from workspaces where name='Kopp'").get();
    if (!target) return null;
    db.prepare('update workspaces set name=? where id=?').run('Rensa', target.id);
    return { id: target.id };
  }

  function rensaBoardName(name) {
    const n = String(name || '');
    if (n === 'Kopp' || n === 'Kleen' || n === 'Ordre' || n === BOARD_NAME) return BOARD_NAME;
    if (/^(Kopp|Kleen)\s*[–-]\s*Ordre$/.test(n)) return BOARD_NAME;
    return n;
  }

  function applyRensaNames(board) {
    if (!board) return board;
    const name = rensaBoardName(board.name);
    const description = String(board.description || '').replaceAll('nettbutikken Kopp', 'nettbutikken Rensa').replaceAll('nettbutikken Kleen', 'nettbutikken Rensa');
    if (name === board.name && description === (board.description || '')) return board;
    db.prepare('update boards set name=?, description=? where id=?').run(name, description, board.id);
    return getBoard(board.id);
  }

  function ready(board) {
    return applyRensaNames(ensureColumns(board));
  }

  function findOrdreBoard() {
    const meta = db.prepare("select value from meta where key='kopp_ordre_board'").get();
    if (meta) {
      const b = getBoard(meta.value);
      if (b) return b;
    }
    const rows = db.prepare('select id, description, columns from boards').all();
    const found = rows.find((r) => (r.description || '').includes(MARKER) || String(r.columns || '').includes('"kopp":"ordre"'));
    if (!found) return null;
    db.prepare("insert into meta(key, value) values('kopp_ordre_board', ?) on conflict(key) do update set value=excluded.value").run(found.id);
    return getBoard(found.id);
  }

  function ensureBoard() {
    const existing = findOrdreBoard();
    if (existing) {
      rensaWorkspace(existing.workspace_id);
      return ready(existing);
    }
    let ws = rensaWorkspace();
    if (!ws) {
      let id = 'w_kopp';
      if (db.prepare('select 1 from workspaces where id=?').get(id)) id = 'w_kopp_' + crypto.randomBytes(3).toString('hex');
      const pos = (db.prepare('select max(pos) m from workspaces').get().m || 0) + 1;
      db.prepare('insert into workspaces(id, name, color, pos, created) values(?,?,?,?,?)').run(id, 'Rensa', '#7f5347', pos, now());
      ws = { id };
    }
    const created = createBoard({ workspace_id: ws.id, template: 'kopp_ordre', name: BOARD_NAME, icon: '📦' });
    db.prepare("insert into meta(key, value) values('kopp_ordre_board', ?) on conflict(key) do update set value=excluded.value").run(created.id);
    return getBoard(created.id);
  }

  function col(board, title) {
    const c = board.columns.find((x) => x.title === title);
    if (!c) throw new Error('Ordre board is missing column ' + title);
    return c;
  }
  function statusLabel(board, name) {
    const c = col(board, 'status');
    const l = (c.settings.labels || []).find((x) => x.label === name);
    if (!l) throw new Error('Ordre status is missing label ' + name);
    return { colId: c.id, labelId: l.id };
  }
  function groupId(board, name) {
    return (board.groups.find((g) => g.name === name) || board.groups[0]).id;
  }

  function saveLabel(pdf) {
    const name = 'lab_' + crypto.randomBytes(8).toString('hex') + '.pdf';
    fs.writeFileSync(path.join(labelDir, name), pdf);
    return '/api/orders/labels/' + name;
  }

  function readItem(itemId) {
    const row = db.prepare('select * from items where id=?').get(itemId);
    if (!row) return null;
    let vals = {};
    try { vals = JSON.parse(row.vals || '{}'); } catch { vals = {}; }
    return { id: row.id, board_id: row.board_id, name: row.name, vals };
  }

  function shipmentFromItem(board, item) {
    if (!item) return null;
    const num = item.vals[col(board, 'sporingsnummer').id];
    if (!num) return null;
    const link = item.vals[col(board, 'sporingslenke').id] || {};
    const label = item.vals[col(board, 'fraktetikett').id] || {};
    const method = item.vals[col(board, 'fraktmetode').id] || '';
    return {
      trackingNumber: num,
      trackingUrl: link.url || '',
      labelUrl: label.url || '',
      method,
      carrier: String(method).includes('test') ? 'mock' : 'bring',
    };
  }

  function statusNameOf(board, item) {
    if (!item) return 'Ny';
    const c = col(board, 'status');
    const lab = (c.settings.labels || []).find((l) => l.id === item.vals[c.id]);
    return (lab && lab.label) || 'Ny';
  }

  function payload(order, itemId, board, duplicate, shipment, shipError) {
    const item = readItem(itemId);
    const fromItem = item && shipmentFromItem(board, item);
    const stored = shipment && shipment.trackingNumber ? shipment : fromItem;
    const statusName = item ? statusNameOf(board, item) : (stored && stored.trackingNumber ? 'Pakkes' : 'Ny');
    return {
      ok: true,
      created: !duplicate,
      duplicate: !!duplicate,
      id: order.id,
      orderNumber: order.orderNumber,
      itemId,
      boardId: board.id,
      status: statusName,
      shipError: shipError || null,
      shipment: stored && stored.trackingNumber ? {
        carrier: stored.carrier,
        productId: stored.productId,
        productName: stored.productName || MAILBOX_NAME,
        method: stored.method,
        trackingNumber: stored.trackingNumber,
        trackingUrl: stored.trackingUrl,
        labelUrl: stored.labelUrl,
      } : null,
    };
  }

  async function ingest(order) {
    if (!order.id) { const err = new Error('order id is required'); err.status = 400; throw err; }
    const key = order.source + ':' + order.id;
    const board = ensureBoard();
    const prev = db.prepare('select item_id from kopp_orders where external_id=?').get(key);
    if (prev && prev.item_id) return payload(order, prev.item_id, board, true, null, null);

    const adapter = deps.adapter || createShippingAdapter(process.env);
    let shipment = null;
    let shipError = null;
    try {
      shipment = await adapter.createShipment(order);
    } catch (e) {
      shipError = e.message || String(e);
      console.error('kopp shipment failed', order.orderNumber, shipError);
    }

    let labelUrl = null;
    if (shipment && shipment.labelPdf) labelUrl = saveLabel(shipment.labelPdf);
    else if (shipment && shipment.labelRemoteUrl) labelUrl = shipment.labelRemoteUrl;

    const statusName = shipment && shipment.trackingNumber ? 'Pakkes' : 'Ny';
    const st = statusLabel(board, statusName);
    const vals = {
      [col(board, 'ordrenummer').id]: order.orderNumber,
      [col(board, 'dato').id]: order.date,
      [col(board, 'kunde navn').id]: order.name,
      [col(board, 'e-post').id]: order.email || null,
      [col(board, 'telefon').id]: order.phone || null,
      [col(board, 'adresse').id]: order.address || null,
      [col(board, 'postnummer').id]: order.zip || null,
      [col(board, 'sted').id]: order.city || null,
      [col(board, 'produkter').id]: formatLines(order.lines) || null,
      [col(board, 'sum').id]: order.total,
      [st.colId]: st.labelId,
      [col(board, 'fraktmetode').id]: (shipment && shipment.method) || order.shippingMethod || null,
    };
    if (shipment && shipment.trackingNumber) {
      vals[col(board, 'sporingsnummer').id] = shipment.trackingNumber;
      if (shipment.trackingUrl) vals[col(board, 'sporingslenke').id] = { url: shipment.trackingUrl, text: 'Spor pakke' };
      if (labelUrl) vals[col(board, 'fraktetikett').id] = { url: labelUrl, text: 'Fraktetikett' };
    }
    for (const k of Object.keys(vals)) if (vals[k] == null || vals[k] === '') delete vals[k];
    vals[st.colId] = st.labelId;

    let saved;
    try {
      saved = db.transaction(() => {
        const again = db.prepare('select item_id from kopp_orders where external_id=?').get(key);
        if (again && again.item_id) return { duplicate: true, itemId: again.item_id };
        const itemId = insertItem(board.id, groupId(board, statusName), order.orderNumber || order.id, null, vals);
        db.prepare('insert into kopp_orders(external_id, item_id, source, created) values(?,?,?,?)').run(key, itemId, order.source, now());
        return { duplicate: false, itemId };
      })();
    } catch (e) {
      if (!String(e.message).includes('UNIQUE')) throw e;
      const again = db.prepare('select item_id from kopp_orders where external_id=?').get(key);
      saved = { duplicate: true, itemId: again && again.item_id };
    }

    if (!saved.duplicate) {
      if (shipment && shipment.trackingNumber) log(board.id, saved.itemId, `Frakt opprettet (${shipment.carrier}): ${shipment.trackingNumber}`);
      else log(board.id, saved.itemId, 'Ordre mottatt' + (shipError ? ' – frakt feilet' : ''));
      if (shipError) {
        db.prepare('insert into updates(id, item_id, board_id, author, body, created) values(?,?,?,?,?,?)')
          .run(cid('u'), saved.itemId, board.id, 'p_simon', 'Frakt ble ikke opprettet: ' + shipError, now());
      }
      if (deps.touch) deps.touch(board.id);
    }
    const outShipment = shipment && shipment.trackingNumber ? { ...shipment, labelUrl } : null;
    return payload(order, saved.itemId, board, saved.duplicate, outShipment, saved.duplicate ? null : shipError);
  }

  function bearerOk(req) {
    const token = brandEnv(process.env, 'ORDER_TOKEN');
    if (!token) return { ok: false, reason: 'missing' };
    const h = String(req.headers.authorization || '');
    const m = h.match(/^Bearer\s+(.+)$/i);
    if (!m || !safeEqual(m[1].trim(), token)) return { ok: false, reason: 'bad' };
    return { ok: true };
  }

  function routes(app) {
    app.post('/api/webhooks/shopify/orders-create', async (req, res) => {
      try {
        const secret = process.env.SHOPIFY_WEBHOOK_SECRET;
        if (!secret) return res.status(401).json({ error: 'SHOPIFY_WEBHOOK_SECRET is not set' });
        const topic = req.headers['x-shopify-topic'];
        if (topic && topic !== 'orders/create') return res.json({ ok: true, ignored: true });
        if (!verifyShopifyHmac(req.rawBody, req.headers['x-shopify-hmac-sha256'], secret)) {
          return res.status(401).json({ error: 'invalid hmac' });
        }
        const order = normalizeShopifyOrder(req.body, req.rawBody);
        const result = await ingest(order);
        res.status(result.duplicate ? 200 : 201).json(result);
      } catch (e) {
        const status = e.status || 500;
        if (status >= 500) console.error(e);
        res.status(status).json({ error: e.message || 'order failed' });
      }
    });

    app.post('/api/orders', async (req, res) => {
      try {
        const auth = bearerOk(req);
        if (!auth.ok) {
          return res.status(401).json({ error: auth.reason === 'missing' ? 'RENSA_ORDER_TOKEN is not set' : 'unauthorized' });
        }
        const order = normalizeGenericOrder(req.body);
        const result = await ingest(order);
        res.status(result.duplicate ? 200 : 201).json(result);
      } catch (e) {
        const status = e.status || 500;
        if (status >= 500) console.error(e);
        res.status(status).json({ error: e.message || 'order failed' });
      }
    });

    app.get('/api/orders/labels/:file', (req, res) => {
      const name = path.basename(req.params.file || '');
      if (!/^lab_[a-f0-9]{16}\.pdf$/.test(name)) return res.status(404).json({ error: 'not found' });
      const root = path.resolve(labelDir) + path.sep;
      const full = path.resolve(labelDir, name);
      if (!full.startsWith(root) || !fs.existsSync(full)) return res.status(404).json({ error: 'not found' });
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="${name}"`);
      fs.createReadStream(full).pipe(res);
    });
  }

  return { routes, ensureBoard, ingest, labelDir, COLS };
}

module.exports = {
  setup,
  verifyShopifyHmac,
  normalizeShopifyOrder,
  normalizeGenericOrder,
  rawShopifyId,
  MARKER,
  COLS,
};
