import { describe, expect, it } from 'vitest';
import { agentColorOnLight, agentColorStyle } from './agentColor';

describe('agent colours', () => {
  it('keeps the chosen colour for Dusk beside a darker one for Morning', () => {
    expect(agentColorStyle('#f59e0b')).toMatch(/^--agent-color:#f59e0b;--agent-color-on-light:#[0-9a-f]{6}$/);
    expect(agentColorOnLight('#f59e0b')).not.toBe('#f59e0b');
  });

  it('leaves a colour that is dark enough, and one it cannot read, as they are', () => {
    expect(agentColorOnLight('#1f2329')).toBe('#1f2329');
    expect(agentColorOnLight('currentColor')).toBe('currentColor');
  });

  it('keeps the hue', () => {
    const [r, g, b] = (agentColorOnLight('#7c8cff').slice(1).match(/../g) ?? []).map((part) => parseInt(part, 16));
    expect(r / b).toBeCloseTo(0x7c / 0xff, 1);
    expect(g / b).toBeCloseTo(0x8c / 0xff, 1);
  });
});
