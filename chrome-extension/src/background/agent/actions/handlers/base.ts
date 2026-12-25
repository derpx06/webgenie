import { ActionResult, type AgentContext } from '@src/background/agent/types';
import { t } from '@extension/i18n';
import { Actors, ExecutionState } from '../../event/types';
import { answerAnchors } from '../../validation/done-evidence';
import { viewportText, visibleText } from '../../validation/observation';

export abstract class BaseHandler {
  constructor(protected readonly context: AgentContext) {}

  protected handleElementNotFound(index: number): ActionResult {
    const errorMsg = t('act_errors_elementNotExist', [index.toString()]);
    this.context.emitEvent(Actors.NAVIGATOR, ExecutionState.ACT_FAIL, errorMsg);
    return new ActionResult({ error: errorMsg, includeInMemory: true });
  }

  /**
   * Scrolls words the agent just saved or checked into view, so whoever watches sees where they come from. Live, right
   * answers were taken from far below the fold and no screen of the whole task ever showed them.
   */
  protected async showQuote(quote: string, said = ''): Promise<void> {
    const state = this.context.promptState;
    if (!state) return;
    const flat = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase();
    const onScreen = flat(viewportText(state));
    const whole = flat(visibleText(state));
    const repeats = (line: string) => Number(whole.split(flat(line)).length > 2);
    // The part no screen shows yet: a quote over two items of a list has its first one in view already. Words that stand
    // once on the page come first, then the longest, so the scroll lands on this item and not on another like it.
    const lines = quote
      .split('\n')
      .map(line => line.replace(/\s+/g, ' ').trim())
      .filter(line => line.length >= 3 && !onScreen.includes(flat(line)))
      .sort((a, b) => repeats(a) - repeats(b) || b.length - a.length);
    // The quote is in view, but what is said about it may hold more: "3 trips found" quoted for three prices below it.
    const values = lines.length === 0 ? answerAnchors(said).filter(value => value.length >= 3 && whole.includes(value)) : [];
    if (lines.length === 0 && values.length === 0) return;
    try {
      const page = await this.context.browserContext.getCurrentPage();
      if (page.url() !== state.url) return;
      if (values.length > 0) await page.scrollToMost(values);
      for (const line of lines.slice(0, 3)) if (await page.scrollToText(line)) return;
    } catch {
      // Only for show: the finding or the claim stands either way.
    }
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
