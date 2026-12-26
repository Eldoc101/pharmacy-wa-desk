import { readFile, readdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { compile } from '@tailwindcss/node';
import browserslist from 'browserslist';
import Color from 'colorjs.io';
import { browserslistToTargets, transform } from 'lightningcss';
import postcss from 'postcss';
import parseSelector from 'postcss-selector-parser';
import parseValue from 'postcss-value-parser';
import { auditContrast } from './heroui-contrast.mjs';

const project = new URL('../', import.meta.url);
const output = new URL('web/heroui.css', project);
const styleFile = name => new URL(import.meta.resolve('@heroui/styles/' + name));
const tailwindLicense = await readFile(new URL('LICENSE', import.meta.resolve('tailwindcss/package.json')), 'utf8');
const components = [
  'alert', 'button', 'card', 'checkbox', 'chip', 'drawer', 'empty-state', 'input',
  'kbd', 'label', 'link', 'modal', 'popover', 'separator', 'skeleton', 'spinner',
  'tabs', 'textarea',
];

function argumentsOf(node) {
  const args = [[]];
  for (const token of node.nodes) {
    if (token.type === 'div' && token.value === ',') args.push([]);
    else if (token.type !== 'space') args.at(-1).push(token);
  }
  return args;
}

function mix(node, resolve) {
  const [[inKeyword, space], first, second] = argumentsOf(node);
  if (inKeyword.value !== 'in' || !['oklab', 'oklch', 'srgb'].includes(space.value)) {
    throw new Error('Unsupported interpolation: ' + parseValue.stringify(node));
  }
  const stop = ([value, weight]) => ({
    color: value.value === 'var' || value.value === 'color-mix'
      ? new Color(resolve([value], false))
      : new Color(parseValue.stringify(value)),
    weight: weight && Number(weight.value.replace('%', '')) / 100,
  });
  const a = stop(first);
  const b = stop(second);
  a.weight ??= b.weight === undefined ? 0.5 : 1 - b.weight;
  b.weight ??= 1 - a.weight;
  const total = a.weight + b.weight;
  const alpha = (a.color.alpha * a.weight + b.color.alpha * b.weight) / total;
  // A fully transparent stop contributes no premultiplied components, including hue.
  if (!a.color.alpha || !b.color.alpha) {
    const color = (a.color.alpha ? a.color : b.color).clone();
    color.alpha = alpha * Math.min(total, 1);
    return color;
  }
  if (space.value === 'oklch') throw new Error('Expected an achromatic transparent stop');
  const left = a.color.to(space.value);
  const right = b.color.to(space.value);
  const coords = left.coords.map((value, i) =>
    (value * a.color.alpha * a.weight + right.coords[i] * b.color.alpha * b.weight) / (alpha * total));
  return new Color(space.value, coords, alpha * Math.min(total, 1));
}

function serialize(color) {
  const rgb = color.to('srgb').toGamut({ method: 'css' });
  const channels = rgb.coords.map(value => Math.round(value * 255));
  if (rgb.alpha === 1) return '#' + channels.map(value => value.toString(16).padStart(2, '0')).join('');
  return `rgba(${channels.join(', ')}, ${Number(rgb.alpha.toFixed(6))})`;
}

function resolver(values) {
  function resolve(nodes, lower = true) {
    return nodes.map(node => {
      if (node.type !== 'function') return parseValue.stringify(node);
      if (node.value === 'var') {
        const [[name], fallback] = argumentsOf(node);
        if (values.has(name.value)) return resolve(parseValue(values.get(name.value)).nodes, lower);
        if (fallback) return resolve(fallback, lower);
        throw new Error('Unknown theme token ' + name.value);
      }
      if (node.value === 'color-mix' || node.value === 'oklch') {
        const color = node.value === 'color-mix' ? mix(node, resolve) : new Color(parseValue.stringify(node));
        return lower ? serialize(color) : color.toString({ inGamut: false, precision: 14 });
      }
      return `${node.value}(${node.before}${resolve(node.nodes, lower)}${node.after})`;
    }).join('');
  }
  return value => resolve(parseValue(value).nodes);
}

const source = postcss.parse(await readFile(styleFile('themes/default/variables.css'), 'utf8'));
const bridge = postcss.parse(await readFile(styleFile('themes/shared/theme.css'), 'utf8'));
const common = new Map();
const palettes = { light: new Map(), dark: new Map() };
const themeColors = {
  background: ['#fafafa', '#111115'],
  foreground: ['#1f2329', '#f5f6fa'],
  surface: ['#ffffff', '#19191f'],
  'surface-secondary': ['#fafafa', '#15151a'],
  'surface-tertiary': ['#f1f3f5', '#24242b'],
  'surface-hover': ['#f5f7fa', '#262630'],
  'surface-foreground': ['var(--foreground)', 'var(--foreground)'],
  'surface-secondary-foreground': ['var(--foreground)', 'var(--foreground)'],
  'surface-tertiary-foreground': ['var(--foreground)', 'var(--foreground)'],
  'overlay-foreground': ['var(--foreground)', 'var(--foreground)'],
  'field-foreground': ['var(--foreground)', 'var(--foreground)'],
  'default-foreground': ['var(--foreground)', 'var(--foreground)'],
  default: ['#f1f3f5', '#282832'],
  'default-hover': ['#e9edf2', '#31313d'],
  muted: ['#5f6670', '#b8bec8'],
  separator: ['#ececee', '#303038'],
  accent: ['#2f6fed', '#2f6fed'],
  'accent-foreground': ['#ffffff', '#ffffff'],
  'accent-hover': ['#225dd0', '#245fda'],
  'accent-soft': ['#eef4ff', '#20325d'],
  'accent-soft-hover': ['#e1ebff', '#293f71'],
  'accent-soft-foreground': ['#2059c9', '#a1c5ff'],
  'success-soft-foreground': ['#146039', '#abf1c7'],
  'warning-soft-foreground': ['#754700', '#ffdc92'],
  focus: ['#2f6fed', '#8cb5ff'],
  link: ['var(--accent-soft-foreground)', 'var(--accent-soft-foreground)'],
};
// Desk extensions to the HeroUI theme. Keep text and fill tokens paired.
const deskColors = {
  'reception': ['#2f80ed', '#69a7ff'],
  'reception-soft': ['#e6f0ff', '#193364'],
  'reception-ink': ['#174d9e', '#b9d8ff'],
  'preparing': ['#f2a516', '#ffba38'],
  'preparing-soft': ['#fff0c9', '#45300e'],
  'preparing-ink': ['#754700', '#ffdc92'],
  'done': ['#22a861', '#49db8e'],
  'done-soft': ['#dff8e9', '#153e2b'],
  'done-ink': ['#146039', '#abf1c7'],
  'violet-soft': ['#f1e9ff', '#39265b'],
  'violet-ink': ['#6337a0', '#e2ccff'],
  'rose-soft': ['#ffe7f0', '#522440'],
  'rose-ink': ['#963359', '#ffc0db'],
  'positive': ['#12b76a', '#27d982'],
  'positive-hover': ['#0da85f', '#4de398'],
  'dark-ink': ['#101218', '#101218'],
  'white-ink': ['#ffffff', '#ffffff'],
  'whatsapp': ['#25d366', '#25d366'],
  'thread': ['var(--surface)', 'var(--surface)'],
  'incoming': ['#f1f3f5', '#2b2b31'],
  'outgoing': ['#e6f0ff', '#183365'],
  'note': ['#fff4c2', '#43330e'],
  'note-edge': ['#f5d76e', '#e3b840'],
  'inbox-selected': ['var(--accent-soft)', 'var(--accent-soft)'],
  'card-shadow': ['0 2px 5px rgba(31, 35, 41, 0.08)', '0 2px 6px rgba(0, 0, 0, 0.26)'],
  'receipt-read': ['#34b7f1', '#34b7f1'],
  'receipt-grey': ['#8a9099', '#aeb5c0'],
  'receipt-read-edge': ['#12749d', 'var(--desk-receipt-read)'],
  'receipt-grey-edge': ['#6e7680', 'var(--desk-receipt-grey)'],
  'avatar-purple': ['#8b6fd6', '#9b72f1'],
  'avatar-pink': ['#f2679b', '#ff73a8'],
  'avatar-green': ['#43a861', '#4dd77d'],
  'avatar-orange': ['#ff8a3d', '#ff9855'],
  'avatar-teal': ['#1fb3a5', '#24d4c1'],
  'avatar-blue': ['#3b82f6', '#4c8cff'],
  'avatar-yellow': ['#f5c242', '#ffd158'],
  'avatar-red': ['#e9505a', '#f55768'],
  'icon-purple': ['#794cc4', '#bf9bff'],
  'icon-pink': ['#c03975', '#ff91ba'],
  'icon-green': ['#17834c', '#49db8e'],
  'icon-orange': ['#b95516', '#ffa26b'],
  'icon-teal': ['#087e74', '#56e3d2'],
  'icon-blue': ['var(--accent)', '#83b4ff'],
  'icon-yellow': ['#986100', '#f7c452'],
  'icon-red': ['#c44152', '#ff8792'],
};
source.walkRules(rule => {
  // The optional vibrant palette is outside the default theme.
  if (rule.selector.includes('data-vibrant-palette')) return;
  const target = rule.selector.includes('[data-theme="dark"]') ? palettes.dark
    : rule.selector.includes('[data-theme="light"]') ? palettes.light : common;
  rule.walkDecls(decl => target.set(decl.prop, decl.value));
});
const theme = Object.fromEntries(Object.entries(palettes).map(([name, values]) => {
  const tokens = new Map([...common, ...values]);
  bridge.walkDecls(/^--color-/, decl => tokens.set(decl.prop, decl.value));
  const index = name === 'light' ? 0 : 1;
  for (const [key, colors] of Object.entries(themeColors)) tokens.set('--' + key, colors[index]);
  for (const [key, colors] of Object.entries(deskColors)) tokens.set('--desk-' + key, colors[index]);
  const resolve = resolver(tokens);
  return [name, { resolve, values: new Map(Array.from(tokens, ([key, value]) => [key, resolve(value)])) }];
}));
auditContrast(theme, serialize, process.argv.includes('--contrast'));

const web = new URL('web/', project);
const appFiles = (await readdir(web)).filter(file => /\.(?:html|js)$/.test(file));
const app = (await Promise.all([
  ...appFiles.map(file => readFile(new URL(file, web), 'utf8')),
  readFile(new URL('src/board.ts', project), 'utf8'),
])).join('\n');
const usedClasses = new Set(app.match(/[\w-]+/g));
// These variants are assembled by the chip and admin/shortage button factories.
for (const name of ['chip--default', 'chip--accent', 'chip--success', 'button--secondary', 'button--danger']) {
  usedClasses.add(name);
}
const isComponentClass = new RegExp('^(?:' + components.join('|') + ')(?:$|__|--)');
const pruneSelectors = parseSelector(selectors => {
  selectors.each(selector => {
    if (selector.nodes.some(node =>
      (node.type === 'class' && isComponentClass.test(node.value) && !usedClasses.has(node.value)) ||
      (node.type === 'pseudo' && [':has', '::view-transition'].includes(node.value)))) {
      selector.remove();
    }
  });
});

const input = [
  '@layer theme, base, components, utilities;',
  '@import "tailwindcss" source(none);',
  '@import "@heroui/styles/themes/shared/theme.css";',
  '@import "@heroui/styles/base" layer(base);',
  '@import "@heroui/styles/utilities";',
  '@import "@heroui/styles/variants";',
  ...components.map(name => `@import "@heroui/styles/components/${name}.css" layer(components);`),
  // Keep the default Tailwind scales used by the app's layout CSS.
  '@source inline("text-xs text-sm text-base text-lg text-xl text-2xl font-medium font-semibold");',
].join('\n');
const compiler = await compile(input, { base: fileURLToPath(project), onDependency() {} });
const css = postcss.parse(compiler.build([]));
css.walkRules(rule => {
  // Remove unused BEM slots and variants, plus parent queries used by React Aria.
  rule.selector = pruneSelectors.processSync(rule.selector);
  if (!rule.selector || !rule.nodes.length) rule.remove();
  else if (/^&:-webkit-autofill/.test(rule.selector) && rule.parent.selector === '.textarea') rule.remove();
});

// Tailwind's registered, non-inheriting properties need their original initial
// values on both engines. Its own fallback is gated behind a different browser test.
const reset = postcss.rule({ selector: ':where(*), :where(*)::before, :where(*)::after, :where(*)::backdrop' });
css.walkAtRules('property', rule => {
  const initial = rule.nodes.find(decl => decl.prop === 'initial-value');
  if (initial) reset.append({ prop: rule.params, value: initial.value });
  else reset.append({ prop: rule.params, value: 'initial' });
  rule.remove();
});
css.walkAtRules('layer', rule => {
  if (rule.params === 'properties' || (rule.params === 'utilities' && rule.nodes)) rule.remove();
});
css.prepend(postcss.atRule({ name: 'layer', params: 'properties', nodes: [reset] }));

const mixes = new Map();
css.walkDecls(decl => {
  if (decl.prop.startsWith('--color-') && theme.light.values.has(decl.prop)) {
    decl.remove();
    return;
  }
  if (decl.prop === 'view-transition-name' || decl.prop === '-webkit-overflow-scrolling' ||
      decl.prop === 'scrollbar-width' || decl.prop === 'scrollbar-color' ||
      decl.prop === 'scrollbar-gutter' || decl.prop === 'backdrop-filter' || decl.prop === '-webkit-backdrop-filter') {
    // These enhancements do not affect the native opaque overlay or default scrollbar.
    decl.remove();
    return;
  }
  if (decl.prop === 'text-wrap' && decl.value === 'wrap') {
    // Wrapping is already the default in the target browsers.
    decl.remove();
    return;
  }
  if (decl.prop === 'min-height' && decl.value === '1lh') decl.value = '1.5em';
  if (decl.prop === 'text-indent' && decl.value === '0' && decl.parent.selector === 'table') {
    decl.remove();
    return;
  }
  if (!/\b(?:color-mix|oklch)\(/i.test(decl.value)) return;
  if (decl.value === 'color-mix(in oklab, currentcolor 50%, transparent)') {
    // Tailwind's generic placeholder fallback. The app also styles its fields explicitly.
    decl.value = 'var(--field-placeholder)';
    return;
  }
  const value = decl.value;
  if (!mixes.has(value)) {
    const name = '--heroui-legacy-color-' + (mixes.size + 1);
    mixes.set(value, name);
    for (const palette of Object.values(theme)) palette.values.set(name, palette.resolve(value));
  }
  decl.value = 'var(' + mixes.get(value) + ')';
});
css.walkAtRules('supports', rule => {
  if (rule.params === '(color: color-mix(in lab, red, red))') rule.replaceWith(...rule.nodes);
});

const { code } = transform({
  filename: 'heroui.css',
  code: Buffer.from(css.toString()),
  targets: browserslistToTargets(browserslist()),
  drafts: { nesting: true },
});
const lowered = postcss.parse(code.toString());
const layout = await readFile(new URL('board.css', web), 'utf8');
const animationValues = [layout];
lowered.walkDecls(decl => {
  if (decl.prop.includes('animat')) animationValues.push(decl.value);
});
lowered.walkAtRules('keyframes', rule => {
  if (!animationValues.some(value => new RegExp('(?<![\\w-])' + rule.params + '(?![\\w-])').test(value))) rule.remove();
});

// Scope coarse Can I Use feature-family reports to these supported declarations.
// Intrinsic sizing here uses only fit-content and max-content. Both targets also
// support these text-decoration longhands. The monospace stack has legacy fallbacks.
const lintRule = 'stylelint-disable-next-line plugin/no-unsupported-browser-features';
function allow(node, reason) {
  const before = node.raws.before;
  node.before(postcss.comment({
    text: lintRule + ' -- ' + reason,
    raws: { before },
  }));
  node.raws.before = '\n' + before.slice(before.lastIndexOf('\n') + 1);
}
lowered.walkDecls(decl => {
  if (/^(?:fit|max)-content$/.test(decl.value)) {
    allow(decl, 'Both targets support this intrinsic sizing keyword.');
  } else if (/^text-decoration-(?:line|color|thickness)$/.test(decl.prop) ||
      (decl.prop === 'text-decoration' && decl.value === 'underline dotted')) {
    allow(decl, 'Both targets support this text decoration syntax.');
  } else if (decl.prop === 'font-family' && decl.value.includes('ui-monospace')) {
    allow(decl, 'The Tailwind stack includes legacy monospace fallbacks.');
  }
});
lowered.walkRules(rule => {
  if (/:autofill|:-webkit-autofill/.test(rule.selector)) {
    allow(rule, 'Firefox supports login autofill and Chrome 109 uses the prefixed selector.');
  }
});

function paletteRule(selector, name, depth) {
  const indentation = '  '.repeat(depth);
  const declarations = Array.from(theme[name].values, ([prop, value]) =>
    `${indentation}  ${prop}: ${value};`);
  return [indentation + selector + ' {', ...declarations, indentation + '}'].join('\n');
}

// Emit the resolved theme after the optimizer so it keeps the mix's original alpha.
const generated = [
  '/* Generated by npm run build:css from HeroUI v3.2.8 and Tailwind CSS v4. */',
  '/*! Tailwind CSS\n' + tailwindLicense.trim().replaceAll('\r\n', '\n') + '\n*/',
  lowered.toString().trimEnd(),
  '@layer theme {',
  paletteRule(':root, [data-theme="light"]', 'light', 1),
  paletteRule('[data-theme="dark"]', 'dark', 1),
  '  @media (prefers-color-scheme: dark) {',
  paletteRule(':root:not([data-theme])', 'dark', 2),
  '  }',
  '}',
  '',
].join('\n');
if (/\b(?:oklch|color-mix)\(|@property\b/i.test(generated)) throw new Error('Unlowered CSS in heroui.css');
lowered.walkRules(rule => {
  for (let parent = rule.parent; parent; parent = parent.parent) {
    if (parent.type === 'rule') throw new Error('Nested selector in generated CSS: ' + rule.selector);
  }
});
if (process.argv.includes('--check')) {
  if (generated !== (await readFile(output, 'utf8')).replaceAll('\r\n', '\n')) {
    throw new Error('web/heroui.css is out of date. Run npm run build:css.');
  }
} else {
  await writeFile(output, generated);
}
