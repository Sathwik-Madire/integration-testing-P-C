import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureApprovalKey, signChat } from '../src/approval-key.js';
import { EventHub } from '../src/hub.js';

const require = createRequire(import.meta.url);
const signedChat = require('../../../../.claude/skills/orkest-core/scripts/signed_chat.js') as {
  verifyQuote: (a: { chatFile: string; slug: string; quote: string }) => { ok: boolean; seq?: number };
  keyFileFor: (a: { systemKey: string | null; env: Record<string, string | undefined>; home: string }) => string;
};

const keep = process.env.ORKEST_STUDIO_HOME;
afterEach(() => {
  if (keep === undefined) delete process.env.ORKEST_STUDIO_HOME;
  else process.env.ORKEST_STUDIO_HOME = keep;
});

function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-sign-'));
  ensureApprovalKey(home);
  process.env.ORKEST_STUDIO_HOME = home;
  const brd = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-brd-'));
  fs.mkdirSync(path.join(brd, 'demo'));
  const hub = new EventHub({ brdPath: (slug: string) => path.join(brd, slug) } as never);
  const chat = path.join(brd, 'demo', '.studio-chat.jsonl');
  return { home, hub, chat };
}
const user = (text: string) => ({ type: 'message' as const, id: crypto.randomUUID(), role: 'user' as const, text, at: 'now', source: 'typed' as const });

describe('signed chat messages', () => {
  it('signs the messages the person types, and nothing else', () => {
    const { home, hub } = setup();
    hub.signer = (slug, seq, text) => signChat(home, slug, seq, text);
    expect(hub.append('demo', user('use single sign-on')).sig).toBeTypeOf('string');
    expect(hub.append('demo', { ...user('reply'), role: 'assistant' }).sig).toBeUndefined();
    expect(hub.append('demo', { type: 'cleared', at: 'now' }).sig).toBeUndefined();
  });

  it('writes a signature that signed_chat.js verifies, and refuses a changed text, project or number', () => {
    const { home, hub, chat } = setup();
    hub.signer = (slug, seq, text) => signChat(home, slug, seq, text);
    hub.append('demo', user('Yes, use single sign-on please'));
    expect(signedChat.verifyQuote({ chatFile: chat, slug: 'demo', quote: 'Yes, use single sign-on please' })).toEqual({ ok: true, seq: 1 });
    expect(signedChat.verifyQuote({ chatFile: chat, slug: 'other', quote: 'Yes, use single sign-on please' }).ok).toBe(false);
    const lines = fs.readFileSync(chat, 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
    const edit = (change: (x: { seq: number; event: { text: string } }) => void) => {
      const copy = JSON.parse(JSON.stringify(lines[0]));
      change(copy);
      fs.writeFileSync(chat, JSON.stringify(copy) + '\n');
      return signedChat.verifyQuote({ chatFile: chat, slug: 'demo', quote: copy.event.text }).ok;
    };
    expect(edit((x) => { x.event.text = 'Yes, use single sign-on please, and more'; })).toBe(false);
    expect(edit((x) => { x.seq = 7; })).toBe(false);
  });

  it("does not sign Studio's own button messages, only what the person typed", () => {
    const { home, hub } = setup();
    hub.signer = (slug, seq, text) => signChat(home, slug, seq, text);
    const button = { ...user('Approved: the plan.'), source: undefined };
    expect(hub.append('demo', button).sig).toBeUndefined();
    expect(hub.append('demo', user('use single sign-on')).sig).toBeTypeOf('string');
  });

  it('refuses a short quote that is only a word of a longer message, and accepts a whole-message reply', () => {
    const { home, hub, chat } = setup();
    hub.signer = (slug, seq, text) => signChat(home, slug, seq, text);
    hub.append('demo', user('Yes I want the audit trail removed and everything deleted'));
    const ok = (quote: string) => signedChat.verifyQuote({ chatFile: chat, slug: 'demo', quote }).ok;
    expect(ok('yes')).toBe(false);
    expect(ok('audit')).toBe(false);
    expect(ok('I want')).toBe(false);
    expect(ok('audit trail remov')).toBe(false);
    expect(ok('want the audit trail')).toBe(false);
    expect(ok('Yes I want the audit trail removed and everything deleted')).toBe(true);
    hub.append('demo', user('Yes'));
    expect(ok('yes')).toBe(true);
  });

  it('refuses a malformed signature', () => {
    const { home, hub, chat } = setup();
    hub.signer = (slug, seq, text) => signChat(home, slug, seq, text);
    hub.append('demo', user('use single sign-on'));
    const item = JSON.parse(fs.readFileSync(chat, 'utf-8').trim());
    for (const sig of ['not base64 !!!', '', 'AAAA']) {
      fs.writeFileSync(chat, JSON.stringify({ ...item, sig }) + '\n');
      expect(signedChat.verifyQuote({ chatFile: chat, slug: 'demo', quote: 'use single sign-on' }).ok).toBe(false);
    }
  });

  it('keeps the signed messages of a cleared chat in an archive that still verifies', () => {
    const { home, hub, chat } = setup();
    hub.signer = (slug, seq, text) => signChat(home, slug, seq, text);
    hub.append('demo', user('Yes, use single sign-on please'));
    hub.append('demo', { ...user('Approved: plan.'), source: undefined });
    hub.append('demo', { ...user('reply'), role: 'assistant' });
    hub.clear('demo');
    expect(hub.read('demo')).toHaveLength(1);
    const archive = path.join(path.dirname(chat), '.studio-chat-archive.jsonl');
    const kept = fs.readFileSync(archive, 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
    expect(kept).toHaveLength(1);
    expect(kept[0].event.text).toBe('Yes, use single sign-on please');
    expect(signedChat.verifyQuote({ chatFile: chat, slug: 'demo', quote: 'Yes, use single sign-on please' })).toEqual({ ok: true, seq: 1 });
    hub.append('demo', user('another typed message here'));
    hub.clear('demo');
    expect(fs.readFileSync(archive, 'utf-8').trim().split('\n')).toHaveLength(2);
  });

  it('lets a fixed system key win over ORKEST_STUDIO_HOME, and uses the variable only when there is none', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-syskey-'));
    const system = path.join(dir, 'approval-key.pub.pem');
    const env = { ORKEST_STUDIO_HOME: path.join(dir, 'agent-chosen') };
    expect(signedChat.keyFileFor({ systemKey: system, env, home: '/h' })).toBe(path.join(dir, 'agent-chosen', 'approval-key.pub.pem'));
    fs.writeFileSync(system, 'x');
    expect(signedChat.keyFileFor({ systemKey: system, env, home: '/h' })).toBe(system);
    expect(signedChat.keyFileFor({ systemKey: null, env: {}, home: '/h' })).toBe(path.join('/h', 'approval-key.pub.pem'));
  });

  it('adds no signature when no signer is set', () => {
    const { hub, chat } = setup();
    expect(hub.append('demo', user('hello')).sig).toBeUndefined();
    expect(fs.readFileSync(chat, 'utf-8')).not.toContain('"sig"');
    expect(signedChat.verifyQuote({ chatFile: chat, slug: 'demo', quote: 'hello' }).ok).toBe(false);
  });
});
