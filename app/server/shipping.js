// Shipping adapters for Kleen orders. KLEEN_* env vars win; KOPP_* is the old name and still works.
// createShipment(order) → { carrier, productId, productName, method, trackingNumber, trackingUrl, labelPdf, labelRemoteUrl }
// Add a carrier by implementing that method and branching in createShippingAdapter (PostNord is the stub).

const fs = require('fs');
const crypto = require('crypto');
const PDFDocument = require('pdfkit');

const MAILBOX_PRODUCT = '3584'; // Bring: Pakke i postkassen / Home mailbox parcel
const MAILBOX_NAME = 'Pakke i postkassen';
const BRING_BOOKING_URL = 'https://api.bring.com/booking/api/create';

function bringReady(env) {
  return !!(env.BRING_API_UID && env.BRING_API_KEY && env.BRING_CUSTOMER_NUMBER);
}

function osloHour(date) {
  return Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Oslo', hour: '2-digit', hourCycle: 'h23' }).format(date));
}
function osloWeekday(date) {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Oslo', weekday: 'short' }).format(date);
}

// Hand the parcel to Bring today when it can still make the next-day mailbox route;
// after 16:00 Oslo or on a weekend, book the next weekday morning.
function handoverIso(now = new Date()) {
  const weekend = (d) => { const w = osloWeekday(d); return w === 'Sat' || w === 'Sun'; };
  if (!weekend(now) && osloHour(now) < 16) return now.toISOString().replace(/\.\d{3}Z$/, 'Z');
  let t = new Date(now.getTime());
  do { t = new Date(t.getTime() + 24 * 3600 * 1000); } while (weekend(t));
  const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Oslo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);
  const probe = new Date(`${ymd}T08:00:00Z`);
  const utcHour = 16 - osloHour(probe);
  return new Date(`${ymd}T${String(utcHour).padStart(2, '0')}:00:00Z`).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function clip(s, n) { return String(s || '').slice(0, n); }

// Prefer KLEEN_<suffix>. Fall back to KOPP_<suffix> so existing deployments keep working.
function kleenEnv(env, suffix) {
  const next = env['KLEEN_' + suffix];
  if (next != null && String(next) !== '') return next;
  const prev = env['KOPP_' + suffix];
  if (prev != null && String(prev) !== '') return prev;
  return undefined;
}

function parcelFrom(order, env) {
  const title = (order.lines && order.lines[0] && order.lines[0].title) || 'Rengjøringstabletter';
  const num = (suffix, fallback) => Number(kleenEnv(env, suffix)) || fallback;
  return {
    weightInKg: num('PARCEL_WEIGHT_KG', 0.4),
    goodsDescription: clip(title, 35),
    dimensions: {
      heightInCm: num('PARCEL_HEIGHT_CM', 5),
      lengthInCm: num('PARCEL_LENGTH_CM', 20),
      widthInCm: num('PARCEL_WIDTH_CM', 14),
    },
  };
}

function writeLabelPdf(info) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: [283.5, 425], margin: 16 });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const test = info.carrier !== 'bring';
    doc.rect(10, 10, 263.5, 405).lineWidth(2).stroke('#111');
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#555').text(test ? 'KLEEN  ·  TESTETIKETT' : 'KLEEN', 22, 22, { width: 240, align: 'center' });
    doc.fontSize(16).fillColor('#111').text(info.productName || MAILBOX_NAME, 22, 42, { width: 240, align: 'center' });
    if (test) doc.font('Helvetica').fontSize(8).fillColor('#a33').text('Ikke gyldig hos Posten. Kun plassholder til Bring-nøklene er satt.', 22, 66, { width: 240, align: 'center' });
    doc.font('Helvetica').fontSize(8).fillColor('#666').text('SPORINGSNUMMER', 22, 100);
    doc.font('Helvetica-Bold').fontSize(13).fillColor('#111').text(info.trackingNumber, 22, 112, { width: 240 });
    doc.moveTo(22, 140).lineTo(260, 140).stroke('#ccc');
    doc.font('Helvetica').fontSize(8).fillColor('#666').text('TIL', 22, 152);
    doc.font('Helvetica-Bold').fontSize(13).fillColor('#111').text(info.name || '', 22, 164, { width: 240 });
    doc.font('Helvetica').fontSize(11).text(info.address || '', 22, 184, { width: 240 });
    doc.font('Helvetica-Bold').fontSize(14).text(`${info.zip || ''} ${info.city || ''}`.trim(), 22, 214, { width: 240 });
    doc.font('Helvetica').fontSize(10).fillColor('#333').text(info.country || 'NO', 22, 234);
    doc.moveTo(22, 258).lineTo(260, 258).stroke('#ccc');
    doc.font('Helvetica').fontSize(8).fillColor('#666').text('AVSENDER', 22, 270);
    doc.font('Helvetica').fontSize(11).fillColor('#111').text(info.senderName || 'Kleen', 22, 282, { width: 240 });
    doc.fontSize(9).fillColor('#333').text([info.senderAddress, `${info.senderZip || ''} ${info.senderCity || ''}`.trim()].filter(Boolean).join(', '), 22, 298, { width: 240 });
    doc.font('Helvetica').fontSize(9).fillColor('#333').text(`Ordre ${info.orderNumber || ''}`, 22, 360, { width: 240 });
    doc.fontSize(8).fillColor('#888').text(info.lines || '', 22, 376, { width: 240, height: 28, ellipsis: true });
    doc.end();
  });
}

class MockAdapter {
  constructor(env = {}) {
    this.id = 'mock';
    this.env = env;
  }
  async createShipment(order) {
    const n = String(crypto.randomInt(0, 1e10)).padStart(10, '0');
    const trackingNumber = `MOCK${n}NO`;
    const trackingUrl = `https://sporing.posten.no/sporing/${trackingNumber}`;
    const senderName = this.env.BRING_SENDER_NAME || 'Kleen';
    const labelPdf = await writeLabelPdf({
      carrier: 'mock',
      productName: MAILBOX_NAME,
      trackingNumber,
      name: order.name,
      address: order.address,
      zip: order.zip,
      city: order.city,
      country: order.country || 'NO',
      senderName,
      senderAddress: this.env.BRING_SENDER_ADDRESS || '',
      senderZip: this.env.BRING_SENDER_POSTAL || '',
      senderCity: this.env.BRING_SENDER_CITY || '',
      orderNumber: order.orderNumber,
      lines: (order.lines || []).map((l) => `${l.qty} × ${l.title}`).join(', '),
    });
    return {
      carrier: 'mock',
      productId: MAILBOX_PRODUCT,
      productName: MAILBOX_NAME,
      method: `${MAILBOX_NAME} (test)`,
      trackingNumber,
      trackingUrl,
      labelPdf,
      labelRemoteUrl: null,
    };
  }
}

class BringAdapter {
  constructor(env = process.env, deps = {}) {
    this.id = 'bring';
    this.env = env;
    this.fetch = deps.fetch || fetch;
  }
  sender() {
    const e = this.env;
    return {
      name: e.BRING_SENDER_NAME || 'Kleen',
      address: e.BRING_SENDER_ADDRESS || '',
      postal: String(e.BRING_SENDER_POSTAL || '').replace(/\s/g, ''),
      city: e.BRING_SENDER_CITY || '',
      country: e.BRING_SENDER_COUNTRY || 'NO',
      email: e.BRING_SENDER_EMAIL || '',
      phone: e.BRING_SENDER_PHONE || '',
    };
  }
  async createShipment(order) {
    const sender = this.sender();
    if (!sender.address || !sender.postal || !sender.city) {
      throw new Error('Bring sender address is missing. Set BRING_SENDER_ADDRESS, BRING_SENDER_POSTAL and BRING_SENDER_CITY.');
    }
    if (!order.address || !order.zip || !order.city) {
      throw new Error('Order is missing address, postnummer or sted, so Bring cannot book it.');
    }
    const productId = this.env.BRING_PRODUCT_ID || MAILBOX_PRODUCT;
    const body = {
      consignments: [{
        shippingDateTime: handoverIso(),
        correlationId: clip(order.id, 50),
        parties: {
          sender: {
            name: clip(sender.name, 35),
            addressLine: clip(sender.address, 35),
            postalCode: sender.postal,
            city: clip(sender.city, 35),
            countryCode: sender.country,
            reference: clip(order.orderNumber, 35),
            contact: { name: clip(sender.name, 35), email: clip(sender.email, 60), phoneNumber: clip(sender.phone, 20) },
          },
          recipient: {
            name: clip(order.name, 35),
            addressLine: clip(order.address, 35),
            postalCode: String(order.zip).replace(/\s/g, ''),
            city: clip(order.city, 35),
            countryCode: order.country || 'NO',
            reference: clip(order.orderNumber, 35),
            contact: { name: clip(order.name, 35), email: clip(order.email, 60), phoneNumber: clip(order.phone, 20) },
          },
        },
        product: {
          id: String(productId),
          customerNumber: String(this.env.BRING_CUSTOMER_NUMBER),
          additionalServices: [],
        },
        packages: [parcelFrom(order, this.env)],
      }],
    };
    const headers = {
      'X-Mybring-API-Uid': this.env.BRING_API_UID,
      'X-Mybring-API-Key': this.env.BRING_API_KEY,
      'X-Bring-Client-URL': this.env.BRING_CLIENT_URL || this.env.PUBLIC_URL || 'https://mondo-qyw7.onrender.com',
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (this.env.BRING_TEST === '1') headers['X-Bring-Test-Indicator'] = 'true';
    const res = await this.fetch(BRING_BOOKING_URL, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data.message || data.error || res.status;
      throw new Error('Bring booking failed: ' + String(typeof msg === 'string' ? msg : JSON.stringify(msg)).slice(0, 300));
    }
    const cons = data.consignments && data.consignments[0];
    const confirmation = cons && cons.confirmation;
    if (!confirmation) {
      const errs = (cons && cons.errors) || data.errors || [];
      const msg = Array.isArray(errs) ? errs.map((e) => e.message || e.code || JSON.stringify(e)).join('; ') : JSON.stringify(data);
      throw new Error('Bring booking failed: ' + String(msg || 'no confirmation').slice(0, 300));
    }
    const pkg = (confirmation.packages && confirmation.packages[0]) || {};
    const trackingNumber = String(pkg.packageNumber || confirmation.consignmentNumber || '');
    const trackingUrl = (confirmation.links && confirmation.links.tracking) || (trackingNumber ? `https://sporing.posten.no/sporing/${trackingNumber}` : '');
    const remote = (confirmation.links && confirmation.links.labels) || null;
    let labelPdf = null;
    if (remote) {
      try {
        const lr = await this.fetch(remote, { headers, signal: AbortSignal.timeout(20000) });
        if (lr.ok) {
          const buf = Buffer.from(await lr.arrayBuffer());
          if (buf.slice(0, 4).toString() === '%PDF') labelPdf = buf;
        }
      } catch { /* keep the remote label link */ }
    }
    return {
      carrier: 'bring',
      productId: String(productId),
      productName: MAILBOX_NAME,
      method: MAILBOX_NAME,
      trackingNumber,
      trackingUrl,
      labelPdf,
      labelRemoteUrl: labelPdf ? null : remote,
    };
  }
}

// Not wired to the network yet. Selected only when KLEEN_SHIPPING=postnord (KOPP_SHIPPING still works).
class PostNordAdapter {
  constructor() { this.id = 'postnord'; }
  async createShipment() {
    throw new Error('PostNord is not connected yet. Implement PostNordAdapter.createShipment, or unset KLEEN_SHIPPING to use Bring or the mock adapter.');
  }
}

function createShippingAdapter(env = process.env, deps = {}) {
  const choice = String(kleenEnv(env, 'SHIPPING') || '').toLowerCase();
  if (choice === 'postnord') return new PostNordAdapter();
  if (choice === 'mock') return new MockAdapter(env);
  if (choice === 'bring' || bringReady(env)) return new BringAdapter(env, deps);
  return new MockAdapter(env);
}

module.exports = {
  createShippingAdapter,
  kleenEnv,
  MockAdapter,
  BringAdapter,
  PostNordAdapter,
  bringReady,
  handoverIso,
  writeLabelPdf,
  MAILBOX_PRODUCT,
  MAILBOX_NAME,
  BRING_BOOKING_URL,
};
