// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActiveRunState, RunApprovalRequest, SessionSummary } from '../types';
import { CARD_GUARD_MS } from '../approvalExpiry';
import { createInitialRunState } from '../runs';
import ApprovalCard from './ApprovalCard.svelte';
import ChatWorkspace from './ChatWorkspace.svelte';

vi.mock('../attachmentsIpc', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getHostCapabilities: vi.fn(async () => ({ uploads: false })),
  getModelVision: vi.fn(async () => null),
  getSentImageThumbnails: vi.fn(async () => []),
  listenUploadProgress: vi.fn(async () => () => {}),
}));
vi.mock('../ipc', () => ({ getSessionMessages: vi.fn(async () => []) }));

const mounted: Array<ReturnType<typeof mount>> = [];
const NOW = 5_000_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
});

afterEach(() => {
  while (mounted.length > 0) unmount(mounted.pop()!);
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function approval(extra: Partial<RunApprovalRequest> = {}): RunApprovalRequest {
  return {
    runId: 'run-1',
    requestId: 'req-1',
    executionGeneration: 3,
    tool: 'terminal',
    command: 'rm -rf build',
    description: 'Removes the build folder',
    reason: null,
    choices: ['once', 'session', 'always', 'deny'],
    timeoutSeconds: 300,
    requestedAt: NOW - 48_000,
    expiresAt: NOW + 252_000,
    exactStart: true,
    expired: null,
    ...extra,
  };
}

function render(
  props: Partial<{ approval: RunApprovalRequest; submitting: boolean; reasoningShown: boolean; mayBeSubagent: boolean; room: () => number }> = {},
) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const onRespond = vi.fn(async () => {});
  const onExpire = vi.fn();
  const onDismiss = vi.fn();
  mounted.push(
    mount(ApprovalCard, {
      target,
      props: {
        approval: props.approval ?? approval(),
        submitting: props.submitting ?? false,
        reasoningShown: props.reasoningShown,
        mayBeSubagent: props.mayBeSubagent,
        room: props.room,
        onRespond,
        onExpire,
        onDismiss,
      },
    }),
  );
  flushSync();
  return { target, onRespond, onExpire, onDismiss };
}

function buttons(target: HTMLElement): string[] {
  return [...target.querySelectorAll('button')].map((b) => b.textContent?.trim() ?? '');
}

function button(target: HTMLElement, label: string): HTMLButtonElement {
  return [...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!;
}

describe('ApprovalCard', () => {
  it('sets Deny apart on the far left and keeps the order of the others', () => {
    const { target } = render();
    const row = button(target, 'Deny').parentElement!;
    expect([...row.children].map((b) => b.textContent?.trim())).toEqual([
      'Deny', 'Always Allow', 'Allow Session', 'Approve Once',
    ]);
    // The free space of the row goes between Deny and the rest.
    expect([...row.children].map((b) => b.classList.contains('mr-auto'))).toEqual([true, false, false, false]);
  });

  it('says why the gateway asked, with hidden characters spelled out, until the request expired', () => {
    const why = 'Asked by your approval rules. Nearly covered by the rule `rm -rf dist`.' + String.fromCodePoint(0x202e);
    const { target } = render({ approval: approval({ why }) });
    const line = target.querySelector('[data-approval-why]')!;
    expect(line.textContent).toContain('Why you are asked');
    expect(line.textContent).toContain('Nearly covered by the rule `rm -rf dist`.');
    expect(line.textContent).toContain('U+202E');

    expect(render().target.querySelector('[data-approval-why]')).toBeNull();
    const expired = render({ approval: approval({ why, expired: { reason: 'timeout', at: NOW } }) });
    expect(expired.target.querySelector('[data-approval-why]')).toBeNull();
  });

  it('ignores a click made the moment it appears, then answers with the request it shows', () => {
    const { target, onRespond } = render();
    for (const label of ['Deny', 'Always Allow', 'Allow Session', 'Approve Once']) {
      expect(button(target, label).disabled).toBe(false);
      button(target, label).click();
    }
    vi.advanceTimersByTime(CARD_GUARD_MS - 1);
    button(target, 'Approve Once').click();
    expect(onRespond).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    button(target, 'Approve Once').click();
    expect(onRespond).toHaveBeenCalledTimes(1);
    expect(onRespond).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'req-1' }), 'once');
  });

  it('shows the answer buttons and a countdown while active', () => {
    const { target } = render();
    expect(target.querySelector('[data-approval-state]')?.getAttribute('data-approval-state')).toBe('active');
    expect(target.querySelector('[data-approval-countdown]')?.textContent?.trim()).toBe('4:12 left');
    expect(buttons(target)).toEqual(['Copy', 'Deny', 'Always Allow', 'Allow Session', 'Approve Once']);

    vi.advanceTimersByTime(2000);
    flushSync();
    expect(target.querySelector('[data-approval-countdown]')?.textContent?.trim()).toBe('4:10 left');
  });

  it.each([
    [1000, true],
    [400, false],
  ])('in an edge of %d px, has the time and the tool on the edge: %s', (width, onEdge) => {
    const size = (edge: number) =>
      function (this: Element) {
        return this.classList.contains('iris-ask-edge') ? edge : 0;
      };
    const spies = [
      vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(size(width)),
      vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(size(28)),
    ];
    const { target } = render({ approval: approval({ reason: 'high_risk' }) });
    const edge = target.querySelector('.iris-ask-edge')!;
    // Each of them once, wherever it stands.
    for (const text of ['4:12 left', 'terminal', 'high_risk']) {
      const places = [...target.querySelectorAll('span')].filter(
        (span) => span.children.length === 0 && span.textContent?.trim().toLowerCase() === text,
      );
      expect(places, text).toHaveLength(1);
      expect(edge.contains(places[0]), text).toBe(onEdge);
    }
    expect(edge.textContent).toContain('Approval required');
    expect(edge.textContent).toContain('Copy');
    spies.forEach((spy) => spy.mockRestore());
  });

  it('shows no countdown when the start of the wait is not known exactly', () => {
    const { target } = render({ approval: approval({ exactStart: false }) });
    expect(target.querySelector('[data-approval-countdown]')).toBeNull();
  });

  it('turns expired when the deadline passes, offers only Dismiss and reports it once', () => {
    const { target, onExpire, onDismiss, onRespond } = render({
      approval: approval({ expiresAt: NOW + 1500 }),
    });
    vi.advanceTimersByTime(2000);
    flushSync();
    expect(target.querySelector('[data-approval-state]')?.getAttribute('data-approval-state')).toBe('expired');
    expect(target.querySelector('[data-approval-title]')?.textContent?.trim()).toBe('Approval expired');
    expect(target.querySelector('[data-approval-expired-detail]')?.textContent).toBe(
      'Timed out after 5m. The agent continued without running this action.',
    );
    expect(buttons(target)).toEqual(['Copy', 'Dismiss']);
    expect(onExpire).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(5000);
    flushSync();
    expect(onExpire).toHaveBeenCalledTimes(1);

    const dismiss = [...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Dismiss')!;
    dismiss.click();
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onRespond).not.toHaveBeenCalled();
  });

  it('does not expire by the clock while an answer is being sent', () => {
    const { target, onExpire } = render({
      approval: approval({ expiresAt: NOW + 1500 }),
      submitting: true,
    });
    vi.advanceTimersByTime(3000);
    flushSync();
    expect(target.querySelector('[data-approval-state]')?.getAttribute('data-approval-state')).toBe('active');
    expect(onExpire).not.toHaveBeenCalled();
  });

  it('renders an approval the run marked expired with only Dismiss', () => {
    const { target, onExpire } = render({
      approval: approval({ expired: { reason: 'not_pending', at: NOW } }),
    });
    expect(target.querySelector('[data-approval-state]')?.getAttribute('data-approval-state')).toBe('expired');
    expect(target.querySelector('[data-approval-countdown]')).toBeNull();
    expect(buttons(target)).toEqual(['Copy', 'Dismiss']);
    expect(target.textContent).toContain('already expired or was answered elsewhere');
    expect(onExpire).not.toHaveBeenCalled();
  });
});

describe('what is asked, and why', () => {
  const POLICY = 'Write to protected agent-instruction file(s): AGENTS.md. These files steer future agent behavior.';
  const PATCH = 'patch (replace) /workspace/demo-app/AGENTS.md\n@@ -1,2 +1,3 @@\n keep\n-old\n+new\n+more';
  const said = (target: HTMLElement) => target.querySelector('[data-approval-said]');
  const follows = (a: Element, b: Element) =>
    Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

  it('puts the summary first, then the words of the agent, the patch and the policy', () => {
    const { target } = render({
      approval: approval({ command: PATCH, description: POLICY, agentSaid: { reply: 'The notes are old.', reasoning: null } }),
    });
    const parts = [
      target.querySelector('[data-approval-summary]')!,
      said(target)!,
      target.querySelector('[data-approval-text="command"]')!,
      target.querySelector('[data-approval-text="description"]')!,
    ];
    expect(parts[0].textContent?.trim()).toBe('Edit AGENTS.md in …/demo-app: 2 lines added, 1 removed');
    expect(parts[1].textContent).toContain('What the agent said');
    expect(parts[1].textContent).toContain('The notes are old.');
    expect(parts[2].textContent).toBe(PATCH);
    expect(parts[3].textContent).toBe(POLICY);
    for (let i = 1; i < parts.length; i += 1) expect(follows(parts[i - 1], parts[i])).toBe(true);
  });

  it('puts what a command would do right under it, and invents no summary', () => {
    const { target } = render();
    expect(target.querySelector('[data-approval-summary]')).toBeNull();
    expect(said(target)).toBeNull();
    const description = target.querySelector('[data-approval-text="description"]')!;
    expect(follows(target.querySelector('[data-approval-text="command"]')!, description)).toBe(true);
  });

  it('shows the words of the agent as plain text with hidden characters spelled out', () => {
    const reply = `**Safe** [docs](https://example.test) <b>ok</b>${String.fromCodePoint(0x202e)}`;
    const { target } = render({ approval: approval({ agentSaid: { reply, reasoning: null } }) });
    expect(said(target)!.querySelector('a, b, strong')).toBeNull();
    expect(said(target)!.textContent).toContain('**Safe** [docs](https://example.test) <b>ok</b>U+202E');
  });

  it('quotes reasoning only where the chat shows it, under its own label', () => {
    const request = approval({ agentSaid: { reply: null, reasoning: 'The folder is stale.' } });
    expect(said(render({ approval: request }).target)).toBeNull();
    const shown = said(render({ approval: request, reasoningShown: true }).target)!;
    expect(shown.textContent).toContain('What the agent was thinking');
    expect(shown.textContent).not.toContain('What the agent said');
  });

  it('says so when the agent wrote nothing, and stays silent when that is not known', () => {
    const silent = approval({ agentSaid: { reply: null, reasoning: null } });
    expect(said(render({ approval: silent }).target)!.textContent?.trim()).toBe('The agent gave no reason');
    expect(said(render({ approval: approval({ agentSaid: null }) }).target)).toBeNull();
    expect(said(render({ approval: silent, mayBeSubagent: true }).target)).toBeNull();
  });
});

describe('the approval card in the chat', () => {
  const SESSION: SessionSummary = {
    id: 'session-1',
    title: 'Demo session',
    preview: '',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    projectName: 'demo-app',
    projectInferred: false,
    cwd: '/workspace/demo-app',
    gitBranch: 'main',
    model: 'alpha-text',
    provider: 'provider-alpha',
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    messageCount: 1,
    source: 'api_server',
  };

  function runWaitingOn(open: RunApprovalRequest, queuedApprovals: RunApprovalRequest[] = []): ActiveRunState {
    const run = createInitialRunState({
      runId: 'run-1',
      agentId: 'agent-alpha',
      sessionId: 'session-1',
      userText: 'Tidy the build folder',
      nowMs: NOW,
    });
    return { ...run, status: 'waiting_for_approval', pendingApproval: open, queuedApprovals };
  }

  function renderChat(activeRun: ActiveRunState) {
    const target = document.createElement('div');
    document.body.appendChild(target);
    const noop = vi.fn();
    const onApprove = vi.fn(async (_approval: RunApprovalRequest, _choice: string) => {});
    const props = $state({
      session: SESSION,
      hostName: 'Local Host',
      activeRun,
      historyVersion: 0,
      draft: '',
      attachments: [],
      skills: [],
      loadingSkills: false,
      modelOptions: null,
      loadingModelOptions: false,
      favoriteModels: [],
      hosts: [],
      agents: [],
      projects: [],
      onSelectAgent: noop,
      onSelectFolder: noop,
      onDraftChange: noop,
      onAttachmentsPatch: noop,
      onSend: noop,
      onSteer: noop,
      onStop: noop,
      onApprove,
      onDismissRun: noop,
      onSelectModel: noop,
      onRefreshModels: noop,
      onToggleFavoriteModel: noop,
      onNewSession: noop,
      onForkSession: noop,
      onRenameSession: noop,
    });
    mounted.push(mount(ChatWorkspace as never, { target, props: props as never }) as ReturnType<typeof mount>);
    flushSync();
    return { target, props, onApprove };
  }

  it('gives the next request a new card that the click meant for the last one cannot answer', () => {
    const second = approval({ requestId: 'req-2', command: 'rm -rf /' });
    const { target, props, onApprove } = renderChat(runWaitingOn(approval(), [second]));
    expect(target.querySelector('[data-approval-waiting]')?.textContent).toBe('1 more waiting');
    vi.advanceTimersByTime(1000);
    flushSync();
    const before = button(target, 'Approve Once');
    expect(before.disabled).toBe(false);

    props.activeRun = runWaitingOn(second);
    flushSync();
    const after = button(target, 'Approve Once');
    expect(target.textContent).toContain('rm -rf /');
    expect(target.querySelector('[data-approval-waiting]')).toBeNull();
    expect(after).not.toBe(before);
    before.click();
    after.click();
    expect(onApprove).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1000);
    flushSync();
    after.click();
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove.mock.calls[0][0].requestId).toBe('req-2');
    expect(onApprove.mock.calls[0][1]).toBe('once');
  });

  it('keeps the card, with its buttons on, while the run goes on around the same request', () => {
    const { target, props } = renderChat(runWaitingOn(approval()));
    vi.advanceTimersByTime(1000);
    flushSync();
    const before = button(target, 'Approve Once');
    props.activeRun = { ...runWaitingOn(approval()), content: 'Working' };
    flushSync();
    expect(button(target, 'Approve Once')).toBe(before);
    expect(before.disabled).toBe(false);
  });
});

describe('what the user reads on the card', () => {
  /** jsdom has no layout: a line is this tall, and the command's box shows six of them. */
  const LINE = 18;
  const BOX = 6 * LINE;
  const RLO = String.fromCodePoint(0x202e);
  const ALLOW = ['Always Allow', 'Allow Session', 'Approve Once'];
  const linesOf = (el: Element) => (el.textContent ?? '').split('\n').length;
  const steps = (count: number) => Array.from({ length: count }, (_, i) => `step ${i + 1}`).join('\n');

  beforeEach(() => {
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
      return Math.min(linesOf(this) * LINE, BOX);
    });
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
      return linesOf(this) * LINE;
    });
  });
  afterEach(() => vi.restoreAllMocks());

  const box = (target: HTMLElement, name: string) =>
    target.querySelector<HTMLElement>(`[data-approval-text="${name}"]`)!;
  /** The answers the card takes: an allow button is there only once everything was read. */
  const enabled = (target: HTMLElement) =>
    ['Deny', ...ALLOW].filter((label) => button(target, label) && !button(target, label).disabled);
  const rest = (target: HTMLElement) => target.querySelector<HTMLButtonElement>('[data-approval-show-rest]');
  function scrollTo(el: HTMLElement, top: number) {
    el.scrollTop = top;
    el.dispatchEvent(new Event('scroll'));
    flushSync();
  }

  it('is the plain text and nothing else for an ordinary request', () => {
    const { target } = render({ approval: approval({ command: 'pnpm run check\npnpm run test' }) });
    expect(box(target, 'command').innerHTML.replace(/<!--.*?-->/g, '')).toBe('pnpm run check\npnpm run test');
    expect(target.querySelector('[data-approval-more], [data-approval-coded], [data-approval-code]')).toBeNull();
    expect(enabled(target)).toEqual(['Deny', ...ALLOW]);
  });

  it('keeps an option of a command whole, and its text as it was sent', () => {
    const command = 'git log -2 --oneline && git show --stat HEAD~1 -- a-b.ts';
    const { target } = render({ approval: approval({ command }) });
    expect(box(target, 'command').textContent).toBe(command);
    expect([...box(target, 'command').querySelectorAll('span')].map((part) => part.textContent)).toEqual([
      '-2', '--oneline', '--stat', '--',
    ]);
  });

  it('a long reason of the gateway is not required reading', () => {
    const why = Array.from({ length: 40 }, (_, i) => `rule ${i}`).join('\n');
    const { target } = render({ approval: approval({ command: 'pnpm run check', why }) });
    const more = target.querySelector('[data-approval-why] [data-approval-more]')!;
    expect(more.textContent).toMatch(/more lines below\s*$/);
    expect(enabled(target)).toEqual(['Deny', ...ALLOW]);
  });

  it('the words of the agent are not required reading, a policy below a summary is', () => {
    const { target } = render({ approval: approval({ agentSaid: { reply: steps(40), reasoning: null } }) });
    expect(target.querySelector('[data-approval-said] [data-approval-more]')!.textContent).toMatch(/more lines below\s*$/);
    expect(enabled(target)).toEqual(['Deny', ...ALLOW]);

    const write = render({
      approval: approval({
        command: 'write_file (new file) /workspace/demo-app/AGENTS.md\n@@ -0,0 +1 @@\n+hello',
        description: `Write to protected agent-instruction file(s): AGENTS.md. ${steps(20)}`,
      }),
    }).target;
    expect(write.querySelector('[data-approval-summary]')).not.toBeNull();
    expect(enabled(write)).toEqual(['Deny']);
    scrollTo(box(write, 'description'), 14 * LINE);
    expect(enabled(write)).toEqual(['Deny', ...ALLOW]);
  });

  it('spells out hidden characters everywhere, with a note, and copies the command as it was sent', () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const { target } = render({
      approval: approval({
        command: `echo ok ${RLO}# ; id`, description: `Prints ${RLO}ok`, tool: 'ter\u200Bminal', reason: `low${RLO}risk`,
      }),
    });
    expect(box(target, 'command').textContent).toBe('echo ok U+202E# ; id');
    expect(box(target, 'description').textContent).toBe('Prints U+202Eok');
    expect(target.querySelectorAll('[data-approval-coded]')).toHaveLength(2);
    expect(target.textContent).toContain('ter[U+200B]minal');
    expect(target.textContent).toContain('low[U+202E]risk');
    expect(target.textContent).not.toMatch(/\p{Cf}/u);
    button(target, 'Copy').click();
    expect(writeText).toHaveBeenCalledWith(`echo ok ${RLO}# ; id`);
    vi.unstubAllGlobals();
  });

  it.each(['command', 'description'])('allows only once the end of a long %s was in view', (name) => {
    const { target, onRespond } = render({ approval: approval({ [name]: steps(20) }) });
    vi.advanceTimersByTime(CARD_GUARD_MS);
    expect(target.querySelector('[data-approval-more]')?.textContent).toContain('14 more lines below');
    expect(enabled(target)).toEqual(['Deny']);
    expect(target.querySelector('[data-approval-unread]')?.textContent).toContain('Scroll the text above to its end');
    // One active button that says what to do stands for every allow button.
    expect(ALLOW.map((label) => button(target, label))).toEqual([undefined, undefined, undefined]);
    expect(rest(target)!.textContent?.trim()).toBe('Show the rest (14 lines)');
    expect(rest(target)!.disabled).toBe(false);
    const hint = document.getElementById(rest(target)!.getAttribute('aria-describedby')!);
    expect(hint?.textContent).toContain('Scroll the text above to its end to approve');

    scrollTo(box(target, name), 14 * LINE);
    expect(target.querySelector('[data-approval-more]')).toBeNull();
    expect(enabled(target)).toEqual(['Deny', ...ALLOW]);
    expect(target.querySelector('[data-approval-unread]')).toBeNull();
    expect(rest(target)).toBeNull();
    expect(target.querySelector('[data-approval-read-status]')!.textContent).toContain('You can now approve it');
    // The second half of a double click lands on the button that has just appeared.
    button(target, 'Approve Once').click();
    vi.advanceTimersByTime(CARD_GUARD_MS - 1);
    button(target, 'Always Allow').click();
    expect(onRespond).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    button(target, 'Approve Once').click();
    expect(onRespond).toHaveBeenCalledTimes(1);
    // Scrolling back up does not take it away.
    scrollTo(box(target, name), 0);
    expect(enabled(target)).toEqual(['Deny', ...ALLOW]);
  });

  it('moves on to the unread part with the button when the text has no room to open', async () => {
    const { target, onRespond } = render({ approval: approval({ command: steps(20) }) });
    vi.advanceTimersByTime(CARD_GUARD_MS);
    rest(target)!.focus();
    for (let i = 0; i < 9 && rest(target); i += 1) {
      rest(target)!.click();
      await vi.advanceTimersByTimeAsync(0);
      flushSync();
    }
    expect(rest(target)).toBeNull();
    expect(box(target, 'command').scrollTop + BOX).toBeGreaterThanOrEqual(20 * LINE);
    // The focus stays in the row, on none of the answers: a held key approves nothing.
    expect(document.activeElement).toBe(target.querySelector('[data-approval-actions]'));
    vi.advanceTimersByTime(CARD_GUARD_MS);
    expect(onRespond).not.toHaveBeenCalled();
  });

  it('opens the whole text at once where there is room, and allows only after the guard', async () => {
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
      const max = parseFloat((this as HTMLElement).style.maxHeight);
      return Math.min(linesOf(this) * LINE, max ? (max / 100) * window.innerHeight + 1 : BOX);
    });
    const { target, onRespond } = render({ approval: approval({ command: steps(20) }), room: () => 1000 });
    vi.advanceTimersByTime(CARD_GUARD_MS);
    rest(target)!.click();
    await vi.advanceTimersByTimeAsync(0);
    flushSync();
    expect(rest(target)).toBeNull();
    expect(box(target, 'command').scrollTop).toBe(0);
    button(target, 'Approve Once').click();
    expect(onRespond).not.toHaveBeenCalled();
    vi.advanceTimersByTime(CARD_GUARD_MS);
    button(target, 'Approve Once').click();
    expect(onRespond).toHaveBeenCalledWith(expect.anything(), 'once');
  });

  it('counts the lines of both texts, and opens the one that stands first', async () => {
    const { target } = render({ approval: approval({ command: steps(20), description: steps(10) }) });
    expect(rest(target)!.textContent?.trim()).toBe('Show the rest (18 lines)');
    rest(target)!.click();
    await vi.advanceTimersByTimeAsync(0);
    flushSync();
    expect(box(target, 'command').scrollTop).toBeGreaterThan(0);
    expect(box(target, 'description').scrollTop).toBe(0);
    expect(rest(target)!.textContent?.trim()).toBe('Show the rest (13 lines)');
  });

  it('pages down to the end without skipping a line, and can be denied at any time', () => {
    const { target, onRespond } = render({ approval: approval({ command: steps(20) }) });
    vi.advanceTimersByTime(CARD_GUARD_MS);
    button(target, 'Deny').click();
    expect(onRespond).toHaveBeenCalledWith(expect.anything(), 'deny');
    let bottom = BOX;
    for (let i = 0; i < 9 && target.querySelector('[data-approval-more]'); i += 1) {
      target.querySelector<HTMLElement>('[data-approval-more]')!.click();
      flushSync();
      expect(box(target, 'command').scrollTop).toBeLessThan(bottom);
      bottom = box(target, 'command').scrollTop + BOX;
    }
    expect(bottom).toBeGreaterThanOrEqual(20 * LINE);
  });
});

describe('ApprovalCard — permission scope notes and prominence', () => {
  it('explains Allow Session and Always Allow visibly and links each button with aria-describedby', () => {
    const { target, onRespond } = render({
      approval: approval({
        tool: 'terminal',
        command: 'rm -rf ./dist',
        description: 'Recursive delete of a folder',
        choices: ['once', 'session', 'always', 'deny'],
      }),
    });

    const scope = target.querySelector('[data-approval-scope]');
    expect(scope).not.toBeNull();
    const sessionItem = target.querySelector('[data-approval-scope-choice="session"]');
    const alwaysItem = target.querySelector('[data-approval-scope-choice="always"]');
    expect(sessionItem?.textContent?.trim()).toBe(
      'Allow Session: this kind of command, in this chat.',
    );
    expect(alwaysItem?.textContent?.trim()).toBe(
      'Always Allow: this kind of command, in every chat with this agent, from now on.',
    );

    const buttons = [...target.querySelectorAll<HTMLButtonElement>('[data-approval-actions] button')];
    const byText = (label: string) => buttons.find((b) => b.textContent?.trim() === label)!;

    expect(byText('Allow Session').getAttribute('aria-describedby')).toBe(sessionItem?.id);
    expect(byText('Always Allow').getAttribute('aria-describedby')).toBe(alwaysItem?.id);
    expect(byText('Approve Once').getAttribute('aria-describedby')).toBeNull();
    expect(byText('Deny').getAttribute('aria-describedby')).toBeNull();

    // Approve Once stays prominent; Always Allow is quiet and never styled as primary.
    expect(byText('Approve Once').classList.contains('iris-btn-ask-solid')).toBe(true);
    expect(byText('Always Allow').classList.contains('iris-btn-quiet')).toBe(true);
    expect(byText('Always Allow').classList.contains('iris-btn-ask-solid')).toBe(false);

    // No extra confirmation step and unchanged gateway payload.
    vi.advanceTimersByTime(CARD_GUARD_MS);
    byText('Always Allow').click();
    expect(onRespond).toHaveBeenCalledTimes(1);
    expect(onRespond).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'req-1' }), 'always');
  });

  it('shows scope notes only for the wider choices offered and omits them when expired', () => {
    const onceOnly = render({
      approval: approval({
        tool: 'terminal',
        choices: ['once', 'deny'],
      }),
    });
    expect(onceOnly.target.querySelector('[data-approval-scope]')).toBeNull();

    const sessionOnly = render({
      approval: approval({
        tool: 'terminal',
        choices: ['once', 'session', 'deny'],
      }),
    });
    expect(sessionOnly.target.querySelector('[data-approval-scope-choice="session"]')).not.toBeNull();
    expect(sessionOnly.target.querySelector('[data-approval-scope-choice="always"]')).toBeNull();

    const expired = render({
      approval: approval({
        tool: 'terminal',
        choices: ['once', 'session', 'always', 'deny'],
        expired: { reason: 'timeout', at: Date.now() },
      }),
    });
    expect(expired.target.querySelector('[data-approval-scope]')).toBeNull();
  });

  it('keeps general wording when the payload does not prove the approval category', () => {
    const { target } = render({
      approval: approval({
        tool: null,
        command: '<connectors__mail__SEND_EMAIL> (plugin approval rule)',
        description: 'Send email',
        why: null,
        choices: ['once', 'session', 'always', 'deny'],
      }),
    });
    expect(target.querySelector('[data-approval-scope-choice="always"]')?.textContent?.trim()).toBe(
      'Always Allow: matching requests like this, in every chat with this agent, from now on.',
    );
  });
});
