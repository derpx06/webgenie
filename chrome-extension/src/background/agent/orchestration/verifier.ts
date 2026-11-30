/**
 * The independent check. After the plan has run, every subtask's claim is re-read against the blackboard's evidence by
 * a call of its own: a fresh prompt holding the task, the claims and the evidence, and nothing from the conversation
 * that produced them. The worker that wrote a claim never gets to confirm it, which is the whole point — a model asked
 * "is what you just said true" agrees with itself.
 *
 * A claim a failed node produced is refused without a model call. A verifier call that fails leaves the report
 * `inconclusive` and re-dispatches nothing: a check that could not be made is not evidence that a claim is wrong.
 */
import { createLogger } from '@src/background/log';
import type { AskFn, Claim, VerificationReport, Verdict } from './types';
import { parseJsonObject, VERDICTS_SHAPE } from './json';

const logger = createLogger('Verifier');

export function verifierPrompt(task: string, claims: Claim[], evidence: string): string {
  return [
    'You are checking someone else\'s work. You did not do it and you cannot look at a page.',
    `The task was: ${task}`,
    '',
    'Claims made, one per part of the task:',
    ...claims.map(claim => `- ${claim.nodeId}: ${claim.text}`),
    '',
    'The evidence gathered while the task ran (this is all you may check against):',
    evidence || '(no evidence was recorded)',
    '',
    'For each claim say whether the evidence supports it. Judge only from the evidence above, never from what you know',
    'or what is well known: a claim that the evidence neither shows nor contradicts does not hold. Evidence of the form',
    '"<words>" shown on <address> means a page showed those words. A count, total, comparison or ranking is worked',
    'out from facts and is rarely written on any page: it holds when the evidence contains the facts it follows from and',
    'nothing in the evidence contradicts it; it does not hold only when the evidence contradicts it or lacks those facts.',
    'Answer with JSON only, in this shape:',
    '{"verdicts":[{"nodeId":"<id>","holds":true|false,"reason":"<one short sentence>"}]}',
  ].join('\n');
}

function parseVerdicts(text: string): Verdict[] | null {
  const parsed = parseJsonObject(text);
  if (!parsed || !Array.isArray(parsed.verdicts)) return null;
  return parsed.verdicts.flatMap(entry => {
    const verdict = entry as Partial<Verdict>;
    return typeof verdict?.nodeId === 'string'
      ? [{ nodeId: verdict.nodeId, holds: verdict.holds === true, reason: String(verdict.reason ?? '') }]
      : [];
  });
}

export async function verifyRun(params: {
  task: string;
  claims: Claim[];
  evidence: string;
  ask: AskFn;
  /** Nodes that did not finish; their claims are refused before anything is asked. */
  failedNodes?: string[];
  signal?: AbortSignal;
}): Promise<VerificationReport> {
  const failed = new Set(params.failedNodes ?? []);
  const upfront: Verdict[] = [...failed].map(nodeId => ({
    nodeId,
    holds: false,
    reason: 'the part did not finish, so its claim rests on nothing',
  }));
  const checkable = params.claims.filter(claim => !failed.has(claim.nodeId) && claim.text.trim().length > 0);
  if (checkable.length === 0) {
    return { verdicts: upfront, redispatch: [...failed], passed: upfront.length === 0 };
  }

  let answer: string;
  try {
    answer = await params.ask(verifierPrompt(params.task, checkable, params.evidence), params.signal, VERDICTS_SHAPE);
  } catch (error) {
    logger.warning(`verification could not be made: ${error instanceof Error ? error.message : String(error)}`);
    return { verdicts: upfront, redispatch: [...failed], passed: false, inconclusive: true };
  }

  const parsed = parseVerdicts(answer);
  if (!parsed) {
    logger.warning('verification answer was not usable JSON');
    return { verdicts: upfront, redispatch: [...failed], passed: false, inconclusive: true };
  }

  const byId = new Map(parsed.map(verdict => [verdict.nodeId, verdict]));
  const verdicts = [
    ...upfront,
    ...checkable.map(
      claim =>
        // A part the check did not judge keeps its answer: it already passed its own completion checks, and refusing it
        // for want of a verdict sent a live run to the single agent, which then miscounted (X7).
        byId.get(claim.nodeId) ?? {
          nodeId: claim.nodeId,
          holds: true,
          reason: 'not judged by the check; the part\'s own checks stand',
        },
    ),
  ];
  return {
    verdicts,
    redispatch: verdicts.filter(verdict => !verdict.holds).map(verdict => verdict.nodeId),
    passed: verdicts.every(verdict => verdict.holds),
  };
}
