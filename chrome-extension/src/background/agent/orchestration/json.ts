/**
 * Structured answers from the orchestration layer's model calls. A call that wants data passes an AnswerShape: the
 * caller sends it as a single forced tool call validated with Zod and re-asked on a bad answer (`invokeTools`), the same
 * path every planner and navigator call takes. Text that still has to be read as JSON (a model with no tool calling, a
 * test double) goes through `parseJsonObject`, which tolerates code fences, prose around the object and broken JSON.
 */
import { jsonrepair } from 'jsonrepair';
import { z } from 'zod';

export interface AnswerShape {
  name: string;
  description: string;
  schema: z.AnyZodObject;
}

/** The first JSON object in a model's text, repaired if needed, or null. */
export function parseJsonObject(text: string): Record<string, unknown> | null {
  const unfenced = text.replace(/```(?:json)?/gi, '');
  const start = unfenced.indexOf('{');
  const end = unfenced.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  const body = unfenced.slice(start, end + 1);
  for (const candidate of [body, () => jsonrepair(body)]) {
    try {
      const parsed = JSON.parse(typeof candidate === 'function' ? candidate() : candidate) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      /* try the repaired text */
    }
  }
  return null;
}

export const DECOMPOSE_SHAPE: AnswerShape = {
  name: 'plan_parts',
  description: 'The parts of the task, and whether they can run side by side.',
  schema: z.object({
    independent: z.boolean().describe('true only when no part changes what another sees and no two need the same site\'s sign-in, cart or form'),
    confidence: z.number().describe('0 to 1: how sure the split loses nothing against doing it in order'),
    parts: z
      .array(
        z.object({
          id: z.string().describe('short id, e.g. "a"'),
          goal: z.string().describe('what this part does, with every constraint from the task that applies to it, word for word'),
          site: z.string().describe('host the part works on, or "" if it must search'),
          mode: z.enum(['parallel-safe', 'serial']),
          dependsOn: z.array(z.string()).describe('ids of parts whose answer this part needs'),
          successCriteria: z.string(),
          steps: z.number().describe('step budget, 5-40'),
        }),
      )
      .describe('one part when the task is one line of work'),
  }),
};

export const VERDICTS_SHAPE: AnswerShape = {
  name: 'verdicts',
  description: 'Whether the evidence supports each claim.',
  schema: z.object({
    verdicts: z.array(z.object({ nodeId: z.string(), holds: z.boolean(), reason: z.string().describe('one short sentence') })),
  }),
};

export const RESEARCH_PLAN_SHAPE: AnswerShape = {
  name: 'research_plan',
  description: 'The sub-questions to research.',
  schema: z.object({ questions: z.array(z.string()).describe('self-contained, checkable, non-overlapping questions') }),
};
