/**
 * Guards the rule that a model is only ever shown through `ModelLabel.svelte`.
 *
 * This reads the source of every component and fails when markup prints a model id
 * directly, or puts one into text read by assistive technology, instead of going through
 * the shared label or the helpers of `modelDisplay.ts`. It is a source check, so it also
 * covers components that have no mounted test.
 */
import { describe, expect, it } from 'vitest';

const SOURCES = import.meta.glob('../**/*.svelte', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

/** The components that are allowed to turn a model id into text. */
const EXEMPT = ['/lib/components/ModelLabel.svelte', '/lib/components/LabIcon.svelte'];

/** Expressions that hold a raw model id somewhere in the app. */
const RAW_MODEL = /\b(modelId|servedModel|currentModel)\b|\.model\b(?!\.)|\bmodelOptions\??\.model\b/;
/** The only ways to turn one into readable text. */
const THROUGH_DISPLAY = /\b(modelDisplayName|modelAccessibleName|modelTooltip|describeModel)\(/;
/** Attributes whose value is read or shown to the user. */
const TEXT_ATTRIBUTES = new Set(['title', 'aria-label', 'placeholder', 'alt', 'aria-description']);

function markupOf(source: string): string {
  return source
    .replace(/<script[\s\S]*?<\/script>/g, '')
    .replace(/<style[\s\S]*?<\/style>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '');
}

/** The expression starting at an opening brace, with nested braces balanced. */
function expressionAt(markup: string, open: number): string {
  let depth = 0;
  for (let i = open; i < markup.length; i += 1) {
    if (markup[i] === '{') depth += 1;
    else if (markup[i] === '}') {
      depth -= 1;
      if (depth === 0) return markup.slice(open + 1, i);
    }
  }
  return markup.slice(open + 1);
}

interface Finding {
  where: string;
  expression: string;
}

/** `cond ? 'text' : 'text'`: the model only decides between two fixed strings. */
const FIXED_TEXT_CHOICE = /^[^?]+\?\s*(['"])[^'"`$]*\1\s*:\s*(['"])[^'"`$]*\2\s*$/;

function findRawModelText(markup: string): Finding[] {
  const findings: Finding[] = [];
  // Walk the markup once, so it is known whether an expression sits inside a tag (an
  // attribute or a `{shorthand}` prop) or between tags (text the user reads).
  let inTag = false;
  for (let i = 0; i < markup.length; i += 1) {
    const char = markup[i];
    if (char === '<' && /[A-Za-z/]/.test(markup[i + 1] ?? '')) inTag = true;
    else if (char === '>') inTag = false;
    if (char !== '{') continue;

    const expression = expressionAt(markup, i);
    const start = i;
    i += expression.length + 1;
    // Block tags ({#each}, {:else if}, {/if}) and {@const}/{@render} print nothing.
    if (/^[#:/@]/.test(expression.trimStart())) continue;
    if (!RAW_MODEL.test(expression) || THROUGH_DISPLAY.test(expression)) continue;
    if (FIXED_TEXT_CHOICE.test(expression.trim())) continue;

    if (!inTag) {
      findings.push({ where: 'text', expression: expression.trim() });
      continue;
    }
    const before = markup.slice(Math.max(0, start - 200), start);
    // `name={expr}` is a prop or attribute value; `name="text {expr}` is inside a quoted one.
    // Anything else in a tag is a `{shorthand}` prop, which passes the id on and shows nothing.
    const attribute = (/([\w:-]+)=$/.exec(before) ?? /([\w:-]+)="[^"]*$/.exec(before))?.[1];
    if (attribute && TEXT_ATTRIBUTES.has(attribute)) {
      findings.push({ where: attribute, expression: expression.trim() });
    }
  }
  return findings;
}

describe('where models are displayed', () => {
  const components = Object.entries(SOURCES).filter(
    ([path]) => !EXEMPT.some((exempt) => path.replace(/\\/g, '/').endsWith(exempt)),
  );

  it('reads the component sources', () => {
    expect(components.length).toBeGreaterThan(20);
    expect(Object.keys(SOURCES).some((path) => path.endsWith('ModelLabel.svelte'))).toBe(true);
  });

  it('detects a raw id in text and in spoken attributes, and accepts the shared helpers', () => {
    expect(findRawModelText('<span>{job.model}</span>')).toEqual([
      { where: 'text', expression: 'job.model' },
    ]);
    expect(findRawModelText('<span class="x">{modelId}</span>')).toHaveLength(1);
    expect(findRawModelText('<button aria-label="Move {fav.model} up">x</button>')).toEqual([
      { where: 'aria-label', expression: 'fav.model' },
    ]);
    expect(findRawModelText('<b title={session.model}>x</b>')).toHaveLength(1);
    expect(findRawModelText('<b title={`Model ${a.servedModel ?? b}`}>x</b>')).toHaveLength(1);

    expect(findRawModelText('<ModelLabel model={job.model} provider={job.provider} />')).toEqual([]);
    expect(findRawModelText('<span>{modelDisplayName(job.model)}</span>')).toEqual([]);
    expect(findRawModelText('<b aria-label="Move {modelAccessibleName(fav.model)} up">x</b>')).toEqual([]);
    expect(findRawModelText('{#each group.models as modelId (modelId)}{/each}')).toEqual([]);
    expect(findRawModelText('{#if session.model}<i></i>{/if}')).toEqual([]);
    expect(findRawModelText('<b onclick={() => pick(slug, modelId)}>x</b>')).toEqual([]);
    expect(findRawModelText('<span>{defaults.model.provider}</span>')).toEqual([]);
    expect(findRawModelText('<Popover {currentModel} {options} />')).toEqual([]);
    expect(findRawModelText("<p>kept{defaults.model ? ' and checked' : ''}.</p>")).toEqual([]);
    expect(findRawModelText('<p>{defaults.model ? defaults.model.model : ""}</p>')).toHaveLength(1);
  });

  it('never prints a raw model id outside the shared label component', () => {
    const offenders = components
      .map(([path, source]) => ({ path, findings: findRawModelText(markupOf(source)) }))
      .filter((entry) => entry.findings.length > 0);
    expect(offenders).toEqual([]);
  });

  it('renders every model through ModelLabel in the components known to show one', () => {
    const expected = [
      'components/SidebarSessionRow.svelte',
      'components/ModelPicker.svelte',
      'components/ModelPickerPopover.svelte',
      'components/CronsWorkspace.svelte',
      'settings/sections/ModelsSection.svelte',
      'settings/sections/AgentsListSection.svelte',
    ];
    for (const suffix of expected) {
      const entry = Object.entries(SOURCES).find(([path]) => path.replace(/\\/g, '/').endsWith(suffix));
      expect([suffix, entry !== undefined && /<ModelLabel\b/.test(entry[1])]).toEqual([suffix, true]);
    }
  });
});
