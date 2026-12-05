import fs from 'node:fs';
import path from 'node:path';
import type { Sequenced, UiEvent } from '../../shared/types.js';
import type { ProjectStore } from './projects.js';

export type Listener = (item: Sequenced) => void;

const LOG_FILE = '.studio-chat.jsonl';
/** Signed messages of a cleared chat; .claude/skills/orkest-core/scripts/signed_chat.js reads it beside the log. */
const ARCHIVE_FILE = '.studio-chat-archive.jsonl';

/**
 * The per-project record of everything a user may see. Events are appended to a log beside the project's
 * requirements, so a reload (or a dropped connection) replays history from any sequence number.
 */
export class EventHub {
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly counters = new Map<string, number>();
  /** Signs the person's own messages (Studio's key); the planning interview accepts a quoted answer only from a signed message. */
  signer?: (slug: string, seq: number, text: string) => string | null;

  constructor(private readonly store: ProjectStore) {}

  private logPath(slug: string): string {
    return path.join(this.store.brdPath(slug), LOG_FILE);
  }

  read(slug: string, afterSeq = 0): Sequenced[] {
    let text: string;
    try {
      text = fs.readFileSync(this.logPath(slug), 'utf-8');
    } catch {
      return [];
    }
    const items: Sequenced[] = [];
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      try {
        const item = JSON.parse(line) as Sequenced;
        if (item.seq > afterSeq) items.push(item);
      } catch {
        // a torn final line from a crash is skipped, never shown
      }
    }
    return items;
  }

  append(slug: string, event: UiEvent): Sequenced {
    const seq = (this.counters.get(slug) ?? this.lastSeq(slug)) + 1;
    this.counters.set(slug, seq);
    const item: Sequenced = { seq, event };
    // Only words the person typed in the chat box are signed; Studio's own button messages (also role 'user') are not.
    if (event.type === 'message' && event.role === 'user' && event.source === 'typed' && this.signer) {
      const sig = this.signer(slug, seq, event.text);
      if (sig) item.sig = sig;
    }
    fs.appendFileSync(this.logPath(slug), JSON.stringify(item) + '\n');
    this.listeners.get(slug)?.forEach((listener) => listener(item));
    return item;
  }

  /**
   * Forgets the conversation. Only a marker is left, numbered after everything before it so a page that is
   * already open sees it and clears its own view rather than ignoring it as old.
   */
  clear(slug: string): Sequenced {
    const seq = (this.counters.get(slug) ?? this.lastSeq(slug)) + 1;
    this.counters.set(slug, seq);
    const item: Sequenced = { seq, event: { type: 'cleared', at: new Date().toISOString() } };
    // The person's signed messages are the evidence behind recorded interview answers: they move to an archive beside the log before it is rewritten.
    const signed = this.read(slug).filter((i) => i.sig && i.event.type === 'message' && i.event.role === 'user');
    if (signed.length > 0) fs.appendFileSync(path.join(path.dirname(this.logPath(slug)), ARCHIVE_FILE), signed.map((i) => JSON.stringify(i) + '\n').join(''));
    fs.writeFileSync(this.logPath(slug), JSON.stringify(item) + '\n');
    this.listeners.get(slug)?.forEach((listener) => listener(item));
    return item;
  }

  subscribe(slug: string, listener: Listener): () => void {
    const set = this.listeners.get(slug) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(slug, set);
    return () => {
      set.delete(listener);
    };
  }

  private lastSeq(slug: string): number {
    const items = this.read(slug);
    return items.length === 0 ? 0 : items[items.length - 1].seq;
  }
}
