import { describe, expect, it } from 'vitest';
import { approvalScopeNotes } from './approvalScope';
import type { RunApprovalRequest } from './types';

function makeRequest(overrides: Partial<RunApprovalRequest> = {}): RunApprovalRequest {
  return {
    runId: 'run-1',
    requestId: 'req-1',
    tool: null,
    command: 'rm -rf ./build',
    description: 'Recursive delete of a folder',
    reason: null,
    why: null,
    choices: ['once', 'session', 'always', 'deny'],
    ...overrides,
  };
}

describe('approvalScopeNotes', () => {
  it('returns nothing when neither Allow Session nor Always Allow is offered', () => {
    expect(approvalScopeNotes(makeRequest({ choices: ['once', 'deny'] }))).toEqual([]);
    expect(approvalScopeNotes(makeRequest({ choices: ['deny'] }))).toEqual([]);
  });

  it('includes only the offered wider choice', () => {
    const sessionOnly = approvalScopeNotes(
      makeRequest({
        tool: 'terminal',
        choices: ['once', 'session', 'deny'],
      }),
    );
    expect(sessionOnly).toEqual([
      {
        choice: 'session',
        label: 'Allow Session',
        detail: 'this kind of command, in this chat.',
      },
    ]);

    const alwaysOnly = approvalScopeNotes(
      makeRequest({
        tool: 'terminal',
        choices: ['once', 'always', 'deny'],
      }),
    );
    expect(alwaysOnly).toEqual([
      {
        choice: 'always',
        label: 'Always Allow',
        detail: 'this kind of command, in every chat with this agent, from now on.',
      },
    ]);
  });

  it('describes dangerous terminal commands by kind of command when tool is terminal', () => {
    expect(approvalScopeNotes(makeRequest({ tool: 'terminal' }))).toEqual([
      {
        choice: 'session',
        label: 'Allow Session',
        detail: 'this kind of command, in this chat.',
      },
      {
        choice: 'always',
        label: 'Always Allow',
        detail: 'this kind of command, in every chat with this agent, from now on.',
      },
    ]);
  });

  it('describes dangerous terminal commands by kind of command when gateway sends why without tool', () => {
    expect(
      approvalScopeNotes(
        makeRequest({
          tool: null,
          command: 'rm -rf build/',
          why: 'Asked because approvals are set to Manual and no saved approval for this chat or profile covers this.',
        }),
      ),
    ).toEqual([
      {
        choice: 'session',
        label: 'Allow Session',
        detail: 'this kind of command, in this chat.',
      },
      {
        choice: 'always',
        label: 'Always Allow',
        detail: 'this kind of command, in every chat with this agent, from now on.',
      },
    ]);
  });

  it('warns that script tools (execute_code / browser_exec) cover all scripts for that tool', () => {
    expect(
      approvalScopeNotes(
        makeRequest({
          tool: null,
          command: "execute_code <<'PY'\nprint('hi')\nPY",
          description:
            'execute_code script execution. The script can spawn subprocesses or mutate files without passing through terminal command approval; approval is one-shot for this run.',
          why: 'Asked because approvals are set to Manual.',
        }),
      ),
    ).toEqual([
      {
        choice: 'session',
        label: 'Allow Session',
        detail: 'all execute_code scripts, in this chat.',
      },
      {
        choice: 'always',
        label: 'Always Allow',
        detail: 'all execute_code scripts, in every chat with this agent, from now on.',
      },
    ]);

    expect(
      approvalScopeNotes(
        makeRequest({
          tool: 'browser_exec',
          command: 'browser_exec',
          description: 'Run script',
        }),
      ),
    ).toEqual([
      {
        choice: 'session',
        label: 'Allow Session',
        detail: 'all browser_exec scripts, in this chat.',
      },
      {
        choice: 'always',
        label: 'Always Allow',
        detail: 'all browser_exec scripts, in every chat with this agent, from now on.',
      },
    ]);
  });

  it('uses exact-arguments wording only when Hermes sends the verbatim approvals.tools rule description', () => {
    expect(
      approvalScopeNotes(
        makeRequest({
          tool: null,
          command: 'send_message {"target": "room:1"}',
          description:
            "approvals.tools rule 'send_external' asks before this call; approving covers only these exact arguments",
          why: 'Asked because approvals are set to Manual.',
        }),
      ),
    ).toEqual([
      {
        choice: 'session',
        label: 'Allow Session',
        detail: 'this exact call with these arguments, in this chat.',
      },
      {
        choice: 'always',
        label: 'Always Allow',
        detail: 'this exact call with these arguments, in every chat with this agent, from now on.',
      },
    ]);
  });

  it('describes approval-required protected file writes by kind of protected file', () => {
    expect(
      approvalScopeNotes(
        makeRequest({
          tool: null,
          command: 'write_file ~/.ssh/config\n@@ -1,1 +1,2 @@\n Host a\n+Host b',
          description:
            'Write to SSH client config file(s): ~/.ssh/config. The SSH config can carry ProxyCommand / Match exec directives that run commands, so writes require your approval.',
          why: 'Asked because approvals are set to Manual.',
        }),
      ),
    ).toEqual([
      {
        choice: 'session',
        label: 'Allow Session',
        detail: 'writes to this kind of protected file, in this chat.',
      },
      {
        choice: 'always',
        label: 'Always Allow',
        detail: 'writes to this kind of protected file, in every chat with this agent, from now on.',
      },
    ]);
  });

  it('stays general for plugin-escalated calls, connected-app actions, and requests without enough signal', () => {
    const pluginCall = approvalScopeNotes(
      makeRequest({
        tool: null,
        command: '<connectors__mail__SEND_EMAIL> (plugin approval rule)',
        description: 'Send email to alex@example.com',
        why: 'Asked because approvals are set to Manual.',
      }),
    );
    expect(pluginCall).toEqual([
      {
        choice: 'session',
        label: 'Allow Session',
        detail: 'matching requests like this, in this chat.',
      },
      {
        choice: 'always',
        label: 'Always Allow',
        detail: 'matching requests like this, in every chat with this agent, from now on.',
      },
    ]);

    const ambiguous = approvalScopeNotes(
      makeRequest({
        tool: null,
        command: 'rm -rf ./tmp',
        description: 'Recursive delete',
        why: null,
      }),
    );
    expect(ambiguous).toEqual([
      {
        choice: 'session',
        label: 'Allow Session',
        detail: 'matching requests like this, in this chat.',
      },
      {
        choice: 'always',
        label: 'Always Allow',
        detail: 'matching requests like this, in every chat with this agent, from now on.',
      },
    ]);
  });
});
