import { describe, expect, it } from 'vitest';
import {
  describeBackgroundTask,
  describeCommand,
  describeProcessCompleteNotice,
  describeToolAction,
  extractCommentLabel,
} from './plainActivity';

describe('extractCommentLabel', () => {
  it('extracts a plain-language first-line comment label', () => {
    expect(extractCommentLabel('# Local 3D comparison preview\npython serve.py --port 8789', { requireBody: true }))
      .toBe('Local 3D comparison preview');
    expect(extractCommentLabel('## Searching docs for pricing')).toBe('Searching docs for pricing');
  });

  it('ignores shebangs, dividers, pragmas, and comment-only commands when requireBody is set', () => {
    expect(extractCommentLabel('#!/usr/bin/env bash\npython serve.py', { requireBody: true })).toBeNull();
    expect(extractCommentLabel('# ------\npython serve.py', { requireBody: true })).toBeNull();
    expect(extractCommentLabel('# noqa: E501\npython serve.py', { requireBody: true })).toBeNull();
    expect(extractCommentLabel('# type: ignore\npython serve.py', { requireBody: true })).toBeNull();
    expect(extractCommentLabel('# Just a comment', { requireBody: true })).toBeNull();
  });
});

describe('describeCommand', () => {
  it('honors an explicit leading comment label', () => {
    expect(
      describeCommand('# Preview server for demo comparison\npy -3.13 -u tools/preview/serve_showcase.py --port 8789'),
    ).toBe('Preview server for demo comparison');
  });

  it('translates dev, preview, and local web servers with port numbers', () => {
    expect(describeCommand('pnpm run dev --port 5173')).toBe('Dev server (port 5173)');
    expect(describeCommand('pnpm run dev')).toBe('Dev server');
    expect(describeCommand('pnpm run preview --port 4173')).toBe('Preview server (port 4173)');
    expect(describeCommand('python -m http.server 8000 --directory build/html')).toBe('Local web server (port 8000)');
    expect(
      describeCommand('py -3.13 -u tools/demo-showcase/serve_showcase.py --host 127.0.0.1 --port 8789'),
    ).toBe('Local preview server (port 8789)');
    expect(describeCommand('uvicorn app.main:app --port 9000')).toBe('Web server (port 9000)');
  });

  it('translates test, build, typecheck, lint, and package install commands', () => {
    expect(describeCommand('pnpm exec playwright test checkout --repeat-each 40 --reporter line'))
      .toBe('Running browser tests (checkout)');
    expect(describeCommand('pnpm run test')).toBe('Running tests');
    expect(describeCommand('cargo test --manifest-path src-tauri/Cargo.toml')).toBe('Running tests');
    expect(describeCommand('python -m pytest plugins/bridge/tests')).toBe('Running tests');
    expect(describeCommand('pnpm exec tsc --noEmit --watch')).toBe('Checking types');
    expect(describeCommand('pnpm run check')).toBe('Checking types');
    expect(describeCommand('pnpm run build')).toBe('Building project');
    expect(describeCommand('pnpm run tauri build')).toBe('Building desktop app');
    expect(describeCommand('ruff check src')).toBe('Checking code style');
    expect(describeCommand('pnpm install')).toBe('Installing packages');
  });

  it('translates ssh remote commands, scripts, AI CLIs, git, and network commands', () => {
    expect(
      describeCommand('ssh buildbox /opt/venv/bin/python /workspace/demo/draft.py /workspace/demo && scp buildbox:/workspace/demo/out.txt .'),
    ).toBe('Running draft script on buildbox');
    expect(
      describeCommand("codex exec -m model-a --ephemeral -s read-only -o /tmp/out.md 'Check layout'"),
    ).toBe('Running Codex task');
    expect(describeCommand('python bench/parse_csv.py --rows 1000000 --libraries all'))
      .toBe('Running parse csv benchmark');
    expect(describeCommand('cd /workspace/demo-app && git status')).toBe('Checking repository status');
    expect(describeCommand('gh pr create --title "Demo"')).toBe('Creating pull request');
    expect(describeCommand('curl -sS https://api.example.com/health')).toBe('Fetching api.example.com');
    expect(describeCommand('sleep 5')).toBe('Waiting');
  });

  it('unwraps shell wrappers and env assignments cleanly', () => {
    expect(describeCommand('NODE_ENV=test bash -c "pnpm run dev --port 3000"')).toBe('Dev server (port 3000)');
    expect(describeCommand('powershell.exe -NoProfile -Command "Get-CimInstance Win32_Process"'))
      .toBe('Checking running processes');
  });

  it('unwraps for, while, until, and if shell control-flow commands instead of outputting "Running for"', () => {
    expect(
      describeCommand('for i in $(seq 1 40); do pnpm vitest run tests/checkout.spec.ts || break; done'),
    ).toBe('Running tests');
    expect(describeCommand('for ((i=0; i<10; i++)); do pytest -q; done')).toBe('Running tests');
    expect(describeCommand('while true; do curl -sS https://api.example.com/health; sleep 5; done'))
      .toBe('Fetching api.example.com');
    expect(describeCommand('until curl -sf http://localhost:5173/health; do sleep 1; done'))
      .toBe('Waiting');
    expect(describeCommand('if [ -f package.json ]; then pnpm run build; fi')).toBe('Building project');
    expect(
      describeCommand('cd /workspace/demo-app && for d in a b; do cd "$d" && cargo test; done'),
    ).toBe('Running tests');
    expect(
      describeCommand('for f in src/*.ts; do\n  # check types\n  pnpm run check\ndone'),
    ).toBe('Checking types');
    expect(
      describeCommand('for d in a b; do if [ -f "$d/Makefile" ]; then make -C "$d"; fi; done'),
    ).toBe('Building project');
    expect(describeCommand('bash -c "while true; do python scripts/sync_data.py; sleep 10; done"'))
      .toBe('Syncing data');
    expect(describeCommand('for i in 1 2 3; do :; done')).toBe('Running shell loop');
    expect(describeCommand('while true; do break; done')).toBe('Running shell loop');
    expect(describeCommand('if [ -f foo ]; then :; fi')).toBe('Running command');
  });

  it('finishes on loops that contain a pipe, a redirect, a background job or a stray parenthesis', () => {
    expect(describeCommand('while true; do python scripts/sync_data.py | tee sync.log; sleep 10; done'))
      .toBe('Syncing data');
    expect(describeCommand('until curl -s http://localhost:3000/health 2>&1 | grep -q ok; do sleep 2; done'))
      .toBe('Waiting');
    expect(describeCommand('for i in 1 2 3; do pnpm run check > check.log 2>&1; done')).toBe('Checking types');
    expect(describeCommand('while true; do sleep 5 & done')).toBe('Waiting');
    expect(describeCommand('for f in a b; do echo $f) ; done')).toBe('Running echo');
    expect(describeCommand('if true | false; then make; fi')).toBe('Building project');
    expect(describeCommand('while sleep 1 &')).toBe('Running shell loop');
  });
});

describe('describeBackgroundTask', () => {
  it('prefers an explicit comment label or custom gateway label over automatic translation', () => {
    expect(
      describeBackgroundTask({
        command: '# Showcase preview server\npy -3.13 serve_showcase.py --port 8789',
        label: '# Showcase preview server',
      }),
    ).toBe('Showcase preview server');

    expect(
      describeBackgroundTask({
        command: 'py -3.13 serve_showcase.py --port 8789',
        label: 'Showcase preview server',
      }),
    ).toBe('Showcase preview server');
  });

  it('translates the command when the gateway label is just the raw or clipped first line', () => {
    expect(
      describeBackgroundTask({
        command: 'pnpm run dev --port 5173',
        label: 'pnpm run dev --port 5173',
      }),
    ).toBe('Dev server (port 5173)');

    expect(
      describeBackgroundTask({
        command: 'py -3.13 -u tools/demo-showcase/serve_showcase.py --host 127.0.0.1 --port 8789 --verbose',
        label: 'py -3.13 -u tools/demo-showcase/serve_showcase.py --host 127.0.0.1 --port 8789…',
      }),
    ).toBe('Local preview server (port 8789)');
  });
});

describe('describeToolAction', () => {
  it('turns common tools and raw paths or code into plain English', () => {
    expect(describeToolAction('read_file', 'src-tauri/src/session_link.rs')).toBe('Reading session_link.rs');
    expect(describeToolAction('write_file', '/workspace/demo-app/src/theme.ts')).toBe('Writing theme.ts');
    expect(describeToolAction('patch', 'src/lib/subagentView.ts')).toBe('Editing subagentView.ts');
    expect(describeToolAction('search_files', 'src/**/*.ts\n  __init__')).toBe('Searching files');
    expect(describeToolAction('search_files', 'reconnect')).toBe('Searching for reconnect');
    expect(describeToolAction('terminal', 'pnpm run test')).toBe('Running tests');
    expect(describeToolAction('execute_code', 'import sqlite3\ncon = sqlite3.connect(...)')).toBe('Running a script');
    expect(describeToolAction('execute_code', '# Summarize benchmark rows\nimport json')).toBe('Summarize benchmark rows');
    expect(describeToolAction('browser_exec', '# Opening settings page\ngoto_url(...)')).toBe('Opening settings page');
    expect(describeToolAction('web_search', 'enterprise agent governance benchmarks'))
      .toBe('Searching the web: enterprise agent governance benchmarks');
    expect(describeToolAction('web_extract', 'https://docs.example.com/guide')).toBe('Reading docs.example.com');
    expect(describeToolAction('mcp__sandbox__remote_computer_click', '{}')).toBe('Using remote desktop');
    expect(describeToolAction('mcp__inventory__workstation_list', '{}')).toBe('Using Inventory');
    expect(describeToolAction('mcp__tracker__list_items', '{}')).toBe('Using Tracker');
  });
});

describe('describeProcessCompleteNotice', () => {
  it('names each finished command in a batched process_complete notice', () => {
    const batchText = [
      '[IMPORTANT: 2 background process results arrived while this session was busy.]',
      '',
      '[IMPORTANT: Background process proc_aaa completed normally (exit code 0).',
      'Command: ssh buildbox /opt/venv/bin/python /workspace/demo/draft.py /workspace/demo && scp buildbox:/workspace/demo/out.txt .',
      'Output:',
      'DONE',
      ']',
      '',
      '[IMPORTANT: Background process proc_bbb completed normally (exit code 0).',
      "Command: codex exec -m model-a --ephemeral -s read-only -o /tmp/qa.md 'Check layout'",
      'Output:',
      'OK',
      ']',
    ].join('\n');

    expect(describeProcessCompleteNotice(batchText, '2 Background Processes Finished')).toBe(
      '2 background tasks finished: Running draft script on buildbox, Running Codex task',
    );
  });

  it('names a single finished or failed task cleanly', () => {
    const singleOk = [
      '[IMPORTANT: Background process proc_aaa completed normally (exit code 0).',
      'Command: pnpm run build',
      'Output:',
      'done',
      ']',
    ].join('\n');
    expect(describeProcessCompleteNotice(singleOk, 'Background Process Finished: pnpm run build')).toBe(
      'Background task finished: Building project',
    );

    const singleFail = [
      '[IMPORTANT: Background process proc_bbb exited with exit code 1.',
      'Command: pnpm run test',
      'Output:',
      '1 failed',
      ']',
    ].join('\n');
    expect(describeProcessCompleteNotice(singleFail, 'Background Process Finished: pnpm run test')).toBe(
      'Background task failed: Running tests',
    );
  });

  it('collapses duplicate labels and supports live title-only notices', () => {
    const dupes = [
      '[IMPORTANT: Background process proc_1 completed normally (exit code 0).',
      'Command: py -3.13 scripts/motion.py node-a',
      ']',
      '[IMPORTANT: Background process proc_2 completed normally (exit code 0).',
      'Command: py -3.13 scripts/motion.py node-b',
      ']',
    ].join('\n');
    expect(describeProcessCompleteNotice(dupes, '2 Background Processes Finished')).toBe(
      '2 background tasks finished: Running motion script (×2)',
    );

    expect(describeProcessCompleteNotice('', "Background Process Finished: codex exec -m model-a 'QA'")).toBe(
      'Background task finished: Running Codex task',
    );
  });
});
