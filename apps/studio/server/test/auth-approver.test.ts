import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { AgentTokens } from '../src/agent-secret.js';
import { asActor, currentActor, NO_ACTOR_MESSAGE } from '../src/auth/actor.js';
import { authGate } from '../src/auth/rules.js';
import { recordSignedApproval } from '../src/approval-key.js';
import { fakeAuth, TEST_ADMIN, TEST_DEVELOPER } from './helpers.js';

describe('who is recorded as the approver', () => {
  it('is the verified person of the request, visible to everything the request starts, and to nothing outside it', async () => {
    const app = express();
    const api = express.Router();
    api.use(authGate(fakeAuth(TEST_DEVELOPER), new AgentTokens()));
    // Work that continues after the handler has already awaited still knows who asked.
    api.get('/projects', async (_req, res) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      res.json({ actor: currentActor() ?? null });
    });
    app.use('/api', api);
    const [one, two] = await Promise.all([request(app).get('/api/projects'), request(app).get('/api/projects')]);
    expect(one.body).toEqual({ actor: TEST_DEVELOPER.username });
    expect(two.body).toEqual({ actor: TEST_DEVELOPER.username });
    expect(currentActor()).toBeUndefined();
    expect(asActor('someone', () => currentActor())).toBe('someone');
    expect(currentActor()).toBeUndefined();
  });

  it('two people at once are never mixed up', async () => {
    const app = express();
    const api = express.Router();
    let turn = 0;
    // Each request is answered as the person the (fake) session says, alternating.
    const alternating = { identify: async () => ({ kind: 'user' as const, user: turn++ % 2 === 0 ? TEST_ADMIN : TEST_DEVELOPER, ref: null }) };
    api.use(authGate(alternating, new AgentTokens()));
    api.get('/projects', async (_req, res) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      res.json({ actor: currentActor() });
    });
    app.use('/api', api);
    const answers = await Promise.all([1, 2, 3, 4].map(() => request(app).get('/api/projects')));
    expect(answers.map((a) => a.body.actor).sort()).toEqual([TEST_ADMIN.username, TEST_ADMIN.username, TEST_DEVELOPER.username, TEST_DEVELOPER.username]);
  });

  it('is refused for a signed approval when nobody is named, before anything is run', () => {
    const none = recordSignedApproval({ repoRoot: '.', projectDir: '.', stage: 's', version: 1, by: '', studioDir: '.', sha256: 'a'.repeat(64) });
    expect(none).toBe(NO_ACTOR_MESSAGE);
    expect(recordSignedApproval({ repoRoot: '.', projectDir: '.', stage: 's', version: 1, by: '   ', studioDir: '.', sha256: 'a'.repeat(64) })).toBe(NO_ACTOR_MESSAGE);
  });
});
