import { AIMessage, HumanMessage, ToolMessage, type BaseMessage, type SystemMessage } from '@langchain/core/messages';
import { pageLines } from '../../validation/observation';
import type { AgentContext } from '../../types';
import type { TranscriptEntry } from '../../messages/service';
import { defangTags, splitUserTextAndAttachments } from '../../messages/utils';
import { linksLikeTask, conditionCues, unmatchedRequirements } from '../../validation/done-evidence';
import { renderTodos } from '../../types';

/**
 * Navigator tool turns sent as real messages: at least MIN_RECENT_TURNS, from a boundary that moves only every TURN_BLOCK
 * turns. Between moves each call's messages extend the previous call's, so providers can reuse the cached prefix (a
 * sliding window changed the prompt right after the task on every step). Older turns are summarized as text.
 */
const MIN_RECENT_TURNS = 3;
const TURN_BLOCK = 8;
const EARLIER_STEPS_CHARS = 1500;
const PLANNER_STEPS_CHARS = 16_000;
/** The planner's oldest steps leave this many at a time, so the start of its list stays the same bytes between drops. */
const PLANNER_STEPS_BLOCK = 10;
const STEP_TEXT_CHARS = 200;
const FINDINGS_CHARS = 1500;
/** Room for older findings shown as their claim only, past the budget for whole findings. */
const FINDINGS_CLAIMS_CHARS = 2500;
/** Research keeps many sourced findings, each with its quote and address; its answer is written from them. */
const RESEARCH_FINDINGS_CHARS = 8000;
/** The agent's own notes, and how many of the latest are kept; it is a scratchpad, not the task's output. */
const NOTES_CHARS = 1200;
const NOTES_KEPT = 20;
/** The visited-and-dead-end ledger; about 400 tokens, the budget P3 sets for it. */
const LEDGER_CHARS = 1600;
/** The states the planner can return to with go_to_url. */
const RETURN_POINTS_CHARS = 500;

interface ToolTurn {
  kind: 'turn';
  ai: AIMessage;
  results: ToolMessage[];
}

type TranscriptItem = { kind: 'user'; message: BaseMessage } | ToolTurn;

function oneLine(text: string, maxChars: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars)}…` : flat;
}

function isComplete(turn: ToolTurn): boolean {
  const answered = new Set(turn.results.map(result => result.tool_call_id));
  const calls = turn.ai.tool_calls ?? [];
  return calls.length > 0 && calls.length === turn.results.length && calls.every(call => !!call.id && answered.has(call.id));
}

/** User messages and complete tool turns, in order. Entries from older versions and incomplete turns are skipped. */
function readTranscript(entries: TranscriptEntry[]): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  for (const { message, type } of entries) {
    if (type === 'task' || type === 'human_answer' || type === 'system_note') {
      items.push({ kind: 'user', message });
    } else if (type === 'turn_ai' && message instanceof AIMessage) {
      items.push({ kind: 'turn', ai: message, results: [] });
    } else if (type === 'turn_tool' && message instanceof ToolMessage) {
      const last = items[items.length - 1];
      if (last?.kind === 'turn') last.results.push(message);
    }
  }
  return items.filter(item => item.kind === 'user' || isComplete(item));
}

/**
 * One line per tool turn (actions, results, memory); the newest lines are kept within the budget. With `block`, the
 * oldest leave that many at a time: one more dropped line on every call changed the start of the list, and nothing
 * after it could be cached (live, 8% of a planner's text was shared with the call before).
 */
export function renderTurnsAsText(turns: Array<{ ai: AIMessage; results: ToolMessage[] }>, maxChars: number, block = 1): string {
  const lines = turns.map(({ ai, results }) => {
    const resultById = new Map(
      results.map(result => [result.tool_call_id, typeof result.content === 'string' ? result.content : JSON.stringify(result.content)]),
    );
    let memory = '';
    const actions = (ai.tool_calls ?? []).map(call => {
      const args = { ...(call.args as Record<string, unknown>) };
      if (!memory && typeof args.memory === 'string') memory = args.memory;
      delete args.memory;
      return `${call.name} ${JSON.stringify(args)} → ${oneLine(resultById.get(call.id ?? '') ?? '', STEP_TEXT_CHARS)}`;
    });
    return `- ${actions.join('; ')}${memory ? ` (memory: ${oneLine(memory, STEP_TEXT_CHARS)})` : ''}`;
  });

  let from = lines.length;
  let used = 0;
  while (from > 0 && used + lines[from - 1].length + 1 <= maxChars) used += lines[--from].length + 1;
  const whole = Math.ceil(from / block) * block;
  if (whole < lines.length) from = whole;
  return [...(from > 0 ? [`- ...${from} earlier steps omitted`] : []), ...lines.slice(from)].join('\n');
}

/** YYYY-MM-DD HH:mm in the browser's time zone. */
export function localDateTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The weekday and the months around, spelled out: on 25 December a small model took "next month" for February. */
export function relativeDates(date: Date): string {
  const month = (offset: number) => new Date(date.getFullYear(), date.getMonth() + offset, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  return `a ${date.toLocaleDateString('en-US', { weekday: 'long' })}; last month was ${month(-1)}, next month is ${month(1)}`;
}

function withHeader(state: HumanMessage, header: string): HumanMessage {
  if (!header) return state;
  if (typeof state.content === 'string') return new HumanMessage(`${header}\n\n${state.content}`);
  return new HumanMessage({ content: [{ type: 'text', text: `${header}\n\n` }, ...state.content] });
}

export class ContextBuilder {
  /**
   * The date and the page the task started on: true for the whole task, so they belong in the prefix a provider can
   * cache, not in the last message, which is rebuilt every call. Rendered once per task and reused byte for byte —
   * `localDateTime(new Date())` in the tail changed the last message every minute for no gain, and the planner reads
   * the date before any page date anyway (one called last year's dates "future").
   */
  private static runStamp(context: AgentContext): string {
    if (context.runStamp?.url !== context.taskStartUrl) {
      const today = `[TODAY]\n${localDateTime(new Date())}, ${relativeDates(new Date())}. Dates before it are in the past, whatever your own knowledge suggests.`;
      const startedOn = context.taskStartUrl ? `\n\n[TASK STARTED ON]\n${context.taskStartUrl}` : '';
      context.runStamp = { url: context.taskStartUrl, text: `${today}${startedOn}` };
    }
    return context.runStamp.text;
  }

  private static formatLinesWithBudget(lines: string[], maxChars: number): string {
    let result = '';
    for (let i = 0; i < lines.length; i++) {
      const line = `${lines[i]}\n`;
      if (result.length + line.length > maxChars) {
        result += `... and ${lines.length - i} more items [truncated due to token budget]`;
        break;
      }
      result += line;
    }
    return result.trim();
  }

  /** Non-empty blocks shown above the browser state. */
  private static stateSections(context: AgentContext, actor: 'planner' | 'navigator'): string[] {
    const sections: string[] = [];
    const addList = (title: string, lines: string[], maxChars: number) => {
      if (lines.length > 0) sections.push(`[${title}]\n${this.formatLinesWithBudget(lines, maxChars)}`);
    };

    addList('COMPLETED EARLIER TASKS', context.taskArchive.getRecords().map(record => `- "${record.goal}" → ${record.outcome}`), 900);

    const contract = context.currentContract;
    const contractBlock = contract
      ? [
        '[CURRENT PLAN]',
        `goal: ${contract.goal}`,
        `phase: ${contract.macroObjective}`,
        `success condition: ${contract.successCondition}`,
      ].join('\n')
      : '';
    if (contractBlock) sections.push(contractBlock);
    // The schema says to omit it, and 96 of 96 later plans on 30 live tasks wrote it out again for nothing.
    if (actor === 'planner' && context.brief) sections.push('[BRIEF]\nalready kept from the first plan: leave the brief argument out');
    addList(
      'REQUIREMENTS',
      (context.requirements ?? []).map(item => `- ${item.status}: ${item.requirement}${item.evidence ? ` (${oneLine(item.evidence, 120)})` : ''}`),
      // Room for a full list: the planner has to repeat all of it, and one it cannot see is one it drops.
      3200,
    );
    if (actor === 'planner' && context.nSteps > 0 && (context.requirements ?? []).length === 0) {
      const cues = conditionCues(splitUserTextAndAttachments(context.messageManager?.latestTask?.() ?? '').userText);
      if (cues.length > 0) {
        sections.push(`[REQUIREMENTS]\nnone listed, but the request says ${cues.map(cue => `"${cue}"`).join(', ')}: list each condition of the request in requirements, with its status`);
      }
    }

    // The navigator has each action's result as a tool message; the validation summary would repeat it.
    const progressLines = actor === 'planner' ? (context.validatedProgress ?? []).slice(-12).map(record => `- ${record.status}: ${record.summary}`) : [];
    const validatedBlock = progressLines.length > 0
      ? `[VALIDATED PROGRESS]\n${this.formatLinesWithBudget(progressLines, 1000)}`
      : '';
    if (validatedBlock) sections.push(validatedBlock);

    // What the navigator put to the page and the page confirmed. As one step among many it was passed over: live, "the second
    // stop is X" was confirmed with its quote and the plan right after it answered with the second item of another list.
    if (actor === 'planner') {
      const confirmed = (context.assertions ?? []).filter(item => item.passed).slice(-4);
      addList(
        'QUOTES FOUND ON THE PAGE (the answer must agree with these, but a quote being there does not prove its claim: check it is the figure, row, list or option the task means)',
        confirmed.map(item => `- ${oneLine(item.claim, 240)} — "${oneLine(item.evidence, 160)}"`),
        1600,
      );
    }

    const alike = linksLikeTask(context);
    if (alike.length > 0) sections.push(`[WORDED LIKE THE TASK]\n${defangTags(alike.join('; '))}: consider it before a narrower or broader link.`);

    // Told "this control most likely did nothing" about a click whose effect came a second later, a live run gave up on it.
    if (context.quietClick && context.promptState && pageLines(context.promptState) !== context.quietClick) {
      sections.push('[CORRECTION]\nThe page did change after your last click, later than its result says: read it below before deciding that the click failed.');
    }

    // What this page cannot do: pending requirements no filter, sort or facet here matches, read off the page itself
    // rather than guessed at. The route that led here keeps the same note, so it is still there after the page is left.
    if (actor === 'planner' && context.options.reportMissingControls) {
      const missing = unmatchedRequirements(context, context.requirements ?? []);
      if (missing.length > 0) {
        context.ledger?.noControl(context.promptState?.url ?? '', missing);
        sections.push(`[PAGE CONTROLS]\nthis page offers no control for: ${missing.join('; ').slice(0, 400)}`);
      }
    }

    // Is the task moving or going round: counted by the harness, because a model asked to judge its own progress
    // cannot (Magentic-One asks the model; we answer it with numbers, which works whatever the model).
    if (actor === 'planner' && context.ledger) {
      const requirements = context.requirements ?? [];
      const applied = requirements.filter(item => item.status === 'applied').length;
      sections.push(`[PROGRESS]\n${context.ledger.progressLine(context.nSteps, (context.findings ?? []).length, applied, requirements.length)}`);
    }

    // Saved findings, newest first into the budget, shown oldest first. Findings are the task's output, so an older one
    // that does not fit whole keeps its claim and address without its quote (the quote was checked against the page when
    // it was saved); dropping it made a ten-page count answer from the last five pages (live E8 said 7 for 9).
    const findings: string[] = [];
    let used = 0;
    const saved = context.findings ?? [];
    const findingsBudget = context.options?.research ? RESEARCH_FINDINGS_CHARS : FINDINGS_CHARS;
    for (let i = saved.length - 1; i >= 0; i--) {
      const full = `- ${saved[i].trim()}`.slice(0, findingsBudget);
      const line =
        used + full.length + 1 <= findingsBudget
          ? full
          : `- ${saved[i].trim().replace(/ — "[\s\S]*" — (https?:\/\/\S+)$/, ' — $1')}`.slice(0, STEP_TEXT_CHARS);
      if (used + line.length + 1 > findingsBudget + FINDINGS_CLAIMS_CHARS) {
        findings.unshift(`- ...${i + 1} earlier findings omitted`);
        break;
      }
      findings.unshift(line);
      used += line.length + 1;
    }
    if (findings.length > 0) sections.push(`[FINDINGS]\n${findings.join('\n')}`);
    // The agent's working memory (task_notes), one block: every part of the task, done and not done (an answer that
    // drops one is the failure the checklist exists to stop), then its own notes, rendered before anything is dropped.
    const parts = renderTodos(context.todos ?? []);
    const notes = (context.notes ?? []).slice(-NOTES_KEPT).map(note => `- ${note}`);
    if (parts || notes.length > 0) {
      sections.push(
        [
          '[TASK NOTES]',
          ...(parts ? ['Parts of the task:', parts] : []),
          ...(notes.length > 0 ? ['Notes:', this.formatLinesWithBudget(notes, NOTES_CHARS)] : []),
        ].join('\n'),
      );
    }
    if (context.downloads?.size) sections.push(`[DOWNLOADS]\n${[...context.downloads.values()].map(line => `- ${line}`).join('\n')}`);

    // Where this task has already been and what it was refused: the block that stops it going round again.
    const ledger = context.ledger?.render(LEDGER_CHARS) ?? '';
    if (ledger) sections.push(`[ALREADY TRIED]\n${ledger}`);

    // The states worth coming back to. An address is the one checkpoint a live tab has: a chain of go_back never
    // returns to it (a reviewed run went back off the article with the answer and never found it again).
    const returns = actor === 'planner' ? context.ledger?.renderReturnPoints(context.activeObservation ?? null, RETURN_POINTS_CHARS) ?? '' : '';
    if (returns) {
      sections.push(`[RETURN POINTS]\nReach one again with go_to_url, not with go_back, and check the page still shows what is named here.\n${returns}`);
    }

    if (context.blockedState) sections.push(`[BLOCKED]\n${JSON.stringify(context.blockedState).slice(0, 700)}`);
    return sections;
  }

  /**
   * The messages for one model call: the static system prompt, the user's tasks and answers (plus, for the
   * navigator, its last tool turns), then one message with the context blocks and the current browser state.
   * The planner gets the steps as text so its packet never contains tool calls.
   * Stable content comes first so providers can cache the prefix.
   */
  public static buildContextPacket(
    context: AgentContext,
    systemMessage: SystemMessage,
    currentStateMessage: HumanMessage,
    actor: 'planner' | 'navigator' = 'navigator',
  ): BaseMessage[] {
    const items = readTranscript(context.messageManager.getTranscript());
    const turns = items.filter((item): item is ToolTurn => item.kind === 'turn');
    const firstRecent = Math.max(0, Math.floor((turns.length - MIN_RECENT_TURNS) / TURN_BLOCK) * TURN_BLOCK);
    const recentTurns = new Set<TranscriptItem>(actor === 'navigator' ? turns.slice(firstRecent) : []);

    const transcript: BaseMessage[] = [];
    for (const item of items) {
      if (item.kind === 'user') transcript.push(item.message);
      else if (recentTurns.has(item)) transcript.push(item.ai, ...item.results);
    }

    const sections = this.stateSections(context, actor);
    const olderTurns = turns.filter(turn => !recentTurns.has(turn));
    if (olderTurns.length > 0) {
      // The planner's list only grows at its end, so it goes first: with the prompt and the task it is the part a provider
      // can cache. Behind the plan and the requirements, which change every call, 157 of 160 live planner calls cached nothing.
      if (actor === 'planner') sections.unshift(`[Steps so far, oldest first]\n${renderTurnsAsText(olderTurns, PLANNER_STEPS_CHARS, PLANNER_STEPS_BLOCK)}`);
      else sections.push(`[Earlier steps]\n${renderTurnsAsText(olderTurns, EARLIER_STEPS_CHARS)}`);
    }
    // Plans, progress, findings and step summaries are model-written and may quote page text.
    const header = defangTags(sections.join('\n\n'));

    // The per-task stamp follows the system prompt in a message of its own: the prompt and the tools are then the same bytes
    // for every task, so a task can reuse what the one before it cached (live, the first two calls of a task reused nothing).
    return [systemMessage, new HumanMessage(this.runStamp(context)), ...transcript, withHeader(currentStateMessage, header)];
  }
}
