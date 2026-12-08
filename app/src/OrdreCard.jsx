import React, { useState } from 'react';
import { ExternalLink, Package, Truck } from 'lucide-react';

export function isKoppOrdre(board) {
  if (!board) return false;
  if ((board.description || '').includes('kopp:ordre')) return true;
  if ((board.columns || []).some((c) => c.settings && c.settings.kopp === 'ordre')) return true;
  const titles = new Set((board.columns || []).map((c) => c.title));
  return titles.has('ordrenummer') && titles.has('fraktetikett') && titles.has('sporingsnummer') && titles.has('produkter');
}

function field(cols, title) {
  return cols.find((c) => c.title === title);
}
function read(cols, item, title) {
  const c = field(cols, title);
  return c ? item.vals[c.id] : undefined;
}
function href(url) {
  if (!url) return '';
  if (/^https?:\/\//i.test(url) || url.startsWith('/')) return url;
  return 'https://' + url;
}

export default function OrdreCard({ item, cols, A }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const statusCol = field(cols, 'status');
  const statusId = statusCol && item.vals[statusCol.id];
  const status = statusCol && (statusCol.settings.labels || []).find((l) => l.id === statusId);
  const tracking = read(cols, item, 'sporingsnummer') || '';
  const trackLink = read(cols, item, 'sporingslenke');
  const label = read(cols, item, 'fraktetikett');
  const trackUrl = href(trackLink && trackLink.url);
  const labelUrl = href(label && label.url);
  const lines = read(cols, item, 'produkter') || '';
  const method = read(cols, item, 'fraktmetode') || '';
  const sum = read(cols, item, 'sum');
  const name = read(cols, item, 'kunde navn') || item.name;
  const address = [read(cols, item, 'adresse'), [read(cols, item, 'postnummer'), read(cols, item, 'sted')].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  const canSend = status && (status.label === 'Ny' || status.label === 'Pakkes');

  const markSent = async () => {
    const lab = statusCol && (statusCol.settings.labels || []).find((l) => l.label === 'Sendt');
    if (!lab) return;
    setBusy(true); setErr('');
    try { await A.updateItem(item.id, { vals: { [statusCol.id]: lab.id } }); }
    catch (e) { setErr(e.message || 'Kunne ikke oppdatere status'); }
    finally { setBusy(false); }
  };

  return (
    <div className="kopp-card" data-testid="kopp-shipment">
      <div className="kopp-card-head">
        <Package size={18} />
        <b>Forsendelse</b>
        {status && <span className="kopp-pill" style={{ background: status.color }}>{status.label}</span>}
        <span className="grow" />
        {sum != null && sum !== '' && <b>{Number(sum).toLocaleString('nb-NO', { maximumFractionDigits: 2 })} kr</b>}
      </div>
      <div className="kopp-who">
        <div><b>{name}</b></div>
        <div className="muted">{address}</div>
        {lines && <div className="kopp-lines">{lines}</div>}
      </div>
      <div className="kopp-label" data-testid="kopp-label">
        <div className="kopp-label-kicker">{method || 'Frakt'}</div>
        <div className="kopp-label-track" data-testid="kopp-tracking">{tracking || 'Ingen sporingsnummer ennå'}</div>
        <div className="kopp-label-to">TIL</div>
        <div className="kopp-label-name">{name}</div>
        <div>{read(cols, item, 'adresse')}</div>
        <div className="kopp-label-zip">{[read(cols, item, 'postnummer'), read(cols, item, 'sted')].filter(Boolean).join(' ')}</div>
      </div>
      <div className="kopp-actions">
        {trackUrl && <a className="btn small" href={trackUrl} target="_blank" rel="noreferrer"><Truck size={14} /> Spor pakke</a>}
        {labelUrl && <a className="btn small" href={labelUrl} target="_blank" rel="noreferrer" data-testid="kopp-label-link"><ExternalLink size={14} /> Åpne fraktetikett</a>}
        {canSend && <button type="button" className="btn primary small" disabled={busy} onClick={markSent} data-testid="mark-sent">{busy ? 'Lagrer…' : 'Marker som sendt'}</button>}
        {status && status.label === 'Sendt' && <span className="muted small">Markert som sendt</span>}
      </div>
      {err && <div className="kopp-err">{err}</div>}
    </div>
  );
}
