/**
 * One live voice call in an Iris chat.
 *
 * The vendor's voice model does the talking and has no tools. When the user asks for real work
 * it hands the request off; the call sends that as an ordinary turn in the open chat and reads
 * the turn's reply back to the voice, sentence by sentence, never over the user. Hanging up ends
 * the vendor session only: a turn still running finishes in the chat.
 *
 * The timing rules (when a reply may start, when a hand-off is the same request as the one
 * running, when the voice promised work and never handed it off) are those of the Hermes desktop
 * client, in the modules this one wires together.
 */
import { isRunTerminal } from '../runs';
import { extractMessageParts } from '../transcript';
import type { ActiveRunState, PersistedMessage } from '../types';
import { LiveVoiceCorrections, type PendingVoiceResponse } from './corrections';
import { LiveFinishedNote } from './finishedNote';
import { VoiceFloor } from './floor';
import { VoiceLiveSession } from './gptLive';
import { voiceFinishedNote, voiceProgressNote, type VoiceTurnProgress } from './progress';
import { delegationPrompt, delegationTurn, requestKey } from './prompt';
import { replySentences, SpokenLedger, unheardAnswerContext } from './reply';
import { capSpokenReply, cutReplyClosing } from './replyLength';
import { sanitizeTextForSpeech } from './speechText';
import { isVoiceStatusQuestion, isVoiceStopCommand, withoutStatusQuestions } from './stopWord';
import {
  type LiveAuthFallback,
  type LiveEngineMode,
  type LiveHistoryMessage,
  type LiveTranscriptFragment,
  toLiveHistory,
  type VoiceLiveDelegationOptions,
  type VoiceLiveHandlers,
  type VoiceLiveTransport,
  wrapUpLine,
} from './types';

/** How long an accepted hand-off may sit before the chat shows its turn running. */
const SUBMIT_SETTLE_GRACE_MS = 15_000;
const IDLE_SETTLE_MS = 1_500;
/** Idle hold after a steer: the turn takes the note at its next step and may write on. */
const STEER_SETTLE_MS = 4_000;
/** Quiet after the user's last words before the utterance is judged as a whole. */
const UTTERANCE_SETTLE_MS = 1_500;
/** A bare stop phrase hangs up only when nothing follows it for this long. */
const STOP_FOLLOW_UP_MS = 1_500;
/** GPT-Live cancels its own spoken acknowledgement on any note, so the first one waits. */
const PROGRESS_NOTE_HOLD_MS = 2_500;
/** Quiet between two stretches of the voice's words that makes the second a new caption line. */
const CAPTION_LINE_GAP_MS = 1_200;
const TICK_MS = 200;

export type VoiceCallStatus = 'idle' | 'connecting' | 'listening' | 'speaking' | 'working' | 'needs-you';

/** Why a call is not running, shown beside the voice button until the next call. */
export interface VoiceCallNotice {
  kind: 'error' | 'info';
  text: string;
}

/** The chat a call talks to. Read live: the chat's turn changes under a running call. */
export interface VoiceCallHost {
  agentId: string;
  /** Recent text turns of the chat, so the voice knows what was said before the call. */
  seedHistory(): Promise<LiveHistoryMessage[]>;
  /** Send what the user said as a turn; `voiceContext` is the spoken exchange, for the model. */
  submit(text: string, voiceContext: string): Promise<void>;
  /** Add what the user said to the running turn. Rejects when the turn has ended. */
  steer(text: string): Promise<void>;
  /** Stop the running turn. */
  stop(): Promise<void>;
}

const ENGINE_NAME: Record<LiveEngineMode, string> = {
  'elevenlabs-live': 'ElevenLabs',
  'gemini-live': 'Gemini Live',
  'gpt-live': 'GPT-Live',
  'grok-live': 'Grok Voice',
};

const ENDED: Record<string, string> = {
  '': 'The voice service ended the call.',
  closed: 'The voice service ended the call.',
  connection_lost: 'The connection to the voice service was lost.',
  session_limit: 'The call reached the voice service\'s time limit.',
};

/** A failure in its own words: a command's refusal arrives as text, anything else as an Error. */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function microphoneError(error: DOMException): string {
  if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
    return 'Iris is not allowed to use the microphone. Allow it for Iris and for desktop apps in your system settings, then try again.';
  }
  if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') {
    return 'No microphone was found.';
  }
  if (error.name === 'NotSupportedError') {
    return 'This window cannot capture a microphone.';
  }
  return 'The microphone could not be opened. Another app may be using it.';
}

function fallbackNotice(fallback: LiveAuthFallback, engine: string): string {
  const why = fallback.reason === 'quota' ? 'its allowance is used up' : 'it did not accept the call';
  return fallback.to === 'api_key'
    ? `${engine} is running on your API key for this call, billed per minute: your subscription was tried first and ${why}.`
    : `${engine} moved to another credential for this call because ${why}.`;
}

/** The turn's reply as the call voices it: each stretch of text, and how many steers precede it. */
export function runResponse(run: ActiveRunState | null, consumedRunId: null | string): null | PendingVoiceResponse {
  if (!run || run.runId === consumedRunId) return null;
  let corrections = 0;
  const bubbles: PendingVoiceResponse['bubbles'][number][] = [];
  for (const part of run.parts) {
    if (part.kind === 'steer') corrections += 1;
    if (part.kind === 'text' && part.text.trim()) {
      bubbles.push({
        correction: corrections,
        id: `${run.runId}:${part.id}`,
        text: part.text,
        ...(part.at === undefined ? {} : { startedAt: part.at / 1000 }),
      });
    }
  }
  const first = bubbles[0];
  if (!first) return null;
  return {
    bubbles,
    corrections,
    id: first.id,
    pending: !isRunTerminal(run.status),
    text: bubbles.map((bubble) => bubble.text).join('\n\n'),
  };
}

/** A chat's stored messages as the text turns a new call is seeded with. */
export function historyFromMessages(messages: PersistedMessage[]): LiveHistoryMessage[] {
  return toLiveHistory(
    messages.flatMap((message) =>
      message.role === 'user' || message.role === 'assistant'
        ? [{ role: message.role, text: extractMessageParts(message.display_content ?? message.content).text }]
        : [],
    ),
  );
}

/** How far the turn has got, for the voice's quiet status note. */
export function runProgress(run: ActiveRunState | null): null | VoiceTurnProgress {
  if (!run) return null;
  const running = run.toolCalls.filter((call) => call.status === 'running').at(-1);
  const commentary = run.interim.at(-1);
  return {
    stepsDone: run.toolCalls.filter((call) => call.status !== 'running').length,
    tool: running ? { name: running.tool } : null,
    ...(commentary ? { commentary } : {}),
  };
}

export class VoiceCall {
  status = $state<VoiceCallStatus>('idle');
  muted = $state(false);
  /** The user's words of the utterance under way, as the voice service heard them. */
  heard = $state('');
  /** The line the voice is saying: its own words, or the reply it is reading out. */
  said = $state('');
  notice = $state<null | VoiceCallNotice>(null);
  readonly engine: LiveEngineMode = 'gpt-live';

  private readonly host: VoiceCallHost;
  /** The chat's latest turn, as `observeRun` last saw it. */
  private run: ActiveRunState | null = null;
  private session: null | VoiceLiveTransport = null;
  /** Bumped by every start and end, so a start that lost the race closes its session. */
  private epoch = 0;
  private starting = false;
  private delegation: null | string = null;
  private timer: null | number = null;
  /** The turn whose reply is not this call's to voice: the one a newer request replaced, or the
   *  one already voiced. */
  private consumedRunId: null | string = null;
  private floor = new VoiceFloor();
  private readonly ledger = new SpokenLedger();
  private readonly corrections = new LiveVoiceCorrections();
  private readonly finishedNote = new LiveFinishedNote({
    delegating: () => this.delegation !== null,
    floorFree: (now) => this.floor.free(now),
    session: () => this.session,
  });
  private speaking = false;
  /** When the voice's last words arrived, and whether it was reading a reply out. */
  private saidAt = 0;
  private saidRelayed = false;
  private utterance = '';
  private utteranceId = 0;
  private utteranceTimer: null | number = null;
  private stopTimer: null | number = null;
  /** The voice service's request the running hand-off was sent for (`requestKey`). */
  private runningRequest: null | string = null;
  private turnObserved = false;
  /** The hand-off (by its `generation`) that is on its way to the chat and not accepted yet: a
   *  new chat is created first, which can take a while. A newer hand-off or a cancel ends it. */
  private sendingGeneration: null | number = null;
  /** Sent while the replaced turn still ran: its activity is not this request's. */
  private awaitingFreshTurn = false;
  private idleSince: null | number = null;
  private idleHoldMs = IDLE_SETTLE_MS;
  private submittedAt = 0;
  private progressNote: null | string = null;
  private sentNote: null | string = null;
  private doneNoted: null | string = null;
  private lastProgressAt = 0;
  /** Bumped by every hand-off: a refused steer must not resubmit after a newer request. */
  private generation = 0;
  /** This call has handed Hermes a task: a status question is about it. */
  private taskInCall = false;
  /** The last user words a hand-off took; a later request must not repeat them. */
  private delegatedThrough: LiveTranscriptFragment | null = null;
  /** The reply is being read: later sentences follow without waiting for silence. */
  private resultFlowing = false;
  /** The request the user was told about (an approval or a question waiting in the chat). */
  private askedFor: null | string = null;

  constructor(host: VoiceCallHost) {
    this.host = host;
  }

  get active(): boolean {
    return this.status !== 'idle';
  }

  get engineName(): string {
    return ENGINE_NAME[this.engine];
  }

  /**
   * The chat's live turn changed; null when it shows none. A finished turn is kept: the chat
   * stops showing it live once it is stored, and its reply is still this call's to read out.
   * A turn that disappears while running was dismissed, and counts as ended.
   */
  observeRun(run: ActiveRunState | null): void {
    if (run) this.run = run;
    else if (this.run && !isRunTerminal(this.run.status)) this.run = { ...this.run, status: 'interrupted' };
  }

  private busy(): boolean {
    return this.run !== null && !isRunTerminal(this.run.status);
  }

  private response(): null | PendingVoiceResponse {
    return runResponse(this.run, this.consumedRunId);
  }

  private consume(): void {
    this.consumedRunId = this.run?.runId ?? null;
  }

  private setDelegation(id: null | string): void {
    this.delegation = id;
    this.corrections.requestChanged();
    if (id && this.timer === null) {
      this.timer = window.setInterval(() => this.tick(), TICK_MS);
    }
    if (!id && this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
  }

  private refreshStatus(): void {
    if (!this.session) {
      this.status = 'idle';
      return;
    }
    const run = this.run;
    const waiting = this.delegation !== null && Boolean(run?.pendingApproval || run?.pendingQuestion);
    if (this.speaking) this.status = 'speaking';
    else if (waiting) this.status = 'needs-you';
    else if (this.delegation) this.status = 'working';
    else this.status = 'listening';
  }

  /** The sentences of a finished answer the voice never got to say (it waited for quiet). */
  private unheardFinishedAnswer(): string[] {
    const response = this.corrections.speakable(this.response());
    if (!response || response.pending || this.busy()) return [];
    return this.ledger.unsaid(replySentences(response.text, { final: true, sealed: true }));
  }

  /** The request was replaced: nothing of its reply is said from here. */
  private forgetUnsaid(): void {
    this.ledger.clear();
    this.session?.dropQueuedSpeech?.();
  }

  private clearTimers(): void {
    for (const timer of [this.utteranceTimer, this.stopTimer]) {
      if (timer !== null) window.clearTimeout(timer);
    }
    this.utteranceTimer = null;
    this.stopTimer = null;
  }

  /** Hang up. A turn the call started keeps running in the chat. */
  end(): void {
    this.epoch += 1;
    this.starting = false;
    this.clearTimers();
    this.utterance = '';
    this.finishedNote.cancel();
    const session = this.session;
    this.session = null;
    this.setDelegation(null);
    this.sendingGeneration = null;
    this.ledger.clear();
    this.speaking = false;
    session?.close();
    this.muted = false;
    this.heard = '';
    this.said = '';
    this.status = 'idle';
  }

  toggleMute(): void {
    this.muted = !this.muted;
    this.session?.setMuted(this.muted);
  }

  async start(): Promise<void> {
    if (this.session || this.starting) return;
    const agentId = this.host.agentId;
    this.starting = true;
    const epoch = ++this.epoch;
    this.notice = null;
    this.status = 'connecting';
    // Whatever an earlier call saw belongs to another chat; this chat's turn is observed anew.
    this.run = null;
    const history = await this.host.seedHistory().catch((): LiveHistoryMessage[] => []);
    if (this.epoch !== epoch) return;

    const floor = new VoiceFloor();
    this.floor = floor;
    this.taskInCall = false;
    this.delegatedThrough = null;
    this.consume();

    const current = () => this.session === session;
    const whileCurrent =
      <A extends unknown[]>(callback: (...args: A) => void) =>
      (...args: A) => {
        if (current()) callback(...args);
      };

    /** Add what the user said to the running turn; when the turn cannot take it, send it anew. */
    const noteRunningTurn = (prompt: string, generation: number, submit: () => void) => {
      this.idleHoldMs = STEER_SETTLE_MS;
      return this.host.steer(prompt).then(
        () => {
          if (this.generation === generation) {
            this.corrections.asideJoined(runProgress(this.run)?.stepsDone);
          }
        },
        () => {
          if (current() && this.generation === generation) submit();
        },
      );
    };

    const asideView = {
      contextWindow: () => session.contextWindow(),
      generation: () => this.generation,
      live: current,
      quietFor: (now: number) => floor.quietFor(now),
      speaking: () => this.speaking,
      taskOpen: () => this.delegation !== null,
    };

    /** A status question about this call's task is the voice's to answer from its notes, never a
     *  turn: one would interrupt the task, or answer it a second time once it is done. */
    const asksStatus = (prompt: string, action: VoiceLiveDelegationOptions['action']) =>
      action !== 'cancel' && this.taskInCall && isVoiceStatusQuestion(prompt);

    /** Not a turn: a status question, or a hand-off with nothing the user said (the voice
     *  sometimes hands off words of its own). */
    const notForHermes = (prompt: string, action: VoiceLiveDelegationOptions['action']) =>
      (action !== 'cancel' && !prompt) || asksStatus(prompt, action);

    const withoutTaskStatus = (prompt: string, action: VoiceLiveDelegationOptions['action']) =>
      (action !== 'cancel' && this.taskInCall && withoutStatusQuestions(prompt)) || prompt;

    const handlers: VoiceLiveHandlers = {
      onAuthFallback: whileCurrent((fallback) => {
        this.notice = { kind: 'info', text: fallbackNotice(fallback, this.engineName) };
      }),
      onTranscript: whileCurrent((fragment) => {
        if (fragment.speaker !== 'user') {
          const now = Date.now();
          const relayed = fragment.relayed === true;
          if (now - this.saidAt > CAPTION_LINE_GAP_MS || relayed !== this.saidRelayed) this.said = '';
          this.saidAt = now;
          this.saidRelayed = relayed;
          this.said += fragment.text;
          return;
        }
        floor.userHeard(Date.now());
        this.resultFlowing = false;
        this.finishedNote.send();

        const utterance = fragment.utterance ?? (this.utterance ? this.utteranceId : this.utteranceId + 1);
        if (utterance !== this.utteranceId) {
          this.utterance = '';
          this.heard = '';
        }
        this.utteranceId = utterance;
        this.corrections.userHeard(Boolean(this.utterance), Date.now());
        this.utterance += fragment.text;
        this.heard += fragment.text;
        this.said = '';

        // More words after a bare stop phrase: it was an interruption, not a hang-up.
        if (this.stopTimer !== null) {
          window.clearTimeout(this.stopTimer);
          this.stopTimer = null;
        }
        if (this.utteranceTimer !== null) window.clearTimeout(this.utteranceTimer);
        this.utteranceTimer = window.setTimeout(() => {
          this.utteranceTimer = null;
          const said = this.utterance;
          this.utterance = '';
          if (current() && isVoiceStopCommand(said)) {
            this.stopTimer = window.setTimeout(() => {
              this.stopTimer = null;
              if (current()) this.end();
            }, STOP_FOLLOW_UP_MS);
          }
        }, UTTERANCE_SETTLE_MS);
      }),
      onClosed: (reason) => {
        if (!current()) return;
        this.session = null;
        this.clearTimers();
        this.setDelegation(null);
        this.heard = '';
        this.said = '';
        this.status = 'idle';
        if (reason !== 'close_requested') {
          this.notice = { kind: 'error', text: ENDED[reason.trim()] ?? reason };
        }
      },
      onDelegation: async (delegationId, context, options) => {
        if (!current()) return;
        const heard = delegationPrompt(context, this.delegatedThrough);
        // The chat shows what the user said, never the voice's rewrite of it.
        const { prompt: said, restatement } = delegationTurn(
          heard,
          options?.request,
          session.userWordsSettled?.() === true,
        );
        const heardPrompt = withoutTaskStatus(said, options?.action);

        const ignored =
          options?.action === 'aside'
            ? !(await this.corrections.concernsTask(options.request ?? '', asideView))
            : notForHermes(heardPrompt, options?.action);
        if (ignored) {
          // The voice answered a status question itself: those words are handled. An aside that
          // is not about the task may be half of a new request, so it stays.
          if (options?.action !== 'aside') this.delegatedThrough = heard.through;
          return;
        }

        const generation = ++this.generation;

        if (options?.action === 'cancel') {
          this.delegatedThrough = heard.through;
          void this.host.stop().catch(() => undefined);
          this.setDelegation(null);
          this.forgetUnsaid();
          this.progressNote = null;
          this.sentNote = null;
          this.resultFlowing = false;
          this.refreshStatus();
          return;
        }

        // A hand-off whose request is a bare "stop" is "Stop. Actually, …" whose rest has not
        // transcribed yet: settle, then read the transcript again.
        const stopOnly = Boolean(heardPrompt) && isVoiceStopCommand(heardPrompt);
        let reread: null | ReturnType<typeof delegationPrompt> = null;
        if (stopOnly) {
          await new Promise((resolve) => window.setTimeout(resolve, UTTERANCE_SETTLE_MS));
          if (!current()) return;
          reread = delegationPrompt(session.contextWindow(), this.delegatedThrough);
        }
        const voiceContext = `${reread?.context ?? heard.context}${restatement}`;
        const prompt = reread ? reread.prompt : heardPrompt;
        this.delegatedThrough = (reread ?? heard).through;
        if (stopOnly && (!prompt || isVoiceStopCommand(prompt))) {
          this.end();
          return;
        }

        const request = requestKey(options?.request);

        const submit = () => {
          const superseding = this.busy();
          const unheard = this.unheardFinishedAnswer();
          const turnContext = unheard.length ? `${voiceContext}\n${unheardAnswerContext(unheard)}` : voiceContext;
          const superseded = this.response();

          this.setDelegation(delegationId);
          this.corrections.requestSuperseded(superseded);
          this.runningRequest = request;
          this.taskInCall = true;
          this.forgetUnsaid();
          this.progressNote = null;
          this.sentNote = null;
          this.askedFor = null;
          this.turnObserved = false;
          this.awaitingFreshTurn = superseding;
          this.idleHoldMs = IDLE_SETTLE_MS;
          this.idleSince = null;
          this.submittedAt = Date.now();
          floor.touch(this.submittedAt);
          this.lastProgressAt = 0;
          this.resultFlowing = false;
          this.consume();
          this.refreshStatus();
          // A newer request replaces a turn still running: stop it first, so the answer the
          // voice speaks is for what the user asked last.
          const stopped = superseding ? this.host.stop().catch(() => undefined) : Promise.resolve();
          this.sendingGeneration = generation;
          void stopped
            .then(() => this.host.submit(prompt, turnContext))
            .then(
              () => {
                if (this.sendingGeneration === generation) this.sendingGeneration = null;
              },
              (error: unknown) => {
                if (this.sendingGeneration !== generation) return;
                this.sendingGeneration = null;
                if (!current()) return;
                this.notice = { kind: 'error', text: `The request could not be sent: ${describe(error)}` };
                session.speak(delegationId, 'Sorry, I could not send that request.');
                this.setDelegation(null);
                this.refreshStatus();
              },
            );
        };

        // The same request again is the turn already running, never a newer one that replaces it.
        if (options?.action === 'ask' && request !== null && this.delegation && request === this.runningRequest) {
          return;
        }
        if ((options?.action === 'aside' || options?.action === 'steer') && this.busy() && this.delegation) {
          if (options.action === 'steer') this.forgetUnsaid();
          return noteRunningTurn(prompt, generation, submit);
        }
        submit();
      },
      onError: whileCurrent((message, fatal) => {
        this.notice = { kind: fatal ? 'error' : 'info', text: message };
      }),
      onUserSpeaking: whileCurrent((speaking) => {
        floor.userSpeakingChange(speaking, Date.now());
        if (speaking) {
          this.resultFlowing = false;
          this.finishedNote.send();
        }
      }),
      onSpeakingChange: whileCurrent((speaking) => {
        floor.mouthSpeakingChange(speaking, Date.now());
        this.speaking = speaking;
        this.corrections.voiceSpeaking(speaking, Date.now());
        this.refreshStatus();
      }),
    };

    const session: VoiceLiveTransport = new VoiceLiveSession(handlers, agentId);
    this.session = session;
    this.starting = false;
    this.muted = false;

    try {
      await session.start(history);
      if (!current() || this.epoch !== epoch) {
        session.close();
        return;
      }
      this.refreshStatus();
    } catch (error) {
      if (current()) this.session = null;
      session.close();
      if (this.epoch !== epoch) return;
      this.status = 'idle';
      this.notice = {
        kind: 'error',
        text: error instanceof DOMException ? microphoneError(error) : describe(error),
      };
    }
  }

  private trackBusy(): void {
    if (this.sendingGeneration === this.generation) {
      // Not accepted yet: nothing about the chat's turn says how this request is going.
      this.idleSince = null;
    } else if (this.busy()) {
      // Still the replaced turn: the new request has not started running yet.
      if (!this.awaitingFreshTurn) this.turnObserved = true;
      this.idleSince = null;
    } else {
      this.awaitingFreshTurn = false;
      this.idleSince ??= Date.now();
    }
  }

  private sendProgressNote(session: VoiceLiveTransport, delegationId: string): void {
    const progress = this.awaitingFreshTurn ? null : runProgress(this.run);
    const latest = progress && voiceProgressNote(progress);
    if (latest) this.progressNote = latest;
    const note = this.progressNote;
    // Changes only: the voice reads the newest note when asked, one per step is plenty.
    if (note && note !== this.sentNote && Date.now() - this.submittedAt >= PROGRESS_NOTE_HOLD_MS) {
      this.sentNote = note;
      session.think(delegationId, note);
    }
  }

  /** Before any reply: say once that the chat is waiting on the user, or a progress line on a
   *  long silence. Approving is done in the chat, never by voice. */
  private speakWhileWaiting(session: VoiceLiveTransport, delegationId: string, now: number, hasReply: boolean): void {
    const run = this.awaitingFreshTurn ? null : this.run;
    const waitingOn = run?.pendingApproval
      ? `approval:${run.pendingApproval.requestId ?? run.runId}`
      : run?.pendingQuestion
        ? `question:${run.pendingQuestion.requestId}`
        : null;
    if (waitingOn && waitingOn !== this.askedFor && this.floor.free(now)) {
      this.askedFor = waitingOn;
      session.speak(
        delegationId,
        run?.pendingApproval
          ? 'Hermes needs your approval before it can go on. The request is in the chat.'
          : 'Hermes has a question for you in the chat.',
      );
    }
    if (!hasReply && !waitingOn && this.ledger.empty && this.floor.progressDue(now, this.lastProgressAt)) {
      this.lastProgressAt = now;
      session.progress(delegationId, this.progressNote);
    }
  }

  /** Hand the reply's unsaid sentences over when the floor allows; true once the turn is settled. */
  private driveReply(
    session: VoiceLiveTransport,
    delegationId: string,
    response: PendingVoiceResponse,
    now: number,
    idleSettled: boolean,
  ): boolean {
    this.turnObserved = true;
    const final = !response.pending && !this.busy();

    // The voice may be asked how it is going before it says the answer: from now on it is done.
    if (final && this.doneNoted !== delegationId) {
      this.doneNoted = delegationId;
      session.think(delegationId, voiceFinishedNote(response.text, false));
    }

    // A long answer: its start is spoken, the rest stays in the chat.
    const capped = capSpokenReply(response.text, { streaming: !final });
    const unsaid = this.ledger.unsaid(
      replySentences(capped.text, { final: final || capped.cut, sealed: idleSettled || capped.cut }),
    );
    // Never over the user or the voice's own answer: unsaid sentences wait here for quiet.
    const mayRelease = this.resultFlowing ? !this.floor.userTalking(now) : this.floor.free(now);
    if (unsaid.length > 0 && mayRelease) {
      session.speak(delegationId, unsaid.join(' '));
      this.ledger.mark(unsaid);
      this.resultFlowing = true;
      this.corrections.resultHandedOff();
    }

    if (!final || !idleSettled || (unsaid.length > 0 && !mayRelease) || (capped.cut && !mayRelease)) {
      return false;
    }
    if (capped.ask) {
      // The reply asks the user something: said word for word and last.
      const pointer = wrapUpLine(capped.options.length > 0 ? 0 : capped.remainingItems);
      session.speak(delegationId, cutReplyClosing(capped, pointer));
    } else if (capped.cut) {
      session.wrapUp(delegationId, sanitizeTextForSpeech(response.text), capped.remainingItems);
    }
    this.consume();
    return true;
  }

  private tick(): void {
    const session = this.session;
    const delegationId = this.delegation;
    if (!session || !delegationId) return;

    this.trackBusy();
    const now = Date.now();
    // Idle must hold for a moment before the turn counts as over: a new chat is created on its
    // first message, and a steer may restart the writing.
    const idleSettled = this.idleSince !== null && now - this.idleSince >= this.idleHoldMs;
    const response = this.awaitingFreshTurn
      ? null
      : this.corrections.speakable(this.response(), {
          settled: idleSettled,
          steps: runProgress(this.run)?.stepsDone,
        });

    if (!response || response.pending || this.busy()) this.sendProgressNote(session, delegationId);
    this.speakWhileWaiting(session, delegationId, now, Boolean(response));
    this.refreshStatus();

    if (response) {
      if (this.driveReply(session, delegationId, response, now, idleSettled)) {
        this.setDelegation(null);
        this.finishedNote.schedule(session, delegationId, response.text);
        this.refreshStatus();
      }
      return;
    }

    // The accepted request lags: give the turn time to be seen running before reading "idle and
    // no reply" as a finished turn.
    if (idleSettled && (this.turnObserved || now - this.submittedAt > SUBMIT_SETTLE_GRACE_MS)) {
      const failed = this.run;
      if (failed && failed.runId !== this.consumedRunId && failed.status === 'failed' && this.ledger.empty) {
        session.speak(delegationId, 'Sorry, that request failed. The details are in the chat.');
      }
      this.setDelegation(null);
      if (this.ledger.empty) this.finishedNote.schedule(session, delegationId, null);
      this.refreshStatus();
    }
  }
}
