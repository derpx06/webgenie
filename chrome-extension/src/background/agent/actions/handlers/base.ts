import { ActionResult, type AgentContext } from '@src/background/agent/types';
import { t } from '@extension/i18n';
import { Actors, ExecutionState } from '../../event/types';

export abstract class BaseHandler {
  constructor(protected readonly context: AgentContext) {}

  protected handleElementNotFound(index: number): ActionResult {
    const errorMsg = t('act_errors_elementNotExist', [index.toString()]);
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_FAIL, errorMsg);
    return new ActionResult({ error: errorMsg, includeInMemory: true });
  }
}

/**
 * Text a model escaped twice: literal "\\n" where it meant a line break (a live email draft showed "\\n\\nDear Team" in
 * the question and typed it into the mail). Only text with no real line break is changed, so code and paths stay as they are.
 */
export function unescapeNewlines(text: string): string {
  if (!text || text.includes('\n') || !/\\n/.test(text)) return text;
  // Only escapes that read as prose line breaks: followed by another, by a space, a capital or the end, and not part of a
  // path or code ("C:\\new\\temp", printf("\\n")).
  if (/[a-z]:\\|\\n["'`)]|\\\\n/i.test(text)) return text;
  return text.replace(/(?:\\r)?\\n(?=(?:\\r)?\\n|\s|[A-Z0-9•*-]|$)/g, '\n');
}
