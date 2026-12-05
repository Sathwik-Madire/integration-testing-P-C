import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ROLE_ADMIN, ROLE_DEVELOPER, type AuthRole } from '../../../shared/types';
import { api, ApiError } from '../api/client';
import type { PeoplePage as Page, PersonEntry } from '../api/people';
import { ADMIN_ONLY_REASON, ROLE_LABEL, useAccess } from '../hooks/useAccess';
import { field, pageShell, primary, secondary } from '../lib/ui';
import { ConfirmDialog } from './ConfirmDialog';
import { NeedsAdmin } from './NeedsAdmin';
import { PageHeader, PageTitle } from './PageHeader';
import { SignInProtectionCard } from './SignInProtectionCard';

const STATUS_LABEL: Record<PersonEntry['status'], string> = { active: 'Active', invited: 'Invited, has not finished setting up', disabled: 'Turned off' };
const ROLE_NONE = 'No access yet';
const roleText = (role: PersonEntry['role']): string => (role === 'none' ? ROLE_NONE : ROLE_LABEL[role]);
const ROLES: AuthRole[] = [ROLE_ADMIN, ROLE_DEVELOPER];
const nameOf = (p: PersonEntry): string => p.name ?? p.email ?? 'this person';

function Badge({ tone, children }: { tone: 'course' | 'plain' | 'warn'; children: string }) {
  const style = tone === 'course' ? 'bg-course/15 text-ink' : tone === 'warn' ? 'bg-reef/10 text-reef' : 'bg-raised text-haze';
  return <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-label font-medium ${style}`}>{children}</span>;
}

/** What went wrong in plain words, with the technical reason behind a fold when the server gave one. */
function Problem({ error }: { error: unknown }) {
  const text = error instanceof Error ? error.message : 'Something went wrong. Try again.';
  const detail = error instanceof ApiError ? error.detail : undefined;
  return (
    <div role="alert" className="text-reef">
      <p className="m-0">{text}</p>
      {detail && <details className="mt-1 text-haze"><summary className="cursor-pointer underline underline-offset-4">Technical details</summary><span className="block pt-0.5">{detail}</span></details>}
    </div>
  );
}

type Pending =
  | { kind: 'role'; person: PersonEntry; role: AuthRole }
  | { kind: 'off'; person: PersonEntry }
  | { kind: 'on'; person: PersonEntry };

/** The people who can use Orkest-AI, for administrators. Studio asks Keycloak with the administrator's own sign-in, so Keycloak decides what is allowed. */
export function PeoplePage() {
  const { isAdmin } = useAccess();
  const [page, setPage] = useState<Page | null>(null);
  const [search, setSearch] = useState('');
  const [applied, setApplied] = useState('');
  const [first, setFirst] = useState(0);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const searchId = useId();
  const latest = useRef(0);

  const load = useCallback(async () => {
    const mine = ++latest.current;
    setLoading(true);
    try {
      const next = await api.people({ search: applied, first });
      if (mine === latest.current) { setPage(next); setError(null); }
    } catch (e) {
      if (mine === latest.current) setError(e);
    } finally {
      if (mine === latest.current) setLoading(false);
    }
  }, [applied, first]);

  useEffect(() => {
    if (isAdmin) void load();
  }, [isAdmin, load]);

  if (!isAdmin) {
    return (
      <div className={pageShell}>
        <PageHeader><PageTitle title="People" info="Who can use Orkest-AI, and what they may do." /></PageHeader>
        <p className="m-0 max-w-prose text-body text-haze">{ADMIN_ONLY_REASON} You can ask an administrator to add or change people.</p>
        <div className="mt-4"><NeedsAdmin action="settings.edit"><button type="button" className={primary}>Invite person</button></NeedsAdmin></div>
      </div>
    );
  }

  const total = page?.total ?? 0;
  const size = page?.max ?? 1;
  const from = page && page.people.length > 0 ? first + 1 : 0;
  const to = first + (page?.people.length ?? 0);

  return (
    <div className={pageShell}>
      <PageHeader>
        <PageTitle title="People" info="Who can use Orkest-AI, and what they may do." />
        <button type="button" className={primary} onClick={() => { setNotice(null); setInviting(true); }}>Invite person</button>
      </PageHeader>

      <form role="search" className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); setFirst(0); setApplied(search.trim()); }}>
        <div className="min-w-[14rem] flex-1 sm:max-w-sm">
          <label htmlFor={searchId} className="mb-1 block text-label text-haze">Find a person</label>
          <input id={searchId} className={field} type="search" value={search} maxLength={200} placeholder="Name or email" onChange={(e) => setSearch(e.target.value)} />
        </div>
        <button type="submit" className={secondary}>Search</button>
        {applied !== '' && <button type="button" className={secondary} onClick={() => { setSearch(''); setApplied(''); setFirst(0); }}>Show everyone</button>}
      </form>

      <div aria-live="polite" className="mt-3 min-h-[1.5rem]">
        {notice && <p className="m-0 text-ink">{notice}</p>}
        {error !== null && <Problem error={error} />}
      </div>

      <div className="mt-2 overflow-x-auto rounded-[10px] border border-rule bg-surface">
        <table className="w-full min-w-[40rem] border-collapse text-left text-body">
          <caption className="sr-only">People who can use Orkest-AI</caption>
          <thead>
            <tr className="border-b border-rule text-label text-haze">
              <th scope="col" className="px-4 py-2.5 font-medium">Person</th>
              <th scope="col" className="px-4 py-2.5 font-medium">Role</th>
              <th scope="col" className="px-4 py-2.5 font-medium">Status</th>
              <th scope="col" className="px-4 py-2.5 text-right font-medium">Actions</th>
            </tr>
          </thead>
          <tbody>
            {page?.people.map((p) => {
              const otherRole: AuthRole = p.role === ROLE_ADMIN ? ROLE_DEVELOPER : ROLE_ADMIN;
              return (
                <tr key={p.id} className="border-b border-rule last:border-b-0 align-top">
                  <th scope="row" className="px-4 py-3 font-normal">
                    <span className="block font-medium text-ink">{nameOf(p)}{p.self && <span className="ml-2 text-label font-normal text-haze">(you)</span>}</span>
                    {p.name && p.email && <span className="block text-label text-haze">{p.email}</span>}
                  </th>
                  <td className="px-4 py-3"><Badge tone={p.role === ROLE_ADMIN ? 'course' : 'plain'}>{roleText(p.role)}</Badge></td>
                  <td className="px-4 py-3"><Badge tone={p.status === 'active' ? 'plain' : 'warn'}>{STATUS_LABEL[p.status]}</Badge>{p.emailVerified === false && <span className="mt-1 block text-label text-haze">Email not verified</span>}</td>
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap justify-end gap-x-4 gap-y-1">
                      <button type="button" className="min-h-8 text-ink underline underline-offset-4 disabled:text-haze disabled:no-underline" disabled={p.self && p.role === ROLE_ADMIN} title={p.self ? 'You cannot take the administrator role away from yourself.' : undefined} onClick={() => { setNotice(null); setPending({ kind: 'role', person: p, role: otherRole }); }}>
                        {p.role === ROLE_ADMIN ? 'Make developer' : p.role === ROLE_DEVELOPER ? 'Make administrator' : 'Give access'}
                      </button>
                      {p.enabled
                        ? <button type="button" className="min-h-8 text-reef underline underline-offset-4 disabled:text-haze disabled:no-underline" disabled={p.self} title={p.self ? 'You cannot turn off your own account.' : undefined} onClick={() => { setNotice(null); setPending({ kind: 'off', person: p }); }}>Turn off</button>
                        : <button type="button" className="min-h-8 text-ink underline underline-offset-4" onClick={() => { setNotice(null); setPending({ kind: 'on', person: p }); }}>Turn on</button>}
                      {p.emailVerified === false && p.enabled && <button type="button" className="min-h-8 text-ink underline underline-offset-4" onClick={() => void verify(p)}>Send verification email</button>}
                      {p.status === 'invited' && <button type="button" className="min-h-8 text-ink underline underline-offset-4" onClick={() => void resend(p)}>Resend invitation</button>}
                    </div>
                  </td>
                </tr>
              );
            })}
            {page && page.people.length === 0 && <tr><td colSpan={4} className="px-4 py-6 text-haze">{applied ? 'Nobody matches that search.' : 'There is nobody here yet. Use "Invite person" to add the first person.'}</td></tr>}
            {!page && error === null && <tr><td colSpan={4} className="px-4 py-6 text-haze">Loading…</td></tr>}
          </tbody>
        </table>
      </div>

      {page && total > 0 && (
        <nav aria-label="Pages of people" className="mt-3 flex flex-wrap items-center justify-between gap-2 text-label text-haze">
          <span>Showing {from} to {to} of {total}</span>
          <span className="flex gap-2">
            <button type="button" className={secondary} disabled={first === 0 || loading} onClick={() => setFirst(Math.max(0, first - size))}>Previous</button>
            <button type="button" className={secondary} disabled={to >= total || loading} onClick={() => setFirst(first + size)}>Next</button>
          </span>
        </nav>
      )}

      <SignInProtectionCard />

      <InviteDialog open={inviting} onClose={() => setInviting(false)} onDone={(_p, text) => { setInviting(false); setNotice(text); void load(); }} />
      <ChangeDialog pending={pending} onClose={() => setPending(null)} onDone={(text) => { setPending(null); setNotice(text); void load(); }} />
    </div>
  );

  async function verify(p: PersonEntry) {
    setNotice(null);
    try {
      await api.sendVerificationEmail(p.id);
      setError(null);
      setNotice(`A verification email was sent to ${p.email ?? 'this person'}. Their address counts as verified when they open it.`);
    } catch (e) {
      setError(e);
    }
  }

  async function resend(p: PersonEntry) {
    setNotice(null);
    try {
      await api.resendInvite(p.id);
      setError(null);
      setNotice(`The invitation was sent again to ${p.email ?? 'this person'}.`);
    } catch (e) {
      setError(e);
    }
  }
}

function InviteDialog({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: (person: PersonEntry, notice: string) => void }) {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<AuthRole>(ROLE_DEVELOPER);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const emailId = useId();
  const roleId = useId();
  useEffect(() => { if (open) { setEmail(''); setRole(ROLE_DEVELOPER); setError(null); } }, [open]);
  const blocked = email.trim() === '';
  const submit = async () => {
    if (blocked) return;
    setWorking(true);
    setError(null);
    try {
      const person = await api.invitePerson(email.trim(), role);
      onDone(person, `An invitation was sent to ${person.email ?? 'the new person'}.`);
    } catch (e) {
      setError(e);
    } finally {
      setWorking(false);
    }
  };
  return (
    <ConfirmDialog open={open} title="Invite a person" confirmLabel="Send invitation" cancelLabel="Cancel" affirmative wide working={working} workingLabel="Working…" confirmDisabled={blocked} onConfirm={() => void submit()} onCancel={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }} className="space-y-3">
        <p className="m-0">Keycloak emails them a link to choose their own password. Until they do, they cannot sign in. Nobody else ever sees their password.</p>
        <div>
          <label htmlFor={emailId} className="mb-1 block text-label text-ink">Email address</label>
          <input id={emailId} className={field} type="email" autoComplete="off" value={email} maxLength={254} onChange={(e) => setEmail(e.target.value)} />
        </div>
        <div>
          <label htmlFor={roleId} className="mb-1 block text-label text-ink">What may they do?</label>
          <select id={roleId} className={field} value={role} onChange={(e) => setRole(e.target.value as AuthRole)}>
            {ROLES.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}{r === ROLE_ADMIN ? ' (can change settings and manage people)' : ' (builds and runs projects)'}</option>)}
          </select>
        </div>
        <div aria-live="polite">{error !== null && <Problem error={error} />}</div>
      </form>
    </ConfirmDialog>
  );
}

function ChangeDialog({ pending, onClose, onDone }: { pending: Pending | null; onClose: () => void; onDone: (text: string) => void }) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const last = useRef<Pending | null>(null);
  if (pending) last.current = pending;
  useEffect(() => { setError(null); }, [pending]);
  const shown = pending ?? last.current;
  if (!shown) return null;
  const who = nameOf(shown.person);
  const copy = {
    role: { title: `Change ${who}'s role`, body: `${who} will become ${ROLE_LABEL[(shown as { role: AuthRole }).role] ?? ''}. It applies the next time their sign-in is renewed, within the hour.`, label: 'Change role', done: `${who} is now ${ROLE_LABEL[(shown as { role: AuthRole }).role] ?? ''}.` },
    off: { title: `Turn off ${who}?`, body: `${who} will be signed out and cannot sign in until you turn them on again.`, label: 'Turn off', done: `${who} was turned off.` },
    on: { title: `Turn on ${who}?`, body: `${who} will be able to sign in again.`, label: 'Turn on', done: `${who} was turned on.` },
  }[shown.kind];
  const confirm = async () => {
    setWorking(true);
    setError(null);
    try {
      if (shown.kind === 'role') await api.changePersonRole(shown.person.id, shown.role);
      else if (shown.kind === 'off') await api.disablePerson(shown.person.id);
      else await api.enablePerson(shown.person.id);
      onDone(copy.done);
    } catch (e) {
      setError(e);
    } finally {
      setWorking(false);
    }
  };
  return (
    <ConfirmDialog open={pending !== null} title={copy.title} confirmLabel={copy.label} cancelLabel="Cancel" affirmative={shown.kind !== 'off'} working={working} onConfirm={() => void confirm()} onCancel={onClose} error={null}>
      <p className="m-0">{copy.body}</p>
      {error !== null && <div className="mt-3"><Problem error={error} /></div>}
    </ConfirmDialog>
  );
}
