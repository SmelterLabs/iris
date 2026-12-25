/**
 * An agent's own colour, readable in both themes.
 *
 * Users pick agent colours that glow on the dark theme; as text on Morning's pale glass most
 * of them are too faint. An element that shows an agent's colour gets both forms from here
 * and takes `.iris-agent-dot` or `.iris-agent-name` (`theme/glass.css`), which use the colour
 * as it was chosen in Dusk and the darker form in Morning.
 */

type Rgb = [number, number, number];

/**
 * The darkest surface of Morning that carries an agent's name: a selected row where the
 * glow is strongest. `theme.test.ts` holds it against the theme's own values.
 */
export const DARKEST_LIGHT_SURFACE = '#d3cff6';

/** The least contrast of a name on that surface (WCAG AA for text). */
export const NAME_CONTRAST = 4.5;

function parseHex(value: string): Rgb | null {
  const hex = /^#([0-9a-f]{6})$/i.exec(value.trim())?.[1];
  if (!hex) return null;
  const n = parseInt(hex, 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((channel) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const SURFACE_LUMINANCE = luminance(parseHex(DARKEST_LIGHT_SURFACE) as Rgb);

/** `color` in its own hue, darkened no further than a name on Morning needs. */
export function agentColorOnLight(color: string): string {
  const rgb = parseHex(color);
  if (!rgb) return color;
  for (let step = 100; step > 0; step -= 1) {
    const darker = rgb.map((channel) => Math.round((channel * step) / 100)) as Rgb;
    if ((SURFACE_LUMINANCE + 0.05) / (luminance(darker) + 0.05) >= NAME_CONTRAST) {
      return `#${darker.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
    }
  }
  return '#000000';
}

/** Both forms of an agent's colour as CSS custom properties, for the element's `style`. */
export function agentColorStyle(color: string): string {
  return `--agent-color:${color};--agent-color-on-light:${agentColorOnLight(color)}`;
}
