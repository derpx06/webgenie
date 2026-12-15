import { ActionResult } from '@src/background/agent/types';
import type { askHumanActionSchema } from '../schemas';
import { doneActionSchema } from '../schemas';
import type { z } from 'zod';
import { Actors, ExecutionState } from '../../event/types';
import { BaseHandler, unescapeNewlines } from './base';
import { t } from '@extension/i18n';

const NEVER_REMEMBERED = /order|pay|purchas|buy|checkout|subscri|account|password|credential|log.?in|sign|delet|remov|transfer|money|bank|card|privacy|personal/i;

/** What each optional permission gives access to, as the question names it. */
const PERMISSION_NAMES: Record<string, () => string> = {
  history: () => t('perm_history'),
  bookmarks: () => t('perm_bookmarks'),
  readingList: () => t('perm_readingList'),
  browsingData: () => t('perm_browsingData'),
  management: () => t('perm_management'),
  sessions: () => t('perm_sessions'),
  'system.cpu': () => t('perm_system'),
  'system.memory': () => t('perm_system'),
};

export class SystemHandler extends BaseHandler {
  /**
   * Asks the user to grant an optional permission a tool needs. The panel shows an Allow button that requests it (only
   * an extension page can, from a click); the answer resumes the task, and the agent then calls the tool again.
   */
  async askForPermission(permissions: string[]): Promise<ActionResult> {
    const what = [...new Set(permissions.map(name => PERMISSION_NAMES[name]?.() ?? name))].join(', ');
    const question = t('act_permission_ask', [what]);
    const details = JSON.stringify({ question, options: [t('act_permission_allow'), t('act_permission_notNow')], type: 'permission', permissions });
    this.context.pendingQuestion = { type: 'question', question, details };
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_ASK_HUMAN, details);
    return new ActionResult({
      isWaitingForHuman: true,
      extractedContent: `Access to ${what} is needed; asked the user to allow it. When they answer that they allowed it, call the same tool again; otherwise say the task needs that access.`,
      includeInMemory: true,
    });
  }

  async handleDone(input: z.infer<typeof doneActionSchema.schema>): Promise<ActionResult> {
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_START, doneActionSchema.name);
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_OK, unescapeNewlines(input.text));
    return new ActionResult({
      isDone: true,
      success: input.success,
      extractedContent: unescapeNewlines(input.text),
    });
  }

  async handleAskHuman(input: z.infer<typeof askHumanActionSchema.schema>): Promise<ActionResult> {
    const type = input.type ?? 'question';
    const fields = (input.fields as Array<Record<string, unknown>> | undefined)?.map(field => ({
      ...field,
      type: field.type ?? 'text',
      required: field.required ?? true,
    }));
    // "Don't ask again" is remembered per site and kind of action, never for money, accounts or data.
    let rememberKey: string | undefined;
    const origin = (() => {
      try {
        return new URL(this.context.promptState?.url ?? '').origin;
      } catch {
        return '';
      }
    })();
    if (type === 'confirmation' && input.actionType && origin && origin !== 'null' && !NEVER_REMEMBERED.test(input.actionType)) {
      rememberKey = `auto_confirm:${origin}:${input.actionType}`;
      const storage = await chrome.storage.local.get(rememberKey);
      if (storage[rememberKey]) {
        return new ActionResult({
          extractedContent: `Automatically approved ${input.actionType} on ${origin} based on user preference.`,
        });
      }
    }

    // A confirmation is answered with a button even when the model gave no options.
    const options = input.options?.length ? input.options : type === 'confirmation' ? ['Yes', 'No'] : undefined;
    input = { ...input, question: unescapeNewlines(input.question) };
    const details = JSON.stringify({
      question: input.question,
      options,
      fields,
      type,
      actionType: input.actionType,
      rememberKey,
    });
    this.context.pendingQuestion = { type, question: input.question, details };
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_ASK_HUMAN, details);
    return new ActionResult({
      isWaitingForHuman: true,
      extractedContent: `Intervention requested (${type}): ${input.question}${options ? ` Options: ${options.join(', ')}` : ''}`,
    });
  }
}
