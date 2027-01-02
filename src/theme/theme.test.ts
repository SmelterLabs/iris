import { describe, expect, it } from 'vitest';
import { agentColorOnLight, DARKEST_LIGHT_SURFACE, NAME_CONTRAST } from '../lib/agentColor';
import { AGENT_COLOR_PALETTE } from '../lib/settings/workspace';

interface NodeFsLike {
  readFileSync: (path: URL, encoding: 'utf8') => string;
}

async function readThemeFile(relativePath: string): Promise<string> {
  const fsModuleId = 'node:fs';
  const fs = (await import(/* @vite-ignore */ fsModuleId)) as NodeFsLike;
  return fs.readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '');
}

/** Every `.svelte` file under `src/lib`, as `[path, source]`. */
async function readComponentSources(): Promise<Array<[string, string]>> {
  const fsModuleId = 'node:fs';
  const fs = (await import(/* @vite-ignore */ fsModuleId)) as {
    readdirSync: (path: URL, options: { recursive: true }) => string[];
    readFileSync: (path: URL, encoding: 'utf8') => string;
  };
  const root = new URL('../lib/', import.meta.url);
  return fs
    .readdirSync(root, { recursive: true })
    .filter((name) => name.endsWith('.svelte'))
    .map((name) => [name, fs.readFileSync(new URL(name.replace(/\\/g, '/'), root), 'utf8')]);
}

interface Rgb {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** Custom properties of a theme file, by name. */
function parseTokens(css: string): Record<string, string> {
  const tokens: Record<string, string> = {};
  for (const match of stripCssComments(css).matchAll(/(--[\w-]+):\s*([^;]+);/g)) {
    tokens[match[1]] = match[2].trim();
  }
  return tokens;
}

/** `#rrggbb` or `rgb(r g b / a)`. */
function parseColor(value: string | undefined): Rgb {
  const hex = value?.match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return { r: n >> 16, g: (n >> 8) & 255, b: n & 255, a: 1 };
  }
  const rgb = value?.match(/^rgb\((\d+) (\d+) (\d+)(?: \/ ([\d.]+))?\)$/);
  if (!rgb) throw new Error(`Not a colour the test can read: ${value}`);
  return { r: Number(rgb[1]), g: Number(rgb[2]), b: Number(rgb[3]), a: rgb[4] === undefined ? 1 : Number(rgb[4]) };
}

/** `top` painted over an opaque `bottom`. */
function over(top: Rgb, bottom: Rgb): Rgb {
  const mix = (t: number, b: number) => t * top.a + b * (1 - top.a);
  return { r: mix(top.r, bottom.r), g: mix(top.g, bottom.g), b: mix(top.b, bottom.b), a: 1 };
}

function luminance({ r, g, b }: Rgb): number {
  const linear = (channel: number) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** WCAG contrast ratio of two opaque colours. */
function contrast(a: Rgb, b: Rgb): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

/** Both themes, each with every token it ends up with: Morning takes from Dusk what it leaves out. */
async function readThemes(): Promise<{ dusk: Record<string, string>; morning: Record<string, string> }> {
  const dusk = parseTokens(await readThemeFile('./dusk.css'));
  return { dusk, morning: { ...dusk, ...parseTokens(await readThemeFile('./morning.css')) } };
}

/** The page colour where the first glow of the canvas is strongest. */
function underGlow(tokens: Record<string, string>, glow: number, strength = 1): Rgb {
  const glows = [...tokens['--glass-ambient'].matchAll(/rgb\([^)]*\)/g)].map(([color]) => parseColor(color));
  return over({ ...glows[glow], a: glows[glow].a * strength }, parseColor(tokens['--bg']));
}

describe('Dusk to Morning Glass theme', () => {
  it('forbids literal color values inside glass.css', async () => {
    const glassCss = await readThemeFile('./glass.css');
    expect(glassCss.length).toBeGreaterThan(0);
    const stripped = stripCssComments(glassCss);
    const literalColors = stripped.match(/(#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\()/g) ?? [];
    expect(literalColors).toEqual([]);
  });

  it('defines all required Dusk to Morning Glass tokens in dusk.css', async () => {
    const duskCss = await readThemeFile('./dusk.css');
    const requiredTokens = [
      '--bg',
      '--glass-ambient',
      '--glass-panel',
      '--glass-panel-strong',
      '--glass-card',
      '--glass-card-hover',
      '--glass-pill',
      '--glass-pill-hover',
      '--glass-edge',
      '--glass-sheen',
      '--glass-hairline',
      '--glass-hairline-strong',
      '--glass-lift',
      '--glass-lift-near',
      '--glass-selected-edge',
      '--g-blur-pane',
      '--g-blur-pill',
      '--g-pane',
      '--g-pill-shadow',
      '--float-surface',
      '--float-alpha-glass',
      '--float-alpha-more-solid',
      '--float-backdrop-glass',
      '--float-sheen',
      '--float-border',
      '--float-highlight',
      '--float-shadow',
      '--float-scrim',
      '--float-scrim-blur',
      '--status-icon-warm',
      '--status-icon-cold',
      '--status-icon-bolt',
    ];

    for (const token of requiredTokens) {
      expect(duskCss).toContain(`${token}:`);
    }
  });

  it('gives every floating surface the shared glass style, defined once', async () => {
    const glassCss = stripCssComments(await readThemeFile('./glass.css'));
    const floatRule = glassCss.match(/\n\.iris-float \{([^}]*)\}/)?.[1] ?? '';
    expect(floatRule).toContain('var(--float-surface) var(--float-alpha)');
    expect(floatRule).toContain('backdrop-filter: var(--float-backdrop);');
    expect(floatRule).toContain('var(--float-sheen)');
    expect(floatRule).toContain('var(--float-border)');
    expect(floatRule).toContain('var(--float-shadow)');

    // Opaque without blur: by the setting, by system preference, and without support.
    const opaque = /--float-alpha: 100%;\s*--float-backdrop: none;/;
    expect(glassCss).toMatch(new RegExp(':root\\[data-menu-glass="solid"\\] \\{\\s*' + opaque.source));
    expect(glassCss).toContain(':root[data-menu-glass="more-solid"]');
    expect(glassCss).toMatch(
      /@media \(prefers-reduced-transparency: reduce\), \(prefers-contrast: more\), \(forced-colors: active\) \{\s*:root:root \{\s*--float-alpha: 100%;\s*--float-backdrop: none;/,
    );
    expect(glassCss).toMatch(
      /@supports not \(\(backdrop-filter: blur\(1px\)\) or \(-webkit-backdrop-filter: blur\(1px\)\)\) \{\s*:root:root \{\s*--float-alpha: 100%;\s*--float-backdrop: none;/,
    );

    // No blurred layer inside another: controls in a surface, and a dialog on its backdrop.
    expect(glassCss).toMatch(
      /\.iris-modal-backdrop \.iris-float \{\s*(?:-webkit-backdrop-filter: none;\s*)?backdrop-filter: none;/,
    );

    // Desktop modal scroll fallback stays inside @layer components with max-height: 100% so it
    // never overrides SearchDialog's max-h-full (under pt-[12vh]) or pickers' max-h-[80vh].
    expect(glassCss).toMatch(
      /@layer components \{\s*\.iris-modal-backdrop:not\(button\) > :is\(\[role='dialog'\], \[role='alertdialog'\]\) \{\s*max-height: 100%;/,
    );

    // Nothing but .iris-float and the modal backdrop reads the floating tokens.
    const components = await readComponentSources();
    for (const [file, source] of components) {
      expect(source, file).not.toMatch(/--float-(surface|alpha|backdrop|sheen|shadow|scrim)/);
    }
  });

  it('gives Morning a colour of its own for every colour of Dusk', async () => {
    const dusk = parseTokens(await readThemeFile('./dusk.css'));
    const morning = parseTokens(await readThemeFile('./morning.css'));
    const colours = Object.keys(dusk).filter((name) => /#[0-9a-f]{3,8}\b|rgb\(/i.test(dusk[name]));
    expect(colours.length).toBeGreaterThan(100);
    expect(colours.filter((name) => !morning[name])).toEqual([]);
    // Nothing but colours: the rest comes from dusk.css, for both themes.
    const added = Object.keys(morning).filter((name) => !dusk[name] && !name.startsWith('--color-'));
    expect(added).toEqual([]);
  });

  it('turns every Tailwind colour a component uses into its Morning counterpart', async () => {
    const morning = parseTokens(await readThemeFile('./morning.css'));
    const utility =
      /\b(?:text|bg|border|ring|from|to|via|fill|stroke|divide|outline|decoration)-(white|black|(?:slate|zinc|neutral|gray|stone|red|amber|yellow|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|pink|rose|orange|lime|fuchsia)-\d+)\b/g;
    // Text on a filled button, dark in both themes.
    const same = new Set(['zinc-950']);
    const missing: string[] = [];
    const sources = [...(await readComponentSources()), ['App.svelte', await readThemeFile('../App.svelte')]];
    for (const [file, source] of sources) {
      for (const [, colour] of source.matchAll(utility)) {
        if (!same.has(colour) && !morning[`--color-${colour}`]) missing.push(`${file}: ${colour}`);
      }
      // White text on a fill would turn dark; that role is --accent-on-fill.
      expect(source, file).not.toMatch(/\btext-(?:white|black)\b/);
    }
    expect(missing).toEqual([]);
  });

  it('keeps every Tailwind colour used for text readable on Morning', async () => {
    const css = stripCssComments(await readThemeFile('./morning.css'));
    const morning = parseTokens(css);
    const used = new Set<string>();
    for (const [, source] of await readComponentSources()) {
      for (const [, colour] of source.matchAll(/\btext-([a-z]+-\d+)\b/g)) used.add(colour);
    }
    // Text on a filled button.
    used.delete('zinc-950');
    expect(used.size).toBeGreaterThan(0);
    for (const colour of used) {
      const rule = css.match(new RegExp(`\\.text-${colour} \\{\\s*color: var\\((--[\\w-]+)\\)`))?.[1];
      const ink = parseColor(morning[rule ?? `--color-${colour}`]);
      expect(contrast(ink, parseColor(DARKEST_LIGHT_SURFACE)), `text-${colour}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('keeps text on a floating surface at WCAG AA over the hardest page behind it', async () => {
    for (const [theme, tokens] of Object.entries(await readThemes())) {
      const surface = parseColor(tokens['--float-surface']);
      const brightness = Number(tokens['--float-backdrop-brightness']);
      const scrim = parseColor(tokens['--float-scrim']);
      expect(tokens['--float-backdrop-glass']).toContain('brightness(var(--float-backdrop-brightness))');
      // A blur this wide turns body text behind the surface into soft colour.
      expect(Number(tokens['--float-backdrop-glass'].match(/blur\((\d+)px\)/)?.[1])).toBeGreaterThanOrEqual(20);

      // Light text is hardest to read over a white page, dark text over a black one.
      const channel = theme === 'dusk' ? 255 : 0;
      const page: Rgb = { r: channel, g: channel, b: channel, a: 1 };
      // What a popup sees: the page, darkened by its own backdrop filter.
      const behindPopup: Rgb = { r: channel * brightness, g: channel * brightness, b: channel * brightness, a: 1 };
      // What a dialog sees: the page under the modal backdrop (the dialog adds no filter).
      const behindDialog = over(scrim, page);

      const fills: Record<string, Rgb | null> = {
        plain: null,
        hovered: parseColor(tokens['--glass-wash-hover']),
        selected: parseColor(tokens['--glass-selected']),
      };
      const inks: Record<string, string[]> = {
        plain: ['--text', '--ink', '--text-muted', '--float-text-dim', '--accent-ink', '--ok-ink', '--warn-ink', '--err-ink', '--info-ink'],
        // On these rows glass.css raises the quietest text to --text-muted.
        hovered: ['--text', '--ink', '--text-muted'],
        selected: ['--text', '--ink', '--text-muted'],
      };

      for (const level of ['--float-alpha-glass', '--float-alpha-more-solid']) {
        const alpha = Number(tokens[level].replace('%', '')) / 100;
        expect(alpha, level).toBeGreaterThanOrEqual(0.8);
        for (const [where, backdrop] of Object.entries({ popup: behindPopup, dialog: behindDialog })) {
          const plain = over({ ...surface, a: alpha }, backdrop);
          // The hardest point: in Dusk the top edge under the sheen, in Morning the part without it.
          const top = theme === 'dusk' ? over(parseColor(tokens['--float-sheen-top']), plain) : plain;
          for (const [state, fill] of Object.entries(fills)) {
            const background = fill ? over(fill, top) : top;
            for (const ink of inks[state]) {
              const ratio = contrast(parseColor(tokens[ink]), background);
              expect(ratio, `${theme}: ${ink} on a ${state} ${where} at ${level}`).toBeGreaterThanOrEqual(4.5);
            }
          }
        }
      }
    }
  });

  it('keeps every text colour of Morning at WCAG AA on the glass, selected rows and tints included', async () => {
    const { morning: tokens } = await readThemes();
    const at = (...layers: string[]) => (page: Rgb) =>
      layers.reduce((below, layer) => over(parseColor(tokens[layer]), below), page);
    const plain = ['--text', '--ink', '--text-muted', '--text-dim', '--accent-ink', '--ok-ink', '--warn-ink', '--err-ink', '--info-ink', '--ok', '--warn', '--err', '--info'];
    const code = ['--text', '--hljs-comment', '--hljs-keyword', '--hljs-string', '--hljs-number', '--hljs-title', '--hljs-attr', '--hljs-deletion'];
    const surfaces: Array<[string, (page: Rgb) => Rgb, string[]]> = [
      ['the page', at(), plain],
      ['a pane', at('--glass-panel'), plain],
      ['a hovered row', at('--glass-panel', '--glass-wash-hover'), plain],
      ['a pressed row', at('--glass-panel', '--glass-wash-active'), plain],
      ['a selected row', at('--glass-panel', '--glass-selected'), plain],
      ['your message', at('--glass-card-user'), ['--text', '--ink', '--text-muted', '--accent-ink']],
      ['a reply', at('--glass-card'), plain],
      ['a code block', at('--glass-card', '--glass-code-bg'), code],
      ['marked words in a document', at('--glass-panel', '--accent-selection'), ['--text', '--ink', '--text-muted', '--accent-ink']],
      ['marked words in code', at('--glass-panel', '--glass-code-bg', '--accent-selection'), code],
      ['an added line', at('--glass-panel', '--glass-code-bg', '--ok-soft'), ['--text', '--text-muted', '--ok-ink']],
      ['a removed line', at('--glass-panel', '--glass-code-bg', '--err-soft'), ['--text', '--text-muted', '--err-ink']],
      ['a comment', at('--glass-option-bg'), ['--text', '--ink', '--text-dim', '--accent-ink']],
      ['the ok tint', at('--glass-panel', '--ok-soft'), ['--ok-ink', '--ink']],
      ['the warning tint', at('--glass-panel', '--warn-soft'), ['--warn-ink', '--ink']],
      ['the error tint', at('--glass-panel', '--err-soft'), ['--err-ink', '--ink']],
      ['the info tint', at('--glass-panel', '--info-soft'), ['--info-ink', '--ink']],
      ['the accent tint', at('--glass-panel', '--accent-soft'), ['--accent-ink', '--ink']],
      ...['gemini', 'claude', 'openai', 'grok', 'accent'].map(
        (id): [string, (page: Rgb) => Rgb, string[]] => [`the ${id} tint`, at(`--model-tint-${id}-bg`), [`--model-tint-${id}-ink`]],
      ),
      ['a filled button', at('--accent'), ['--accent-on-fill']],
      ['a hovered filled button', at('--accent-hover'), ['--accent-on-fill']],
      ['a filled warning button', at('--warn'), ['--accent-on-fill']],
    ];
    // Where the violet glow and the blue glow of the canvas are strongest.
    for (const page of [underGlow(tokens, 0), underGlow(tokens, 1)]) {
      for (const [name, surface, inks] of surfaces) {
        for (const ink of inks) {
          expect(contrast(parseColor(tokens[ink]), surface(page)), `${ink} on ${name}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it('keeps the waiting list readable in both themes, over a chat and on the opening screen', async () => {
    const row = (await readComponentSources()).find(([file]) => file.endsWith('WaitingRow.svelte'))![1];
    // A faded button or symbol is not what is measured below.
    expect(row).toContain("BUTTON = 'iris-btn-plain-off ");
    expect(row).not.toMatch(/disabled:opacity|opacity-(?!75\b)\d/);
    const off = stripCssComments(await readThemeFile('./glass.css')).match(/\.iris-btn-plain-off:disabled \{([^}]*)\}/)?.[1];
    expect(off).toContain('background: var(--glass-wash);');
    expect(off).toContain('color: var(--text-muted);');

    for (const [theme, tokens] of Object.entries(await readThemes())) {
      const color = (name: string) => parseColor(tokens[name]);
      const channel = theme === 'dusk' ? 255 * Number(tokens['--float-backdrop-brightness']) : 0;
      const popup = over(
        { ...color('--float-surface'), a: parseFloat(tokens['--float-alpha-glass']) / 100 },
        { r: channel, g: channel, b: channel, a: 1 },
      );
      // The first glow peaks in the corner of the window; below the top bar and the chat header
      // nine tenths of it are left at most.
      const surfaces: Record<string, Rgb> = {
        'the opening screen (first glow)': over(color('--glass-card'), underGlow(tokens, 0, 0.9)),
        'the opening screen (second glow)': over(color('--glass-card'), underGlow(tokens, 1)),
        'the list over a chat': theme === 'dusk' ? over(color('--float-sheen-top'), popup) : popup,
      };
      for (const [where, surface] of Object.entries(surfaces)) {
        const pairs: Array<[string, Rgb, Rgb, number]> = [
          ...['--text', '--ink', '--text-muted', '--err-ink'].map((ink): [string, Rgb, Rgb, number] => [ink, color(ink), surface, 4.5]),
          ['the deadline', color('--warn-ink'), surface, 4.5],
          ['a command', color('--ink'), over(color('--glass-code-bg'), surface), 4.5],
          ['the lines left to read', color('--warn-ink'), over(color('--glass-code-bg'), surface), 4.5],
          ['Deny', color('--err-ink'), over(color('--err-soft'), surface), 4.5],
          ['Open chat', color('--text'), over(color('--glass-pill'), surface), 4.5],
          ['Approve Once', color('--ask-on-fill'), color('--ask'), 4.5],
          ['a switched-off button', color('--text-muted'), over(color('--glass-wash'), surface), 4.5],
          // Symbols need 3:1 (WCAG 1.4.11).
          ['the amber diamond', color('--warn'), surface, 3],
          ['the diamond of a settled request', over({ ...color('--warn'), a: 0.75 }, surface), surface, 3],
          ['the failed cross', color('--err'), surface, 3],
        ];
        for (const [name, ink, below, least] of pairs) {
          expect(contrast(ink, below), `${theme}: ${name} on ${where}`).toBeGreaterThanOrEqual(least);
        }
      }
    }
  });

  it('keeps the approval card and the question card readable in both themes', async () => {
    for (const [theme, tokens] of Object.entries(await readThemes())) {
      const color = (name: string) => parseColor(tokens[name]);
      const sheet = color('--glass-option-bg');
      const top = over(color('--ask-soft'), sheet);
      const pairs: Array<[string, Rgb, Rgb]> = [
        ...['--ink', '--ask-ink', '--text-muted', '--err-ink'].map(
          (ink): [string, Rgb, Rgb] => [ink, color(ink), top],
        ),
        // The quiet lines stand under the command, where a third of the colour is gone.
        ['--text-dim', color('--text-dim'), over({ ...color('--ask-soft'), a: color('--ask-soft').a * 0.67 }, sheet)],
        ['a label on the edge', color('--ask-ink'), sheet],
        ['a choice', color('--ask-ink'), over(color('--ask-soft'), top)],
        ['the filled button', color('--ask-on-fill'), color('--ask')],
      ];
      for (const [name, ink, below] of pairs) {
        expect(contrast(ink, below), `${theme}: ${name}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('keeps a pinned document that is gone, and the Pin button, at WCAG AA in both themes', async () => {
    for (const [theme, tokens] of Object.entries(await readThemes())) {
      const cases: Array<[string, string[]]> = [
        ['--warn-ink', ['--glass-panel', '--glass-card']],
        ['--warn-ink', ['--glass-panel', '--glass-card', '--glass-wash-hover']],
        ['--text-muted', ['--glass-panel', '--glass-card']],
        ['--text', ['--glass-panel', '--glass-pill']],
        ['--accent-ink', ['--glass-panel', '--accent-soft']],
      ];
      for (const page of [underGlow(tokens, 0), underGlow(tokens, 1)]) {
        for (const [ink, layers] of cases) {
          const surface = layers.reduce((below, layer) => over(parseColor(tokens[layer]), below), page);
          expect(contrast(parseColor(tokens[ink]), surface), `${theme}: ${ink} on ${layers.join(' + ')}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it('keeps the message that waits above the message box readable in both themes', async () => {
    const row = await readThemeFile('../lib/components/HeldMessageRow.svelte');
    for (const name of ['iris-tint-warn', 'iris-card-subtle', 'iris-btn-warn-solid', 'iris-wash-hover', 'iris-accent-ink', 'iris-muted']) {
      expect(row).toContain(name);
    }
    for (const [theme, tokens] of Object.entries(await readThemes())) {
      const states: Array<[string, string[], string[]]> = [
        ['waiting', ['--glass-wash'], ['--accent-ink', '--ink', '--text-muted']],
        ['its button under the pointer', ['--glass-wash', '--glass-wash-hover'], ['--ink']],
        ['asking', ['--warn-soft'], ['--accent-ink', '--ink', '--warn-ink', '--text-muted']],
        ['its button under the pointer, asking', ['--warn-soft', '--glass-wash-hover'], ['--ink']],
        ['Send now', ['--warn'], ['--accent-on-fill']],
      ];
      for (const page of [parseColor(tokens['--bg']), underGlow(tokens, 0), underGlow(tokens, 1)]) {
        for (const [name, layers, inks] of states) {
          const surface = layers.reduce((below, layer) => over(parseColor(tokens[layer]), below), page);
          for (const ink of inks) {
            expect(contrast(parseColor(tokens[ink]), surface), `${theme}: ${ink}, ${name}`).toBeGreaterThanOrEqual(4.5);
          }
        }
      }
    }
  });

  it('keeps agent names readable in Morning, whatever colour an agent has', async () => {
    const { morning: tokens } = await readThemes();
    const row = [underGlow(tokens, 0), underGlow(tokens, 1)].map((page) =>
      over(parseColor(tokens['--glass-selected']), over(parseColor(tokens['--glass-panel']), page)),
    );
    // The surface names are darkened for is no lighter than the darkest row they sit on.
    const darkest = Math.min(...row.map(luminance));
    expect(luminance(parseColor(DARKEST_LIGHT_SURFACE))).toBeLessThanOrEqual(darkest);
    const picked = AGENT_COLOR_PALETTE.map((color) => color.value);
    for (const color of [...picked, '#ffffff', '#ffff00', '#00ff00', '#7c8cff', '#34d399', '#f59e0b']) {
      const name = parseColor(agentColorOnLight(color));
      for (const surface of row) expect(contrast(name, surface), color).toBeGreaterThanOrEqual(NAME_CONTRAST);
      // The chat header writes the name on a wash of the agent's own colour (24 is 14%).
      const chip = over({ ...parseColor(color), a: 0x24 / 255 }, over(parseColor(tokens['--glass-panel']), underGlow(tokens, 0)));
      expect(contrast(name, chip), `${color} on its chip`).toBeGreaterThanOrEqual(NAME_CONTRAST);
    }
  });

  it('draws Inter with its ordinary letters and the slashed zero in IBM Plex Mono alone', async () => {
    const faces = [...stripCssComments(await readThemeFile('./fonts.css')).matchAll(/@font-face\s*{([^}]*)}/g)];
    for (const [, body] of faces) {
      if (body.includes('"IBM Plex Mono"')) expect(body).toContain('font-feature-settings: "ss03";');
      else expect(body).not.toContain('font-feature-settings');
    }
    for (const file of ['./glass.css', '../app.css', './dusk.css', './morning.css']) {
      expect(stripCssComments(await readThemeFile(file)), file).not.toContain('font-feature-settings');
    }
  });

  it('anchors the dual-light ambient canvas with background-attachment: fixed', async () => {
    const glassCss = await readThemeFile('./glass.css');
    expect(glassCss).toContain('background: var(--glass-ambient), var(--bg);');
    expect(glassCss).toContain('background-attachment: fixed;');
  });

  it('declares -webkit-backdrop-filter before backdrop-filter so production CSS keeps standard blur', async () => {
    const glassCss = await readThemeFile('./glass.css');
    const reversed = /(?<!-webkit-)backdrop-filter\s*:[^;]+;\s*-webkit-backdrop-filter\s*:/g;
    expect(glassCss.match(reversed) ?? []).toEqual([]);
  });

  it('brings the first font of each stack along, with files that exist', async () => {
    const appCss = await readThemeFile('../app.css');
    expect(appCss).toContain('@import "./theme/fonts.css";');
    const faces = [...stripCssComments(await readThemeFile('./fonts.css')).matchAll(/@font-face\s*{([^}]*)}/g)].map(
      ([, body]) => ({
        family: body.match(/font-family:\s*("[^"]+")/)?.[1],
        style: body.match(/font-style:\s*(\w+)/)?.[1],
        file: body.match(/url\("([^"]+)"\)/)?.[1] ?? '',
      }),
    );
    const tokens = parseTokens(await readThemeFile('./dusk.css'));
    for (const token of ['--font-ui', '--font-mono']) {
      const first = tokens[token].split(',')[0];
      const own = faces.filter((face) => face.family === first);
      expect(new Set(own.map((face) => face.style)), `${token}: ${first}`).toEqual(new Set(['normal', 'italic']));
    }
    for (const { file } of faces) expect((await readThemeFile(file)).slice(0, 4), file).toBe('wOF2');
    const page = await readThemeFile('../../index.html');
    expect(page).toMatch(/rel="preload" href="\/src\/assets\/fonts\/InterVariable\.woff2"[^>]*crossorigin/);
  });

  it('ships the font licences in the web files and the installer', async () => {
    for (const name of ['Inter', 'IBM-Plex-Mono']) {
      const licence = await readThemeFile(`../../public/licenses/${name}-LICENSE.txt`);
      expect(licence).toMatch(/^Copyright/);
      expect(licence).toContain('SIL OPEN FONT LICENSE');
    }
    const config = JSON.parse(await readThemeFile('../../src-tauri/tauri.conf.json'));
    expect(config.bundle.resources).toMatchObject({ '../public/licenses/': 'licenses/' });
  });

  it('uses no code font with ligatures, which draw === as three lines', async () => {
    const { '--font-mono': mono } = parseTokens(await readThemeFile('./dusk.css'));
    expect(mono).not.toMatch(/Cascadia Code|JetBrains|Fira Code/);
  });

  it('imports both themes and glass.css from app.css', async () => {
    const appCss = await readThemeFile('../app.css');
    expect(appCss).toContain('@import "./theme/dusk.css";');
    expect(appCss).toContain('@import "./theme/morning.css";');
    expect(appCss).toContain('@import "./theme/glass.css";');
  });
});
