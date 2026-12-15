/* eslint-disable @typescript-eslint/no-unused-vars */
import { BasePrompt, forTools } from './base';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import type { AgentContext } from '@src/background/agent/types';
import { plannerSystemPromptTemplate } from './templates/planner';
import { type AnswerDetail, type AskLevel, type Thoroughness, answerRules, askRules, exploreRules } from './templates/common';

/** Only when the navigator can take screenshots (V2: unable to see a colour, the planner asked the user which swatch was green). */
const PLANNER_VISION_RULES = `# Seeing the page
The navigator can look at a screenshot of the page (view_screenshot). When the task depends on how the page looks (a colour, a picture, a chart, where something is) and the browser state does not say it, plan EXPLORE_PAGE to look first. Never ask the user what the page shows, and do not list items as matching until how they look is known.`;

/** Only in research mode: the answer is a short cited write-up, not a bare value, and it rests on the saved findings. */
const PLANNER_RESEARCH_RULES = `# Research
This task researches one question for a cited report. Plan searches and reads of several independent sources; the navigator saves each fact with the page's own words. Accept done only when the answer rests on saved findings from at least two sources (or says plainly that only one was found), and final_answer gives each fact with its source address in brackets. Markdown is allowed in final_answer here. Read only: never plan signing in, buying, posting or submitting forms other than search.`;

export class PlannerPrompt extends BasePrompt {
  private readonly systemPrompt: string;

  /** `tools`: the names of the navigator's registered actions; the prompt mentions no other tool. */
  constructor(
    tools: ReadonlySet<string>,
    askLevel: AskLevel = 'balanced',
    research = false,
    style: { answerDetail?: AnswerDetail; thoroughness?: Thoroughness } = {},
  ) {
    super();
    const prompt = forTools(
      plannerSystemPromptTemplate
        .replace('{{ask_planner}}', askRules[askLevel].planner)
        // Research writes its own cited report; its rules below set the format.
        .replace('{{answer_style}}', answerRules[research ? 'brief' : (style.answerDetail ?? 'detailed')])
        .replace('{{explore_rules}}', research ? '' : exploreRules[style.thoroughness ?? 'thorough']),
      tools,
    );
    const withVision = tools.has('view_screenshot') ? `${prompt}\n\n${PLANNER_VISION_RULES}` : prompt;
    this.systemPrompt = research ? `${withVision}\n\n${PLANNER_RESEARCH_RULES}` : withVision;
  }

  getSystemMessage(): SystemMessage {
    return new SystemMessage(this.systemPrompt);
  }

  async getUserMessage(context: AgentContext): Promise<HumanMessage> {
    return new HumanMessage('');
  }
}
