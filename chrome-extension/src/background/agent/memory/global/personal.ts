import { createLogger } from '../../../log';
import { untrustedInline } from '../../messages/utils';
import { inOrder, PERSONAL_KEY } from './clear';

const logger = createLogger('PersonalMemory');

/**
 * What the user has told WebGenie about themselves, kept across chats in this browser only (settings: personalMemory).
 *
 * A fact is stored only when it rests on the user's own words (their task or their answers): never on what a page said,
 * so a page cannot plant a "memory". Secrets never go in: passwords and their placeholders, card numbers, security codes,
 * bank and identity numbers. It reaches the models as a note with the page state, like the site playbooks.
 */

const MAX_FACTS = 100;
const MAX_LENGTH = 200;
/** Facts offered to the model per task: the most relevant to the task first, then the most recently used. */
const NOTE_FACTS = 20;

export type FactKind = 'about' | 'preference' | 'place' | 'contact' | 'other';

export interface PersonalFact {
  id: string;
  text: string;
  kind: FactKind;
  createdAt: number;
  usedAt: number;
}

const SECRET_WORDS =
  /\b(pass(word|code|phrase)?|pin|cvv|cvc|csc|security code|otp|one[- ]time code|2fa|verification code|iban|swift|routing|sort code|account (number|no)|card (number|no)|credit card|debit card|ssn|social security|aadhaar|aadhar|pan (card|number)|passport (number|no)|driver'?s licen[cs]e (number|no)|tax id|api[- ]?key|access token|auth token|secret key|private key|seed phrase|recovery (phrase|code|key)|backup code|credentials?)\b/i;
const PLACEHOLDER = /\{\{\s*secret_\d+\s*\}\}/i;

/** Luhn check: a 13-19 digit run that passes it is treated as a card number. */
function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

function hasCardNumber(text: string): boolean {
  return (text.match(/\d[\d -]{11,}\d/g) ?? []).some(run => {
    const digits = run.replace(/\D/g, '');
    return digits.length >= 13 && digits.length <= 19 && luhn(digits);
  });
}

// Letters and digits in any script (\w misses accents and non-Latin text).
const words = (text: string) =>
  (text.toLowerCase().match(new RegExp('[\\p{L}\\p{N}@.+-]+', 'gu')) ?? []).map(word => word.replace(/^[.+-]+|[.+-]+$/g, '')).filter(word => word.length >= 3);
const STOP = new Set(['the', 'and', 'for', 'with', 'user', 'users', 'their', 'they', 'likes', 'prefers', 'wants', 'lives', 'name', 'named', 'has', 'have', 'from', 'that', 'this', 'are', 'was', 'his', 'her', 'its', 'who', 'usually', 'always', 'never', 'favourite', 'favorite']);

/**
 * Why a fact must not be stored, or null when it may be. `userText` is the user's own words in this task (their task
 * and answers): most of the fact's content words must come from there.
 */
export function rejectFact(text: string, userText: string): string | null {
  const fact = text.trim();
  if (!fact) return 'empty';
  if (fact.length > MAX_LENGTH) return 'too long';
  if (PLACEHOLDER.test(fact) || SECRET_WORDS.test(fact) || hasCardNumber(fact)) return 'a secret (password, code, card, bank or ID number) is never remembered';
  const said = new Set(words(userText));
  const content = words(fact).filter(word => !STOP.has(word));
  if (content.length === 0) return 'says nothing';
  const grounded = content.filter(word => said.has(word)).length / content.length;
  if (grounded < 0.6) return "not from the user's own words (only what the user said about themselves is remembered)";
  return null;
}

async function load(): Promise<PersonalFact[]> {
  const stored = (await chrome.storage.local.get(PERSONAL_KEY))[PERSONAL_KEY];
  return Array.isArray(stored) ? (stored as PersonalFact[]) : [];
}

async function save(facts: PersonalFact[]): Promise<void> {
  await chrome.storage.local.set({ [PERSONAL_KEY]: facts });
}

const sameFact = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export const PersonalMemory = {
  list: load,

  /** Stores a fact the user stated (see rejectFact); returns why it was refused, or null. A repeat refreshes the old one. */
  async add(text: string, kind: FactKind, userText: string, now = Date.now()): Promise<string | null> {
    const refused = rejectFact(text, userText);
    if (refused) return refused;
    return inOrder(async () => {
      const facts = await load();
      const existing = facts.find(fact => sameFact(fact.text, text));
      if (existing) {
        existing.usedAt = now;
      } else {
        facts.push({ id: `${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`, text: text.trim(), kind, createdAt: now, usedAt: now });
        // Over the cap, the least recently used goes.
        facts.sort((a, b) => b.usedAt - a.usedAt);
        facts.length = Math.min(facts.length, MAX_FACTS);
      }
      await save(facts);
      return null;
    });
  },

  /** Adds a fact the user typed in Settings: their own words by definition, but secrets are still refused. */
  async addFromSettings(text: string): Promise<string | null> {
    return PersonalMemory.add(text, 'other', text);
  },

  async remove(id: string): Promise<void> {
    await inOrder(async () => save((await load()).filter(fact => fact.id !== id)));
  },

  /** Removes every fact that mentions all of the query's words; returns how many went. */
  async forget(query: string): Promise<number> {
    const wanted = words(query).filter(word => !STOP.has(word));
    if (wanted.length === 0) return 0;
    return inOrder(async () => {
      const facts = await load();
      const kept = facts.filter(fact => {
        const has = new Set(words(fact.text));
        return !wanted.every(word => has.has(word));
      });
      await save(kept);
      return facts.length - kept.length;
    });
  },

  async clear(): Promise<void> {
    await inOrder(() => chrome.storage.local.remove(PERSONAL_KEY));
  },

  /** The note for the models: the facts most relevant to the task, then the most recently used. */
  // Read-only: a write here on every task start raced the user's deletes in Options.
  async note(task: string): Promise<string> {
    try {
      const facts = await load();
      if (facts.length === 0) return '';
      const taskWords = new Set(words(task));
      const score = (fact: PersonalFact) => words(fact.text).filter(word => taskWords.has(word)).length;
      const chosen = [...facts].sort((a, b) => score(b) - score(a) || b.usedAt - a.usedAt).slice(0, NOTE_FACTS);
      return `[What the user told you about themselves in earlier chats. Use it when it helps this task (a city for "near me", a size, a preference). Never type it into a site the task does not ask for]\n${untrustedInline(chosen.map(fact => `- ${fact.text}`).join('\n'))}\n`;
    } catch (error) {
      logger.error('Reading personal memory failed:', error);
      return '';
    }
  },
};
