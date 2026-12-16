import { describe, expect, it } from 'vitest';
import {
  appendTaskOutput,
  describeControlFailure,
  describeTaskStatus,
  describeUnsupportedSource,
  formatTaskElapsed,
  lastingUnsupportedSources,
  summarizeTasks,
  TASK_OUTPUT_KEEP_CHARS,
  taskElapsedSecs,
  taskKey,
  taskPaneSummary,
  withOutputGap,
} from './backgroundTasks';
import type { BackgroundTask, BackgroundTaskControlResult, BackgroundTaskList } from './types';

const status = (value: BackgroundTask['status']) => ({ status: value }) as BackgroundTask;

describe('formatTaskElapsed', () => {
  it('formats seconds, minutes, hours and days', () => {
    expect(formatTaskElapsed(42)).toBe('42s');
    expect(formatTaskElapsed(185)).toBe('3m 05s');
    expect(formatTaskElapsed(2 * 3600 + 7 * 60)).toBe('2h 07m');
    expect(formatTaskElapsed(3 * 86400 + 4 * 3600)).toBe('3d 4h');
  });

  it('shows a dash for an unknown time', () => {
    expect(formatTaskElapsed(null)).toBe('—');
    expect(formatTaskElapsed(-1)).toBe('—');
  });
});

describe('taskElapsedSecs', () => {
  it('advances a running or paused task from when it was read', () => {
    expect(taskElapsedSecs({ status: 'running', elapsedSecs: 60 }, 1000, 6500)).toBe(65);
    expect(taskElapsedSecs({ status: 'paused', elapsedSecs: 60 }, 1000, 3000)).toBe(62);
  });

  it('keeps the run time of a finished task and never runs backwards', () => {
    expect(taskElapsedSecs({ status: 'exited', elapsedSecs: 60 }, 1000, 9000)).toBe(60);
    expect(taskElapsedSecs({ status: 'running', elapsedSecs: 60 }, 9000, 1000)).toBe(60);
    expect(taskElapsedSecs({ status: 'running', elapsedSecs: null }, 0, 1000)).toBeNull();
  });
});

describe('describeTaskStatus', () => {
  it('names each state', () => {
    const of = (task: Partial<BackgroundTask>) =>
      describeTaskStatus({ status: 'exited', exitCode: null, completionReason: null, ...task });
    expect(of({ status: 'running' })).toEqual({ label: 'Running', tone: 'running' });
    expect(of({ status: 'paused' })).toEqual({ label: 'Paused', tone: 'paused' });
    expect(of({ status: 'killed' })).toEqual({ label: 'Stopped', tone: 'stopped' });
    expect(of({ exitCode: 0 })).toEqual({ label: 'Finished', tone: 'done' });
    expect(of({ exitCode: 2 })).toEqual({ label: 'Failed (exit 2)', tone: 'failed' });
    expect(of({ completionReason: 'lost' })).toEqual({ label: 'Lost', tone: 'failed' });
    expect(of({})).toEqual({ label: 'Ended', tone: 'done' });
  });
});

describe('summarizeTasks', () => {
  it('counts what is going, and finished tasks only when nothing is', () => {
    expect(summarizeTasks([])).toBe('');
    expect(summarizeTasks([status('running'), status('running'), status('exited')])).toBe('2 running');
    expect(summarizeTasks([status('running'), status('paused')])).toBe('1 running · 1 paused');
    expect(summarizeTasks([status('exited'), status('killed')])).toBe('2 finished');
  });
});

describe('unsupported sources', () => {
  it('explains each reason', () => {
    const title = (reason: string) => describeUnsupportedSource({ reason, message: null }).title;
    expect(title('legacy_http_api')).toBe('Session connection required');
    expect(title('bridge_missing')).toBe('Gateway plugin required');
    expect(title('process_registry_unavailable')).toBe('Not supported by this Hermes version');
    expect(title('connecting')).toBe('Connecting');
    expect(title('gateway_unavailable')).toBe('Gateway not answering');
    expect(describeUnsupportedSource({ reason: 'something_new', message: 'Try later.' }).body).toBe(
      'Try later.',
    );
  });

  it('leaves out sources that are only still connecting', () => {
    const list = {
      sources: [
        { agentId: 'agent-alpha', supported: true, reason: null },
        { agentId: 'agent-beta', supported: false, reason: 'connecting' },
        { agentId: 'agent-gamma', supported: false, reason: 'bridge_missing' },
      ],
    } as unknown as BackgroundTaskList;
    expect(lastingUnsupportedSources(list).map((s) => s.agentId)).toEqual(['agent-gamma']);
    expect(lastingUnsupportedSources(null)).toEqual([]);
  });
});

describe('appendTaskOutput', () => {
  it('appends while there is room', () => {
    expect(appendTaskOutput('one\n', 'two\n')).toEqual({ text: 'one\ntwo\n', cut: false });
  });

  it('drops whole lines from the top once the limit is reached', () => {
    const shown = `first line\n${'x'.repeat(TASK_OUTPUT_KEEP_CHARS - 20)}\n`;
    const next = appendTaskOutput(shown, 'the newest line\n');
    expect(next.cut).toBe(true);
    expect(next.text.length).toBeLessThanOrEqual(TASK_OUTPUT_KEEP_CHARS);
    expect(next.text.startsWith('first line')).toBe(false);
    expect(next.text.endsWith('the newest line\n')).toBe(true);
  });
});

describe('withOutputGap', () => {
  it('puts a marker on its own line between what was shown and what follows the gap', () => {
    expect(withOutputGap('one\n', 'nine\n')).toBe('one\n… some output is not shown here …\nnine\n');
    expect(withOutputGap('partial', 'nine\n')).toBe('partial\n… some output is not shown here …\nnine\n');
    expect(withOutputGap('', 'nine\n')).toBe('nine\n');
  });
});

describe('describeControlFailure', () => {
  const result = (overrides: Partial<BackgroundTaskControlResult>) =>
    ({ ok: false, action: 'pause', code: 'pause_failed', message: '', ...overrides }) as BackgroundTaskControlResult;

  it('is silent when the action worked', () => {
    expect(describeControlFailure(result({ ok: true }))).toBeNull();
  });

  it("prefers the gateway's own words", () => {
    expect(describeControlFailure(result({ message: 'Not permitted.' }))).toBe('Not permitted.');
    expect(describeControlFailure(result({ code: 'not_found' }))).toBe(
      'The gateway no longer knows this task.',
    );
    expect(describeControlFailure(result({ code: 'unsupported' }))).toBe(
      'This gateway cannot do that for this task.',
    );
    expect(describeControlFailure(result({}))).toBe('The gateway could not pause the task.');
  });
});

describe('taskKey', () => {
  it('tells the same id on two gateways apart', () => {
    expect(taskKey({ hostId: 'host-local', id: 'proc_1' })).not.toBe(
      taskKey({ hostId: 'host-remote', id: 'proc_1' }),
    );
  });
});

describe('taskPaneSummary', () => {
  it('uses the Background tasks title with active counts, or finished count when idle', () => {
    expect(taskPaneSummary([status('running'), status('paused'), status('exited')]))
      .toBe('Background tasks · 1 running · 1 paused');
    expect(taskPaneSummary([status('running'), status('exited')]))
      .toBe('Background tasks · 1 running');
    expect(taskPaneSummary([status('killed'), status('exited')]))
      .toBe('Background tasks · 2 finished');
  });
});
