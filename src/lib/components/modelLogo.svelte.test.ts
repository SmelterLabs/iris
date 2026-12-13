// @vitest-environment jsdom
/**
 * The borderless model logo, mounted for real: which logo and tint it draws, its size, and
 * the working state that starts and stops the orbiting halo.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';
import ModelLogo from './ModelLogo.svelte';
import source from './ModelLogo.svelte?raw';

const mounted: Array<Record<string, unknown>> = [];

function render(props: Record<string, unknown>): HTMLElement {
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(ModelLogo as never, { target, props } as never));
  flushSync();
  return target.querySelector('.iris-model-logo') as HTMLElement;
}

/** The declarations of one rule of the component's stylesheet. */
function rule(source: string, selector: string): string {
  const css = source.slice(source.indexOf('<style>'));
  const start = css.indexOf(`${selector} {`);
  expect([selector, start >= 0]).toEqual([selector, true]);
  return css.slice(start, css.indexOf('}', start));
}

afterEach(() => {
  for (const component of mounted.splice(0)) unmount(component);
  document.body.innerHTML = '';
});

describe('ModelLogo', () => {
  it('draws the logo and the tint of the model family', () => {
    const rows: Array<[string, string, string, string]> = [
      ['gemini-4-neon', 'gemini', 'gemini', 'Google'],
      ['claude-opus-5-5', 'claude', 'claude', 'Anthropic'],
      ['openai/gpt-6.2-sol', 'openai', 'openai', 'OpenAI'],
      ['grok-4.7', 'grok', 'grok', 'xAI'],
      ['deepseek-v4-pro', 'deepseek', 'accent', 'DeepSeek'],
    ];
    for (const [model, icon, tint, labName] of rows) {
      const logo = render({ model });
      const svg = logo.querySelector('svg')!;
      expect([model, logo.dataset.modelLogo, logo.dataset.modelTint]).toEqual([model, icon, tint]);
      expect([model, svg.getAttribute('data-lab-icon'), svg.getAttribute('aria-label')]).toEqual([
        model,
        icon,
        labName,
      ]);
      expect(logo.style.getPropertyValue('--model-tint-halo')).toBe(`var(--model-tint-${tint}-halo)`);
      expect(logo.style.getPropertyValue('--model-tint-glow')).toBe(`var(--model-tint-${tint}-glow)`);
    }
  });

  it('draws the neutral icon in the accent tint for an unknown or missing model', () => {
    for (const model of ['big-pickle', '', null, undefined]) {
      const logo = render({ model });
      expect([model, logo.dataset.modelLogo, logo.dataset.modelTint]).toEqual([model, 'generic', 'accent']);
      expect(logo.querySelector('svg')!.getAttribute('aria-hidden')).toBe('true');
    }
  });

  it('sits on its parent surface with no background of its own', () => {
    const logo = render({ model: 'claude-opus-5-5', working: true });
    // Nothing inline paints behind the logo, and it holds the drawing alone: no disc element.
    expect(logo.style.background).toBe('');
    expect(logo.style.backgroundColor).toBe('');
    expect(['', 'transparent', 'rgba(0, 0, 0, 0)']).toContain(getComputedStyle(logo).backgroundColor);
    expect([...logo.children].map((child) => child.tagName.toLowerCase())).toEqual(['svg']);

    const base = rule(source, '.iris-model-logo');
    expect(base).toMatch(/background:\s*transparent;/);
    expect(base).not.toMatch(/border(?!-radius)|box-shadow/);
  });

  it('is a plain inline box around an inline image when it sits in a line of text', () => {
    const inText = render({ model: 'claude-opus-5-5', size: 15, ring: false, working: true });
    expect(inText.classList.contains('iris-model-logo-inline')).toBe(true);
    expect(inText.classList.contains('iris-model-logo-ring')).toBe(false);
    // No halo without the ring, whatever the work.
    expect(inText.dataset.working).toBe('false');
    expect([...inText.children].map((child) => child.tagName.toLowerCase())).toEqual(['svg']);
    // With the ring it is the centring box it always was.
    expect(render({ model: 'claude-opus-5-5' }).classList.contains('iris-model-logo-inline')).toBe(false);
    expect(rule(source, '.iris-model-logo')).toMatch(/display:\s*inline-flex;/);

    // A flex or block box inside a sentence makes a webview break the copied line around it.
    const inline = rule(source, '.iris-model-logo-inline');
    expect(inline).toMatch(/display:\s*inline;/);
    expect(inline).not.toMatch(/flex|block/);
    const drawing = rule(source, '.iris-model-logo-inline :global(.iris-lab-icon)');
    expect(drawing).toMatch(/display:\s*inline-block;/);
    // The size is the drawing's, since an inline box has none of its own.
    expect(rule(source, '.iris-model-logo :global(.iris-lab-icon)')).toMatch(/width:\s*var\(--model-logo-size\);/);
  });

  it('takes its size in pixels, 19 by default, and keeps room for the halo', () => {
    expect(render({ model: 'gemini-4-neon' }).style.getPropertyValue('--model-logo-size')).toBe('19px');
    const compact = render({ model: 'gemini-4-neon', size: 16 });
    expect(compact.style.getPropertyValue('--model-logo-size')).toBe('16px');
    expect(compact.classList.contains('iris-model-logo-ring')).toBe(true);

    expect(rule(source, '.iris-model-logo :global(.iris-lab-icon)')).toMatch(
      /width:\s*var\(--model-logo-size\);\s*height:\s*var\(--model-logo-size\);/,
    );
    expect(rule(source, '.iris-model-logo-ring')).toMatch(/width:\s*calc\(var\(--model-logo-size\) \* 1\.58\);/);
  });

  it('orbits only while working', () => {
    const idle = render({ model: 'claude-opus-5-5' });
    expect(idle.dataset.working).toBe('false');
    expect(idle.classList.contains('iris-model-logo-working')).toBe(false);

    const busy = render({ model: 'claude-opus-5-5', working: true });
    expect(busy.dataset.working).toBe('true');
    expect(busy.classList.contains('iris-model-logo-working')).toBe(true);
  });

  it('stops the orbit when the work ends', () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    const props = $state({ model: 'grok-4.7', working: true });
    mounted.push(mount(ModelLogo as never, { target, props } as never));
    flushSync();
    const logo = target.querySelector('.iris-model-logo') as HTMLElement;
    expect(logo.dataset.working).toBe('true');
    props.working = false;
    flushSync();
    expect(logo.dataset.working).toBe('false');
    expect(logo.classList.contains('iris-model-logo-working')).toBe(false);
  });

  it('shows no halo without the ring, whatever the state', () => {
    const logo = render({ model: 'gemini-4-neon', ring: false, working: true });
    expect(logo.classList.contains('iris-model-logo-ring')).toBe(false);
    expect(logo.dataset.working).toBe('false');
  });

  it('animates with CSS alone and holds still under reduced motion', () => {
    const script = source.slice(0, source.indexOf('</script>'));
    expect(script).not.toMatch(/setInterval|setTimeout|requestAnimationFrame|\$effect/);
    expect(rule(source, '.iris-model-logo-working::before')).toMatch(/conic-gradient\(/);
    expect(rule(source, '.iris-model-logo-working::before')).toContain('var(--model-tint-halo)');
    expect(rule(source, '.iris-model-logo-working::after')).toContain('var(--model-tint-glow)');
    const reduced = source.slice(source.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reduced).toMatch(/\.iris-model-logo-working::before,\s*\.iris-model-logo-working::after \{\s*animation: none;/);
  });

  it('colours a logo that has no colour of its own from the tint, and leaves the others', () => {
    expect(render({ model: 'gpt-6.2-sol' }).classList.contains('iris-model-logo-ink')).toBe(true);
    expect(render({ model: 'grok-4.7' }).classList.contains('iris-model-logo-ink')).toBe(true);
    expect(render({ model: 'claude-opus-5-5' }).classList.contains('iris-model-logo-ink')).toBe(false);
    expect(render({ model: 'gemini-4-neon' }).classList.contains('iris-model-logo-ink')).toBe(false);
  });

  it('is decorative when the name is written beside it, and takes another label when given one', () => {
    const decorative = render({ model: 'claude-opus-5-5', decorative: true }).querySelector('svg')!;
    expect(decorative.getAttribute('aria-hidden')).toBe('true');
    const labelled = render({ model: 'claude-opus-5-5', label: 'Opus 5.5' }).querySelector('svg')!;
    expect(labelled.getAttribute('aria-label')).toBe('Opus 5.5');
  });
});
