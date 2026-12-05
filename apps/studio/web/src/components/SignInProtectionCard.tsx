import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { api, ApiError } from '../api/client';
import type { LoginProtectionStatus } from '../api/people';
import { primary, secondary } from '../lib/ui';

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

/**
 * The limit on wrong passwords. A password is typed on Keycloak's own sign-in page and never reaches Studio, so the limit is Keycloak's. This card says whether
 * it is on and lets an administrator turn it on: Studio then sets the few Keycloak settings for it, as that administrator, and nothing else.
 */
export function SignInProtectionCard() {
  const [status, setStatus] = useState<LoginProtectionStatus | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [working, setWorking] = useState<'look' | 'apply' | null>(null);
  const titleId = useId();
  const latest = useRef(0);

  const look = useCallback(async () => {
    const mine = ++latest.current;
    setWorking('look');
    setNotice(null);
    try {
      const next = await api.loginProtection();
      if (mine === latest.current) { setStatus(next); setError(null); }
    } catch (e) {
      if (mine === latest.current) { setStatus(null); setError(e); }
    } finally {
      if (mine === latest.current) setWorking(null);
    }
  }, []);

  useEffect(() => { void look(); }, [look]);

  const turnOn = async () => {
    if (working !== null) return;
    const mine = ++latest.current;
    setWorking('apply');
    setNotice(null);
    setError(null);
    try {
      const done = await api.applyLoginProtection();
      if (mine !== latest.current) return;
      setStatus(done);
      setNotice('Turned on, and Keycloak confirmed it.');
    } catch (e) {
      if (mine === latest.current) setError(e);
    } finally {
      if (mine === latest.current) setWorking(null);
    }
  };

  return (
    <section aria-labelledby={titleId} className="mt-8 rounded-[10px] border border-rule bg-surface p-4">
      <h2 id={titleId} className="m-0 text-section font-semibold text-ink">Sign-in protection</h2>
      <p className="m-0 mt-1 max-w-prose text-small text-haze">Stops people from guessing passwords. Keycloak, where people sign in, keeps count and makes them wait.</p>

      <div aria-live="polite" className="mt-3 min-h-[1.5rem]">
        {status && <p className="m-0 text-ink">{status.summary}</p>}
        {!status && error === null && <p className="m-0 text-haze">Checking…</p>}
        {notice && <p className="m-0 mt-1 text-ink">{notice}</p>}
        {error !== null && <div className="mt-1"><Problem error={error} /></div>}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {status && !status.matches && (
          <button type="button" className={primary} disabled={working !== null} onClick={() => void turnOn()}>{working === 'apply' ? 'Turning on…' : 'Turn on'}</button>
        )}
        <button type="button" className={secondary} disabled={working !== null} onClick={() => void look()}>Check again</button>
      </div>

      <p className="m-0 mt-3 max-w-prose text-small text-haze">While someone is waiting, Keycloak still says &quot;Invalid username or password&quot;. That is on purpose, so nobody can tell a locked account from a wrong password. An administrator can unlock a person in Keycloak at any time.</p>

      {status && status.technical.length > 0 && (
        <details className="mt-2 text-small text-haze">
          <summary className="cursor-pointer">Technical details</summary>
          <p className="m-0 mt-1 max-w-prose">Keycloak settings that differ from Orkest-AI&apos;s settings file (configuration/login-protection.json):</p>
          <ul className="m-0 mt-1 list-disc pl-5">{status.technical.map((line) => <li key={line} className="font-mono">{line}</li>)}</ul>
        </details>
      )}
    </section>
  );
}
