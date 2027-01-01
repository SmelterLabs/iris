/**
 * Plain-language scope notes for the wider approval choices (`session` and `always`), grounded in
 * what Hermes actually persists and in what the gateway sent on this request.
 *
 * When the payload does not prove how narrow or wide a grant is, this module stays general and
 * never claims a choice covers "only this command" without evidence.
 */

import { approvalSummary } from './approvalSummary';
import type { RunApprovalRequest } from './types';

export type WideApprovalChoice = 'session' | 'always';

export interface ApprovalScopeNote {
  choice: WideApprovalChoice;
  label: 'Allow Session' | 'Always Allow';
  detail: string;
}

type ApprovalScopeInput = Pick<
  RunApprovalRequest,
  'tool' | 'command' | 'description' | 'reason' | 'why' | 'choices'
>;

/** Exact Hermes sentence from `approval/tool_policy.py` for an `approvals.tools` ask rule. */
const EXACT_TOOL_POLICY_RE =
  /^approvals\.tools rule .+ asks before this call; approving covers only these exact arguments$/;

/** Exact Hermes prefix from `tools/builtin/files/guards.py` for class-keyed protected file writes. */
const PROTECTED_FILE_WRITE_RE = /^Write to (?:SSH client config|shell startup) file\(s\): /;

/** Synthetic display targets emitted by `request_tool_approval` or write gates when no diff was built. */
const SYNTHETIC_TARGET_RE = /^(?:<[^>]+>\s*\(plugin approval rule\)|Changed by a plugin;|<write to [^>]+>$)/i;

/** Whole-script tools whose `session`/`always` key in `approval/gate.py` is the tool name itself. */
const SCRIPT_TOOLS = ['execute_code', 'browser_exec'] as const;

function scriptToolName(approval: ApprovalScopeInput): (typeof SCRIPT_TOOLS)[number] | null {
  const tool = approval.tool?.trim();
  for (const name of SCRIPT_TOOLS) {
    if (tool === name) return name;
  }
  const desc = approval.description?.trim() ?? '';
  const cmd = approval.command?.trim() ?? '';
  for (const name of SCRIPT_TOOLS) {
    if (desc.startsWith(`${name} script execution.`) || cmd.startsWith(`${name} <<'PY'\n`)) {
      return name;
    }
  }
  return null;
}

/**
 * What one matched grant covers, read only from signals the gateway sent on this request.
 */
function scopeSubject(approval: ApprovalScopeInput): string {
  // Script tools (`execute_code`, `browser_exec`): Hermes keys the grant on the tool name itself,
  // so Session/Always covers every script run by that tool, not just this snippet.
  const scriptTool = scriptToolName(approval);
  if (scriptTool) {
    return `all ${scriptTool} scripts`;
  }

  const desc = approval.description?.trim() ?? '';
  const cmd = approval.command?.trim() ?? '';

  // Per-tool `approvals.tools` ask rule: Hermes binds the grant to the exact tool + arguments.
  if (EXACT_TOOL_POLICY_RE.test(desc)) {
    return 'this exact call with these arguments';
  }

  // Class-keyed protected file writes (`ssh_config_write` / `shell_rc_write` or verified write).
  if (PROTECTED_FILE_WRITE_RE.test(desc) || approvalSummary(approval) !== null) {
    return 'writes to this kind of protected file';
  }

  // Dangerous terminal commands: Hermes saves the matched dangerous-command pattern (not only
  // this single command) in the session grant or `command_allowlist`.
  const tool = approval.tool?.trim() ?? '';
  if (tool === 'terminal') {
    return 'this kind of command';
  }
  if (!tool && cmd && !SYNTHETIC_TARGET_RE.test(cmd) && Boolean(approval.why?.trim())) {
    return 'this kind of command';
  }

  // Plugin-escalated calls, connected-app actions, schedule cards, MCP consents, or payloads
  // without enough signal: stay honest and general.
  return 'matching requests like this';
}

/**
 * Scope notes for the wider choices offered on `approval`, in narrow-to-wide order (`session`,
 * then `always`). Returns an empty array when neither is offered.
 */
export function approvalScopeNotes(approval: ApprovalScopeInput): ApprovalScopeNote[] {
  const offered = new Set(approval.choices);
  const notes: ApprovalScopeNote[] = [];
  const subject = scopeSubject(approval);

  if (offered.has('session')) {
    notes.push({
      choice: 'session',
      label: 'Allow Session',
      detail: `${subject}, in this chat.`,
    });
  }
  if (offered.has('always')) {
    notes.push({
      choice: 'always',
      label: 'Always Allow',
      detail: `${subject}, in every chat with this agent, from now on.`,
    });
  }
  return notes;
}
