/**
 * What the page asked the network for, per tab: method, address, status, content type, size and, for JSON, a short
 * sample of the body. Recorded from CDP Network events on the session the agent already holds, so nothing is injected
 * into the page and nothing leaves the browser.
 *
 * The point of it: a site that paints 500 rows over 25 pages almost always paints them from one JSON endpoint. Seeing
 * that endpoint turns 25 page reads into one request (sniff_api, fetch_json).
 */

export interface NetRecord {
  method: string;
  url: string;
  status: number;
  /** Content type as the server sent it, lowercased, without parameters. */
  type: string;
  /** Bytes on the wire; 0 when the browser did not report one. */
  size: number;
  /** First characters of a JSON body, when one was captured. */
  sample?: string;
}

/** Requests kept per tab; a busy page makes a few hundred and the oldest are the least interesting. */
const MAX_RECORDS = 300;
/** Bodies fetched per tab: each one is a CDP round trip, and the model can only read a handful. */
const MAX_BODIES = 40;
const SAMPLE_CHARS = 400;

/** A JSON-looking response: what the server called it, or an address that names it. */
export function looksJson(record: NetRecord): boolean {
  return /json/.test(record.type) || /\.json($|\?)/i.test(record.url);
}

/** A request the page needed and did not get: refused, broken off, or still unanswered. */
export interface Trouble {
  method: string;
  url: string;
  what: string;
  /** When it was asked for. */
  at: number;
}

/** What brings a page its content, a new page included; an image or a font that fails leaves it usable. */
const CONTENT_TYPES = /^(xhr|fetch|script|document)$/i;
/** A request unanswered for this long is told as one that is not coming. */
const UNANSWERED_MS = 8000;
const MAX_TROUBLES = 30;
/** What a page gets to show data that has just arrived. */
const RENDER_MS = 120;

/** Per-tab request log, written from CDP events and read by sniff_api. */
export class NetworkLog {
  private readonly records: NetRecord[] = [];
  private readonly pending = new Map<string, NetRecord>();
  private bodies = 0;
  private readonly asked = new Map<string, { method: string; url: string; at: number; data: boolean }>();
  private troubles: Trouble[] = [];
  /** When the last content request was made. */
  private lastAskedAt = 0;
  /** When the last one was answered. */
  private lastAnsweredAt = 0;

  started(requestId: string, method: string, url: string, type = ''): void {
    if (!/^https?:/i.test(url)) return;
    if (CONTENT_TYPES.test(type)) {
      this.lastAskedAt = Date.now();
      this.asked.set(requestId, { method: (method || 'GET').toUpperCase(), url, at: Date.now(), data: !/^script$/i.test(type) });
      if (this.asked.size > MAX_RECORDS) this.asked.delete(this.asked.keys().next().value as string);
    }
    this.pending.set(requestId, { method: (method || 'GET').toUpperCase(), url, status: 0, type: '', size: 0 });
    // A page that never finishes its requests must not grow the map without end.
    if (this.pending.size > MAX_RECORDS) this.pending.delete(this.pending.keys().next().value as string);
  }

  /** A new document: what the last one failed to get says nothing about it. */
  newDocument(): void {
    this.asked.clear();
    this.troubles = [];
  }

  private settle(requestId: string, what?: string): void {
    const asked = this.asked.get(requestId);
    this.asked.delete(requestId);
    if (asked?.data) this.lastAnsweredAt = Date.now();
    if (!asked || !what) return;
    this.troubles.push({ method: asked.method, url: asked.url, at: asked.at, what });
    if (this.troubles.length > MAX_TROUBLES) this.troubles.shift();
  }

  /** The content this document asked for and did not get, newest first, one entry per address. */
  unmet(now = Date.now(), unansweredMs = UNANSWERED_MS): Trouble[] {
    const waiting = [...this.asked.values()]
      .filter(asked => now - asked.at >= unansweredMs)
      .map(({ method, url, at }) => ({ method, url, at, what: `no answer for ${Math.round((now - at) / 1000)} s` }));
    const byAddress = new Map<string, Trouble>();
    for (const trouble of [...this.troubles, ...waiting].reverse()) {
      const key = `${trouble.method} ${trouble.url.split('?')[0]}`;
      if (!byAddress.has(key)) byAddress.set(key, trouble);
    }
    return [...byAddress.values()];
  }

  /** Whether data asked for since then is still on its way, or came so recently that the page may not show it yet. */
  awaiting(since: number, counts: (url: string) => boolean, now = Date.now()): boolean {
    if (this.lastAnsweredAt >= since && now - this.lastAnsweredAt < RENDER_MS) return true;
    return [...this.asked.values()].some(asked => asked.data && asked.at >= since && counts(asked.url));
  }

  /** Whether the page asked for any content since then. */
  askedSince(at: number): boolean {
    return this.lastAskedAt >= at;
  }

  responded(requestId: string, status: number, mimeType: string): void {
    // The answer has begun: a stream left open from here on is not a request without an answer.
    this.settle(requestId, status >= 400 ? `status ${status}` : undefined);
    const record = this.pending.get(requestId);
    if (!record) return;
    record.status = status;
    record.type = (mimeType || '').split(';')[0].trim().toLowerCase();
  }

  /** The request is done: keep it, and say whether its body is worth fetching. */
  finished(requestId: string, size: number): { record: NetRecord; wantsBody: boolean } | null {
    const record = this.pending.get(requestId);
    if (!record) return null;
    this.pending.delete(requestId);
    record.size = Math.max(0, Math.round(size));
    this.records.push(record);
    if (this.records.length > MAX_RECORDS) this.records.splice(0, this.records.length - MAX_RECORDS);
    const wantsBody = looksJson(record) && record.status >= 200 && record.status < 300 && this.bodies < MAX_BODIES;
    if (wantsBody) this.bodies++;
    return { record, wantsBody };
  }

  /** `cancelled`: the page itself dropped it (a newer search, a page change), so nothing is missing. */
  failed(requestId: string, cancelled = false): void {
    this.settle(requestId, cancelled ? undefined : 'failed');
    this.pending.delete(requestId);
  }

  /** Keeps the head of a body, but only when it really is JSON: an HTML error page served as JSON is not data. */
  sampled(record: NetRecord, body: string): void {
    const text = body.trim();
    if (text.startsWith('{') || text.startsWith('[')) record.sample = text.slice(0, SAMPLE_CHARS);
  }

  all(): NetRecord[] {
    return [...this.records];
  }

  clear(): void {
    this.records.length = 0;
    this.pending.clear();
    this.newDocument();
    this.bodies = 0;
  }
}
