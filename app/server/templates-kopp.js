// Rensa webshop orders. Column titles are the contract the order webhook writes to. The settings.kopp flag is an internal marker.
const { col, grp, cid, C } = require('./templates');

const STATUS = [
  ['Ny', C.lblue],
  ['Pakkes', C.orange],
  ['Sendt', C.blue],
  ['Levert', C.green],
  ['Avbrutt', C.red],
  ['', C.grey],
];

function ordre() {
  const labels = STATUS.map(([label, color]) => ({ id: cid('l'), label, color }));
  const status = col('status', 'status', { labels });
  const ordrenummer = Object.assign(col('text', 'ordrenummer', { kopp: 'ordre' }), { width: 130 });
  const columns = [
    ordrenummer,
    col('date', 'dato'),
    Object.assign(col('text', 'kunde navn'), { width: 180 }),
    col('email', 'e-post'),
    col('phone', 'telefon'),
    Object.assign(col('text', 'adresse'), { width: 220 }),
    Object.assign(col('text', 'postnummer'), { width: 120 }),
    col('text', 'sted'),
    Object.assign(col('long_text', 'produkter'), { width: 240 }),
    col('numbers', 'sum', { unit: 'kr' }),
    status,
    col('text', 'fraktmetode'),
    Object.assign(col('text', 'sporingsnummer'), { width: 180 }),
    col('link', 'sporingslenke'),
    col('link', 'fraktetikett'),
  ];
  const groups = [
    grp('Ny', C.lblue),
    grp('Pakkes', C.orange),
    grp('Sendt', C.blue),
    grp('Levert', C.green),
    grp('Avbrutt', C.red),
  ];
  const lab = (name) => labels.find((l) => l.label === name).id;
  const automations = groups.map((g) => ({
    trigger: { type: 'status_change', col: status.id, to: lab(g.name) },
    action: { type: 'move_group', group: g.id },
  }));
  return {
    columns,
    groups,
    items: [],
    automations,
    description: 'Ordrer fra nettbutikken Rensa. Nye ordrer får frakt automatisk (Pakke i postkassen).',
    views: [{ type: 'kanban', name: 'Status' }],
  };
}

module.exports = {
  kopp_ordre: {
    name: 'Rensa – Ordre',
    icon: '📦',
    label: 'Rensa – Ordre',
    desc: 'Nettbutikkordrer med frakt og sporing',
    make: ordre,
  },
};
