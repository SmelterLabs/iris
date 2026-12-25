import { describe, expect, it } from 'vitest';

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

    // Nothing but .iris-float and the modal backdrop reads the floating tokens.
    const components = await readComponentSources();
    for (const [file, source] of components) {
      expect(source, file).not.toMatch(/--float-(surface|alpha|backdrop|sheen|shadow|scrim)/);
    }
  });

  it('keeps text on a floating surface at WCAG AA over a white page behind it', async () => {
    const tokens = parseTokens(await readThemeFile('./dusk.css'));
    const surface = parseColor(tokens['--float-surface']);
    const sheen = parseColor(tokens['--float-sheen-top']);
    const brightness = Number(tokens['--float-backdrop-brightness']);
    const scrim = parseColor(tokens['--float-scrim']);
    expect(tokens['--float-backdrop-glass']).toContain('brightness(var(--float-backdrop-brightness))');
    expect(tokens['--float-backdrop-glass']).toMatch(/blur\((\d+)px\)/);
    // A blur this wide turns body text behind the surface into soft colour.
    expect(Number(tokens['--float-backdrop-glass'].match(/blur\((\d+)px\)/)?.[1])).toBeGreaterThanOrEqual(20);

    const white: Rgb = { r: 255, g: 255, b: 255, a: 1 };
    // What a popup sees: the page, darkened by its own backdrop filter.
    const behindPopup: Rgb = { r: 255 * brightness, g: 255 * brightness, b: 255 * brightness, a: 1 };
    // What a dialog sees: the page under the modal backdrop (the dialog adds no filter).
    const behindDialog = over(scrim, white);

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
        // The lightest point of the surface: its top edge, under the sheen.
        const top = over(sheen, over({ ...surface, a: alpha }, backdrop));
        for (const [state, fill] of Object.entries(fills)) {
          const background = fill ? over(fill, top) : top;
          for (const ink of inks[state]) {
            const ratio = contrast(parseColor(tokens[ink]), background);
            expect(ratio, `${ink} on a ${state} ${where} at ${level}`).toBeGreaterThanOrEqual(4.5);
          }
        }
      }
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
    expect(config.bundle.resources).toEqual({ '../public/licenses/': 'licenses/' });
  });

  it('uses no code font with ligatures, which draw === as three lines', async () => {
    const { '--font-mono': mono } = parseTokens(await readThemeFile('./dusk.css'));
    expect(mono).not.toMatch(/Cascadia Code|JetBrains|Fira Code/);
  });

  it('imports dusk.css and glass.css from app.css', async () => {
    const appCss = await readThemeFile('../app.css');
    expect(appCss).toContain('@import "./theme/dusk.css";');
    expect(appCss).toContain('@import "./theme/glass.css";');
  });
});
