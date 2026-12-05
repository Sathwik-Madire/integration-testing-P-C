import { describe, expect, it } from 'vitest';
import { blockedText, BUSY_TEXT, CREDITS_TEXT, limitMessage, plausibleReset, CHOICE_CLOSING, INTERRUPTED_TEXT, isWaitingForPerson, usageLimitFromText, usageLimitText } from '../src/run-outcome.js';
import { STUDIO_STYLE } from '../src/runner.js';
import { CHOICE_FORMAT, parseChoices } from '../../shared/choice.js';

describe('the closing choice sentence', () => {
  it('is the sentence the agent is told to use, so the detector and the prompt cannot drift', () => {
    expect(STUDIO_STYLE).toContain(CHOICE_CLOSING);
  });
  it('tells the agent that a bare "continue" answers an open question with its recommendation', () => {
    expect(STUDIO_STYLE).toMatch(/"continue"/);
    expect(STUDIO_STYLE).toMatch(/accept your recommendation/);
  });
});

describe('the one question format of every engine', () => {
  it('is in the instructions of every run', () => expect(STUDIO_STYLE).toContain(CHOICE_FORMAT));
  it('is read back as buttons, the recommended one first, from an answer written the way the format says', () => {
    const text = `Question 2 of 5: how long are retries kept?\n\nA. Keep them for 7 days, which is cheap\nB. Keep them for 30 days (recommended), which meets the audit need\nC. Keep them forever\n\nI recommend B because the audit rule asks for 30 days.\n\n${CHOICE_CLOSING}`;
    const choices = parseChoices(text);
    expect(choices?.[0]).toMatchObject({ recommended: true });
    expect(choices?.map((c) => c.label[0])).toEqual(['B', 'A', 'C']);
  });
  it('tells the agent never to ask for the word approve', () => expect(CHOICE_FORMAT).toMatch(/Approve button/));
});

describe('isWaitingForPerson', () => {
  it('sees a question mark at the end', () => expect(isWaitingForPerson('Which loan types should it cover?')).toBe(true));
  it('sees a question mark followed by markdown or quotes', () => {
    expect(isWaitingForPerson('**May I stop it?** Please answer "yes".')).toBe(true);
    expect(isWaitingForPerson('Shall I go ahead?"')).toBe(true);
  });
  it('sees the closing sentence even with its full stop, other quotes or its own wording', () => {
    expect(isWaitingForPerson(`Question one is about retries.\n\nI recommend three.\n\n${CHOICE_CLOSING}`)).toBe(true);
    expect(isWaitingForPerson('I recommend A.\n\nYou can answer with a choice, or say “recommended”.')).toBe(true);
    expect(isWaitingForPerson('A or B.\n\nYou can answer with a choice, say "recommended", or say "accept all recommendations" to take my recommendation for all eight questions.')).toBe(true);
  });
  it('sees a request to reply or to tell me', () => {
    expect(isWaitingForPerson('Reply **"yes, restart it"** and I will go on. Reply **"no"** and I will leave it.')).toBe(true);
    expect(isWaitingForPerson("If you would rather close it first, tell me and I'll re-run the tests.")).toBe(true);
  });
  it('looks at the last two paragraphs, not the whole report', () => {
    expect(isWaitingForPerson('Is this clear?\n\nOne.\n\nTwo.\n\nThree.')).toBe(false);
    expect(isWaitingForPerson('Intro.\n\nMay I stop Camunda?\n\nIf you say no, the stage stays open.')).toBe(true);
  });
  it('does not take a web address with a query for a question', () => expect(isWaitingForPerson('Open http://localhost:5173/app?x=1 to see it.')).toBe(false));
  it('is false for a run that simply stopped', () => {
    expect(isWaitingForPerson("I'll check what is running now.")).toBe(false);
    expect(isWaitingForPerson('')).toBe(false);
  });
});

describe('usage limits', () => {
  it('is recognised from the session-limit text and its reset time is read', () => {
    expect(usageLimitFromText("You've hit your session limit · resets 4:30pm (Asia/Kolkata)")).toEqual({ resetsAt: '4:30pm (Asia/Kolkata)' });
    expect(usageLimitFromText('You have reached your usage limit. Resets in 3 hours.')).toEqual({ resetsAt: 'in 3 hours' });
  });
  it('is recognised without a reset time and from a rate-limit or 429 text', () => {
    expect(usageLimitFromText('API Error: 429 Too Many Requests')).toEqual({ resetsAt: null });
    expect(usageLimitFromText("You've hit your weekly limit")).toEqual({ resetsAt: null });
  });
  it('is not taken from ordinary or long text', () => {
    expect(usageLimitFromText('The plan sets a rate limit of 10 per minute on the API.'.repeat(30))).toBeNull();
    expect(usageLimitFromText('Done.')).toBeNull();
  });
  it('is a plain message with the real cause and the reset time, and nothing else', () => {
    expect(usageLimitText('4:30pm (Asia/Kolkata)')).toBe("Your coding agent's usage limit was reached. It resets at 4:30pm (Asia/Kolkata). Send a message after that to continue; nothing was lost.");
    expect(usageLimitText(null)).toBe("Your coding agent's usage limit was reached. Send a message once it is available again to continue; nothing was lost.");
  });
});

describe('blocked and interrupted wording', () => {
  it('names the kind of action, never the command, and says where to start Camunda', () => {
    const text = blockedText(['Bash'], false);
    expect(text).toContain('run a command');
    expect(text).toContain('Live run');
    expect(text).not.toMatch(/Bash/);
  });
  it('says the earlier work is saved when the agent had already answered', () => {
    expect(blockedText(['Write'], true)).toContain('saved');
    expect(blockedText(['Write'], false)).not.toContain('saved');
  });
  it('explains an interrupted run', () => {
    expect(INTERRUPTED_TEXT).toMatch(/restarted while this was running/);
    expect(INTERRUPTED_TEXT).toMatch(/Send a message/);
    expect(INTERRUPTED_TEXT).toMatch(/code changes/);
  });
});

describe('endings taken from real chats that were wrongly shown as "the run ended" (sanitised)', () => {
  const real = [
    'I recommend the second option because it keeps retries in one place.\n\nYou can answer with a choice, say "recommended", or say "accept all recommendations" to take my recommendation for all eight questions.',
    'Last point. I recommend A.\n\nYou can answer with a choice, say "recommended", or say "accept all recommendations" to take my recommendation for the remaining questions.',
    'Last point. I recommend A.\n\nYou can answer with a choice or say "recommended". This is the last question, so your answer takes us straight to the plan.',
    'I am not sure "continue" means yes.\n\n**May I stop the running process and start it again with the clock setting on?** Please answer "yes, restart it" or "no".\n\nIf you say no, I cannot run those two tests. The stage would stay open.',
    '"Continue" still is not a clear yes or no.\n\nReply **"yes, restart it"** and I will stop it and start it again. Reply **"no"** and I will leave it running, but the stage cannot be closed.',
    'I cannot run those two tests while it runs. If you have closed it and started it again from its standard folder, tell me and I will re-run the two tests and close the stage.',
  ];
  it.each(real.map((t, i) => [i, t]))('case %i is waiting for the person', (_i, text) => {
    expect(isWaitingForPerson(text as string)).toBe(true);
  });
  it('the real "check what is running" stop is still an unfinished run', () => {
    expect(isWaitingForPerson("I'll check what is running now.")).toBe(false);
  });
  it('the real session-limit notice is a limit, not a generic failure', () => {
    expect(usageLimitFromText("You've hit your session limit · resets 10:10pm (Asia/Kolkata)")).toEqual({ resetsAt: '10:10pm (Asia/Kolkata)' });
  });
});

describe('the reset time an agent event reports (its unit is not documented)', () => {
  const now = Date.UTC(2026, 10, 15, 10, 0, 0);
  const in2h = now + 2 * 3600_000;
  it('accepts seconds and milliseconds alike', () => {
    expect(plausibleReset(in2h / 1000, now)).toBe(in2h);
    expect(plausibleReset(in2h, now)).toBe(in2h);
  });
  it('drops a value in the past, too far ahead (over 8 days) or not a time', () => {
    expect(plausibleReset(now / 1000 - 60, now)).toBeNull();
    expect(plausibleReset((now + 9 * 86400_000) / 1000, now)).toBeNull();
    expect(plausibleReset(5, now)).toBeNull();
    expect(plausibleReset(Number.NaN, now)).toBeNull();
    expect(plausibleReset(null, now)).toBeNull();
  });
});

describe('limitMessage', () => {
  const now = Date.UTC(2026, 10, 15, 10, 0, 0);
  const at = (now + 3600_000) / 1000;
  it("prefers the time in the agent's own message over the event time", () => {
    expect(limitMessage({ epoch: at, credits: false, busy: false }, '3:45pm', now)).toBe(usageLimitText('3:45pm'));
  });
  it('uses the event time when the text gave none, and none when it is implausible', () => {
    expect(limitMessage({ epoch: at, credits: false, busy: false }, null, now)).toMatch(/It resets at \d{1,2}:\d{2}\s?[AP]M\./);
    expect(limitMessage({ epoch: 12, credits: false, busy: false }, null, now)).toBe(usageLimitText(null));
  });
  it('says credits are needed instead of a reset time', () => {
    expect(limitMessage({ epoch: at, credits: true, busy: false }, '3:45pm', now)).toBe(CREDITS_TEXT);
    expect(CREDITS_TEXT).toContain('needs credits or a plan upgrade');
    expect(CREDITS_TEXT).not.toContain('resets');
  });
  it('says the service is busy for an overload, which is not a usage limit', () => {
    expect(limitMessage({ epoch: null, credits: false, busy: true }, null, now)).toBe(BUSY_TEXT);
    expect(BUSY_TEXT).toContain('busy');
    expect(BUSY_TEXT).not.toContain('usage limit');
  });
});

describe('weekly and model-specific limit notices', () => {
  it.each([
    "You've hit your weekly limit \u00B7 resets Nov 20, 3pm",
    "You've hit your Opus limit \u00B7 resets 3:45pm",
    "You've hit your Sonnet limit \u00B7 resets 3:45pm",
  ])('%s', (text) => expect(usageLimitFromText(text)?.resetsAt).toMatch(/\d/));
});
