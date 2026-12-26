import Color from 'colorjs.io';

function composite(foreground, background) {
  const front = new Color(foreground).to('srgb');
  const back = new Color(background).to('srgb');
  return new Color('srgb', front.coords.map((value, i) =>
    value * front.alpha + back.coords[i] * (1 - front.alpha)));
}

const opaque = token => [token];
const on = (token, surfaces) => surfaces.map(surface => [token, surface]);
const surfaces = ['background', 'surface', 'surface-secondary', 'surface-tertiary', 'surface-hover', 'overlay'];
const avatarTones = ['purple', 'pink', 'green', 'orange', 'teal', 'blue', 'yellow', 'red'];
const receiptSurfaces = ['desk-thread', 'desk-inbox-selected', 'surface', 'surface-hover'];
const deskTextSurfaces = [
  'desk-thread', 'desk-incoming', 'desk-outgoing', 'desk-note', 'desk-inbox-selected', 'surface-secondary', 'surface-hover',
];

// Each row reports its worst state/surface. Translucent tokens are composited in
// sRGB over the actual backing surface before measuring WCAG relative luminance.
const pairs = [
  ['Body', 'foreground', surfaces.map(opaque)],
  ['Muted', 'muted', [...surfaces, 'default', 'default-hover'].map(opaque)],
  ['Field', 'field-foreground', [opaque('field-background'), ...on('field-hover', surfaces)]],
  ['Placeholder', 'field-placeholder', [opaque('field-background'), ...on('field-hover', surfaces)]],
  ['Primary', 'accent-foreground', ['accent', 'accent-hover'].map(opaque), 'eclipse'],
  ['Danger', 'danger-foreground', ['danger', 'danger-hover'].map(opaque), 'eclipse', 'black'],
  ['Secondary', 'accent-soft-foreground', ['default', 'default-hover'].map(opaque)],
  ['Neutral button/chip', 'default-foreground', ['default', 'default-hover'].map(opaque)],
  ['Selected tab', 'segment-foreground', [opaque('segment')]],
  ['Soft chip, message and pressed control', 'foreground', ['default-soft', 'accent-soft', 'accent-soft-hover', 'warning-soft', 'danger-soft']
    .flatMap(token => on(token, surfaces))],
  ['Accent chip and link', 'accent-soft-foreground', ['default', ...surfaces].map(opaque)],
  ['Danger alert and overdue', 'danger-soft-foreground', [opaque('surface'), ...on('danger-soft', ['background', 'surface', 'overlay'])]],
  ['Success chip and alert', 'success-soft-foreground', ['default', 'surface'].map(opaque)],
  ['Warning chip and alert', 'warning-soft-foreground', ['default', 'surface'].map(opaque)],
];

const deskPairs = [
  ...['reception', 'preparing', 'done', 'violet', 'rose'].map(tone => [
    'Desk ' + tone, 'desk-' + tone + '-ink', ['desk-' + tone + '-soft', 'surface', 'surface-secondary'].map(opaque),
  ]),
  ['Finish and WhatsApp badge ink', 'desk-dark-ink', ['desk-positive', 'desk-positive-hover', 'desk-whatsapp'].map(opaque)],
  ['Message and inbox text', 'foreground', deskTextSurfaces.map(opaque)],
  ['Message and inbox metadata', 'muted', deskTextSurfaces.map(opaque)],
  ['Small avatar initials', 'desk-dark-ink', avatarTones.map(tone => opaque('desk-avatar-' + tone))],
  ['Active rail item', 'accent-foreground', [opaque('accent')]],
  ['Shortage selection bar', 'accent-soft-foreground', [opaque('accent-soft')]],
  ['Shortage follow-up strip', 'foreground', [opaque('desk-preparing-soft')]],
];

const indicators = [
  ['Large white avatar initials', 'desk-white-ink', ['purple', 'blue', 'red'].map(tone => opaque('desk-avatar-' + tone))],
  ...avatarTones.map(tone => [
    'Navigation icon ' + tone, 'desk-icon-' + tone, ['surface-secondary', 'surface-hover', 'desk-inbox-selected'].map(opaque),
  ]),
  ['Inbox selected edge', 'focus', ['desk-inbox-selected', 'surface-secondary'].map(opaque)],
  ['Read receipt outline', 'desk-receipt-read-edge', receiptSurfaces.map(opaque)],
  ['Sent and delivered outlines', 'desk-receipt-grey-edge', receiptSurfaces.map(opaque)],
];

export function auditContrast(theme, serialize, report) {
  const rows = [
    ...pairs, ...deskPairs,
    ...indicators.map(pair => [...pair, undefined, undefined, 3]),
  ].map(([role, foreground, backgrounds, lightFallback, darkFallback, minimum = 4.5]) => {
    const row = { 'Use': role };
    for (const [name, { values }] of Object.entries(theme)) {
      const token = key => values.get('--' + key);
      const base = token(foreground);
      const ratio = text => Math.min(...backgrounds.map(([fill, backing]) => {
        const color = backing ? composite(token(fill), token(backing)) : new Color(token(fill));
        return new Color(text).contrast(color, 'WCAG21');
      }));
      const upstream = ratio(base);
      let rendered = base;
      if (upstream < minimum && lightFallback) {
        rendered = token((name === 'dark' && darkFallback) || lightFallback);
      } else if (upstream < minimum && role === 'Muted') {
        const start = new Color(base);
        const end = new Color(token('foreground'));
        for (let percent = 1; ratio(rendered) < minimum && percent <= 100; percent++) {
          rendered = serialize(start.mix(end, percent / 100, { space: 'oklab' }));
        }
      }
      const measured = ratio(rendered);
      if (measured < minimum) throw new Error(`WCAG AA failed for ${role} in ${name}: ${measured}`);
      if (['Muted', 'Primary', 'Danger'].includes(role)) {
        values.set('--desk-readable-' + foreground, rendered);
      }
      row[name] = measured.toFixed(2);
      if (upstream < minimum) row[name] += ' (upstream ' + upstream.toFixed(2) + ')';
    }
    return row;
  });
  if (report) console.table(rows);
}
