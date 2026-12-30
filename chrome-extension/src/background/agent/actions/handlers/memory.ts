import { t } from '@extension/i18n';
import { ActionResult, renderTodos } from '@src/background/agent/types';
import type { assertActionSchema, calculateActionSchema, rememberActionSchema, taskNotesActionSchema } from '../schemas';
import { PersonalMemory, type FactKind } from '../../memory/global/personal';
import type { TodoItem } from '@src/background/agent/types';
import type { z } from 'zod';
import { Actors, ExecutionState } from '../../event/types';
import { BaseHandler } from './base';
import { evidenceInReply, evidenceOnPage, quoteContext } from '../../validation/done-evidence';

/** The agent's memory of its own work: the scratchpad it keeps for itself, apart from the findings it keeps for the user. */
export class MemoryHandler extends BaseHandler {
  /**
   * Saves or forgets a fact about the user. A fact is kept only when it rests on the user's own words in this chat (their
   * task and answers), never on a page, and never when it is a secret; the result says why when it is refused.
   */
  async handleRemember(input: z.infer<typeof rememberActionSchema.schema>): Promise<ActionResult> {
    const text = String(input.text ?? '').trim();
    const userText = this.context.messageManager
      .getTranscript()
      .filter(entry => entry.type === 'task' || entry.type === 'human_answer')
      .map(entry => String(entry.message.content))
      .join('\n');
    // Events and traces say only that memory changed; the fact itself stays in the tool result and in memory.
    if (input.action === 'forget') {
      // Only the user asks to forget: the words must be theirs, so a page cannot wipe what they told us.
      if (!/\b(forget|delete|remove|erase|don'?t remember|stop remembering)\b/i.test(userText)) {
        const msg = 'Not forgotten: only the user can ask to forget something.';
        this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, msg);
        return new ActionResult({ extractedContent: msg, includeInMemory: true });
      }
      const removed = await PersonalMemory.forget(text);
      this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, removed ? `Forgot ${removed} fact${removed === 1 ? '' : 's'}` : 'Nothing to forget');
      return new ActionResult({ extractedContent: removed ? `Forgot ${removed} fact(s) about "${text}".` : `Nothing remembered mentions "${text}".`, includeInMemory: true });
    }
    const refused = await PersonalMemory.add(text, (input.kind ?? 'other') as FactKind, userText);
    const msg = refused ? `Not remembered: ${refused}.` : `Remembered: ${text}`;
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, refused ? 'Did not remember a fact' : 'Remembered a fact');
    // A refusal is not a failure of the task: the agent carries on with what it was doing.
    return new ActionResult({ extractedContent: msg, includeInMemory: true });
  }

  /**
   * The agent's working memory, one tool: the task's parts as a checklist and its own notes. Two near-identical
   * scratchpads were two choices for a small model to confuse; both render in one [TASK NOTES] block every step.
   */
  async handleTaskNotes(input: z.infer<typeof taskNotesActionSchema.schema>): Promise<ActionResult> {
    const action = input.action as 'add_parts' | 'complete_parts' | 'reorder_parts' | 'note' | 'replace_notes' | 'clear_notes';
    // The schema is typed as a plain object schema, so the array's element type is spelled out here.
    const items: string[] = ((input.items ?? []) as string[]).map(item => String(item).trim()).filter(Boolean);
    const notesAction = action === 'note' || action === 'replace_notes' || action === 'clear_notes';
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_START, notesAction ? 'Writing a note' : 'Updating the task checklist');
    // An empty write changes nothing and is said so, but is not a failure: live E4 sent two empty notes after a model
    // timeout, and the three in a row ended a task that had not gone wrong on any page.
    if (action !== 'clear_notes' && items.length === 0) {
      const msg = `Nothing changed: task_notes ${action} needs items.`;
      this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, msg);
      return new ActionResult({ extractedContent: msg, includeInMemory: true });
    }
    return notesAction ? this.writeNotes(action, items) : this.changeParts(action, items);
  }

  /**
   * Notes the model writes to itself. Findings are the task's output and are quoted back to the user; notes are how the
   * agent remembers what it tried, and they are rendered in the state block, which no compaction can drop.
   */
  private writeNotes(action: 'note' | 'replace_notes' | 'clear_notes', items: string[]): ActionResult {
    if (action === 'clear_notes') this.context.notes = [];
    else if (action === 'replace_notes') this.context.notes = [...new Set(items)];
    // The same note twice says nothing new; live runs saved the same finding three times in six steps.
    else for (const text of items) if (!this.context.notes.includes(text)) this.context.notes.push(text);

    const count = this.context.notes.length;
    const msg = count === 0 ? 'Your notes are empty.' : `Noted; you have ${count} note${count === 1 ? '' : 's'}, shown in every later step.`;
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, msg);
    return new ActionResult({ extractedContent: msg, includeInMemory: true });
  }

  /**
   * The parts of the task, so a multi-part one loses none of them: 8 of 261 judged answers in the reviewed runs answered
   * a question of several parts with one of them. The checklist is rendered in the state block on every call.
   */
  private changeParts(action: 'add_parts' | 'complete_parts' | 'reorder_parts', wanted: string[]): ActionResult {
    const todos = this.context.todos;
    let msg: string;
    if (action === 'add_parts') {
      // Checked against the list as it grows, so one call cannot add the same part twice either.
      const added: string[] = [];
      for (const text of wanted) {
        if (todos.some(item => same(item.text, text))) continue;
        todos.push({ text, done: false });
        added.push(text);
      }
      // Re-adding the list after a re-plan cost a model call each time in live runs (22 of 73 task_notes calls).
      msg = added.length === 0
        ? 'Nothing changed: every part is already on your checklist under [TASK NOTES]. Do not add them again; act on the page.'
        : added.length === wanted.length ? `${added.length} added.` : `${added.length} added; the rest were already on the list.`;
    } else {
      const picked = wanted.map(item => find(todos, item));
      const missing = wanted.filter((_, i) => picked[i] === undefined);
      if (action === 'complete_parts') {
        for (const item of picked) if (item) item.done = true;
        msg = `${picked.filter(Boolean).length} completed.`;
      } else {
        const order = [...new Set(picked.filter((item): item is TodoItem => !!item))];
        this.context.todos = [...order, ...todos.filter(item => !order.includes(item))];
        msg = 'Reordered.';
      }
      if (missing.length > 0) msg += ` Not on the list: ${missing.map(item => JSON.stringify(item)).join(', ')}.`;
    }

    // The panel hears what changed, not the items: the model writes them and can copy into them what the page showed (a
    // password printed on a demo login page reached the panel this way before it was typed and registered as a secret).
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, msg);
    const full = `${msg} ${renderTodos(this.context.todos) || 'The checklist is empty.'}`;
    return new ActionResult({ extractedContent: full, includeInMemory: true });
  }

  /**
   * Arithmetic done in code. The model counted, ranked and averaged lists of 20-40 prices by eye and got them wrong (live
   * E3 counted 12 for 13, E7 dropped the fifth-dearest book, E11 missed the cheapest); copying values is what it does well.
   */
  async handleCalculate(input: z.infer<typeof calculateActionSchema.schema>): Promise<ActionResult> {
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_START, t('act_calculate'));
    this.context.calculated = true;
    let values = input.values as { label: string; value: number }[];
    // A named list grows across calls, so a ranking over two pages is not done over the page in view only (live E11
    // passed page 2's twelve prices and lost page 1's cheapest book). The same label again replaces its value.
    const name = input.list?.trim().toLowerCase();
    if (name) {
      const list = this.context.calculations.get(name) ?? new Map<string, number>();
      for (const item of values) if (Number.isFinite(item.value)) list.set(item.label.trim(), item.value);
      this.context.calculations.set(name, list);
      values = [...list].map(([label, value]) => ({ label, value }));
    }
    const msg = `${name ? `list "${name}", ${values.length} values so far\n` : ''}${calculate(values, input.threshold)}`;
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, 'Calculated');
    return new ActionResult({ extractedContent: msg, includeInMemory: true });
  }

  /**
   * A claim checked against the page in front of the agent, right where the evidence is still readable. Answers that
   * claimed what the page never showed were 6 of the 27 judged failures in the reviewed round: a claim whose evidence
   * is not on this page is refused here, and a successful completion with no passing assertion is sent back once.
   */
  async handleAssert(input: z.infer<typeof assertActionSchema.schema>): Promise<ActionResult> {
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_START, t('act_checkClaim'));
    const claim = String(input.claim ?? '').trim();
    const evidence = String(input.evidence ?? '').trim();
    const url = this.context.promptState?.url ?? '';
    const onPage = !!claim && !!evidence && evidenceOnPage(this.context, evidence);
    // Words already checked on a page earlier in this task still count after the task itself changed the page (a
    // modal it was asked to close, a form it submitted): refusing them sent a live run back to reopen what it had closed.
    // Only a substantial part of an earlier quote counts: a fragment like "$" or "the" would back any claim at all.
    const inReply = !onPage && !!claim && evidenceInReply(this.context, evidence);
    const earlier = onPage || inReply || !claim || !evidence
      ? undefined
      : this.context.assertions.find(item => {
          const before = key(item.evidence);
          const now = key(evidence);
          return item.passed && (before === now || (now.length >= 12 && before.includes(now) && now.length >= before.length / 2));
        });
    const passed = onPage || inReply || !!earlier;
    this.context.assertions.push({ claim, evidence, url: earlier?.url ?? url, passed });

    if (!passed) {
      const msg = !claim || !evidence
        ? 'Not asserted: a claim needs both the claim and the exact page text that shows it.'
        : `Not asserted: "${evidence.slice(0, 120)}" is not on the page you are on (${url}). Quote the page word for word, read it first with read_page or find_in_page, or go to the page that shows it. Never report what no page showed.`;
      this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_FAIL, msg);
      return new ActionResult({ error: msg, includeInMemory: true });
    }

    const msg = earlier
      ? `${earlier.url} showed those words earlier in this task. Do not go back to check them again.`
      : inReply
        ? `Those words are in the data ${this.context.jsonRead?.url} answered. Whether they prove the claim is yours to judge.`
        : `Those words are on ${url}. ${quoteContext(this.context, claim, evidence)}Whether they prove the claim is yours to judge.`;
    if (onPage) await this.showQuote(evidence, claim);
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, msg);
    return new ActionResult({ extractedContent: msg, includeInMemory: true });
  }
}

const key = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim();
const same = (a: string, b: string) => key(a) === key(b);

/** The item an argument names: its number on the list, or its text. */
function find(todos: TodoItem[], item: string): TodoItem | undefined {
  const number = /^\d+$/.test(item.trim()) ? Number(item.trim()) : NaN;
  if (Number.isInteger(number) && number >= 1 && number <= todos.length) return todos[number - 1];
  return todos.find(entry => same(entry.text, item));
}


const round = (n: number) => Math.round(n * 100) / 100;

/** The summary `calculate` returns: every figure a count, ranking or total question needs, from the values alone. */
export function calculate(values: { label: string; value: number }[], threshold?: number): string {
  const items = values.filter(item => Number.isFinite(item.value));
  if (items.length === 0) return 'Nothing calculated: no numeric values were given.';
  const sorted = [...items].sort((a, b) => b.value - a.value);
  const sum = items.reduce((total, item) => total + item.value, 0);
  const line = (item: { label: string; value: number }) => `${item.label}: ${item.value}`;
  // Shortest and most asked first, the long sorted list last: a later step sees this result cut short, and live E3
  // reported "count 20" because the threshold count sat after the list and was cut off.
  const lines: string[] = [];
  if (threshold !== undefined) {
    const above = items.filter(item => item.value > threshold).length;
    const below = items.filter(item => item.value < threshold).length;
    lines.push(`above ${threshold}: ${above}; below ${threshold}: ${below}; equal to ${threshold}: ${items.length - above - below}`);
  }
  lines.push(
    `count ${items.length}; total ${round(sum)}; average ${round(sum / items.length)}`,
    `largest ${line(sorted[0])}; smallest ${line(sorted[sorted.length - 1])}`,
    `largest to smallest: ${sorted.map(line).join('; ')}`,
  );
  return lines.join('\n');
}
