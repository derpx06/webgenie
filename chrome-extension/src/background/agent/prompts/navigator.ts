/* eslint-disable @typescript-eslint/no-unused-vars */
import { BasePrompt, forTools } from './base';
import { type HumanMessage, SystemMessage } from '@langchain/core/messages';
import type { AgentContext } from '@src/background/agent/types';
import { createLogger } from '@src/background/log';
import { navigatorSystemPromptTemplate } from './templates/navigator';
import { type AnswerDetail, type AskLevel, answerRules, askRules } from './templates/common';

const logger = createLogger('agent/prompts/navigator');

/** Only when view_screenshot is registered. */
const NAVIGATOR_VISION_RULES = `# Seeing the page
- Colours, pictures, charts, maps and where things are on the page are not in the element list. When the task depends on them, call view_screenshot and look before acting; never ask the user what the page shows.`;

/** Only in research mode. */
const NAVIGATOR_RESEARCH_RULES = `# Research
- You are researching one question for a cited report. Search the web (search_web), open several different sources, and read them with read_page; prefer original sources (official sites, papers, the organisation itself) over aggregators and content farms.
- Save every fact you will use with save_findings, with quote: the page's own words that show it. A fact without a quote cannot be cited and will not be used.
- Read only: never sign in, buy, post, subscribe or submit any form other than a search box.
- When sources disagree, save both with their quotes and say so. Stop when the question is answered from at least two sources or no new facts appear.
- done.text: the answer to your question in a few sentences, each fact followed by its source address in brackets.`;

export class NavigatorPrompt extends BasePrompt {
  private systemMessage: SystemMessage;

  /** `tools`: the names of the registered actions; the prompt mentions no other tool. */
  constructor(
    private readonly maxActionsPerStep: number,
    tools: ReadonlySet<string>,
    askLevel: AskLevel = 'balanced',
    research = false,
    style: { answerDetail?: AnswerDetail } = {},
  ) {
    super();

    // Format the template with the maxActionsPerStep
    const formattedPrompt = forTools(
      navigatorSystemPromptTemplate
        .replace('{{max_actions}}', this.maxActionsPerStep.toString())
        .replace('{{ask_choose}}', askRules[askLevel].choose)
        .replace('{{ask_settle}}', askRules[askLevel].settle)
        .replace('{{ask_never}}', askRules[askLevel].never)
        .replace('{{answer_style}}', answerRules[research ? 'brief' : (style.answerDetail ?? 'detailed')])
        .trim(),
      tools,
    );
    const withVision = tools.has('view_screenshot') ? `${formattedPrompt}\n\n${NAVIGATOR_VISION_RULES}` : formattedPrompt;
    this.systemMessage = new SystemMessage(research ? `${withVision}\n\n${NAVIGATOR_RESEARCH_RULES}` : withVision);
  }

  getSystemMessage(): SystemMessage {
    return this.systemMessage;
  }

  async getUserMessage(context: AgentContext): Promise<HumanMessage> {
    return await this.buildBrowserStateUserMessage(context);
  }
}
