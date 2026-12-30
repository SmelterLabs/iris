// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { checkUsageSource } from '../ipc';
import UsageSourceRow from './UsageSourceRow.svelte';

vi.mock('../ipc', () => ({ checkUsageSource: vi.fn() }));
const check = vi.mocked(checkUsageSource);
let component: ReturnType<typeof mount> | undefined;
afterEach(async () => { if (component) await unmount(component); document.body.innerHTML = ''; check.mockReset(); });

async function submit(url: string) {
  const input = document.querySelector('input')!;
  input.value = url;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  document.querySelector('form')!.dispatchEvent(new SubmitEvent('submit', { cancelable: true, bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync();
}

it('saves an address that answers, and says what is wrong with one that does not', async () => {
  const onChange = vi.fn();
  component = mount(UsageSourceRow, { target: document.body, props: { value: '', onChange } });
  check.mockRejectedValueOnce('The usage source does not answer.');
  await submit('http://127.0.0.1:1/usage');
  expect(onChange).not.toHaveBeenCalled();
  expect(document.querySelector('[role="status"]')?.textContent).toContain('does not answer');

  check.mockResolvedValueOnce(1);
  await submit(' http://127.0.0.1:9000/usage ');
  expect(onChange).toHaveBeenCalledWith('http://127.0.0.1:9000/usage');
  expect(document.querySelector('[role="status"]')?.textContent).toContain('reports 1 account.');
});

it('turns the source off without asking it', async () => {
  const onChange = vi.fn();
  component = mount(UsageSourceRow, { target: document.body, props: { value: 'http://127.0.0.1:9000/usage', onChange } });
  await submit('');
  expect(check).not.toHaveBeenCalled();
  expect(onChange).toHaveBeenCalledWith('');
});
