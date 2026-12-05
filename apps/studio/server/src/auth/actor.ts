import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The verified, signed-in person whose request is being handled, available to everything that request starts (a run, a database change, an approval).
 * It is set only by the sign-in gate, from a session the server verified; nothing a request sends can set it. Outside a request it is undefined,
 * and then there is nobody to name as the approver: callers refuse rather than make a name up.
 */
const actor = new AsyncLocalStorage<{ username: string; admin: boolean }>();

export const currentActor = (): string | undefined => actor.getStore()?.username;
/** Whether that person is an administrator. */
export const currentActorIsAdmin = (): boolean => actor.getStore()?.admin === true;
export const asActor = <T>(username: string, run: () => T, admin = false): T => actor.run({ username, admin }, run);

/** Runs `run` with nobody as the actor, whatever context the caller is in: for work that must not inherit another person's name. */
export const withoutActor = <T>(run: () => T): T => actor.exit(run);

/** The plain refusal for work that needs a named, signed-in person and has none. */
export const NO_ACTOR_MESSAGE = 'Sign in to Orkest-AI first: this needs to be recorded under your name.';
