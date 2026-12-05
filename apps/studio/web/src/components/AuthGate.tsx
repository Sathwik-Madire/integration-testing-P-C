import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { fetchSession, restorePlace, retryDelay, signOut as endSession, startSignIn, type SessionState } from '../api/auth';
import { SESSION_KEPT_EVENT, watchSessionEnd } from '../api/person';
import { useRoute } from '../hooks/useRoute';
import { PublicGuide } from './guide/GuidePage';
import { AccessProvider } from '../hooks/useAccess';
import { CheckingScreen, NotSetUpScreen, SessionEndedScreen, SignInScreen, UnreachableScreen } from './SignInScreens';

type Phase = SessionState | { kind: 'checking' } | { kind: 'ended' } | { kind: 'signed-out-by-me' };

/**
 * Nothing of the app is drawn until Studio says who is using it. Every other answer is a screen that says, in plain words, what is going on and what to do.
 * No screen starts a sign-in by itself: the person presses the button.
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const [phase, setPhase] = useState<Phase>({ kind: 'checking' });
  const [attempt, setAttempt] = useState(0);
  const current = useRef<Phase>(phase);
  current.current = phase;
  const placeRestored = useRef(false);
  const route = useRoute();

  const load = useCallback(async (quiet = false) => {
    const next = await fetchSession();
    if (next.kind === 'user' && !placeRestored.current) {
      placeRestored.current = true;
      restorePlace();
    }
    setPhase((before) => {
      // A look made in the background changes the screen only when it brings news.
      if (quiet && before.kind === 'user' && next.kind === 'user') return before;
      if (quiet && before.kind === 'user' && next.kind !== 'signed-out') return before;
      // A person who was signed in and now is not has "lost" a session; a person who never was is simply signed out.
      if (next.kind === 'signed-out' && before.kind === 'user') return { kind: 'ended' };
      if (next.kind === 'signed-out' && (before.kind === 'ended' || before.kind === 'signed-out-by-me')) return before;
      return next;
    });
    if (next.kind === 'unreachable') setAttempt((n) => n + 1);
    else setAttempt(0);
  }, []);

  useEffect(() => {
    // The first look is made after the page has said it wants to hear about an ended session, so an answer to it cannot send the browser away by itself.
    const stopWatching = watchSessionEnd(() => setPhase((before) => (before.kind === 'user' ? { kind: 'ended' } : before)));
    void load();
    const again = () => void load(current.current.kind === 'user');
    window.addEventListener(SESSION_KEPT_EVENT, again);
    window.addEventListener('focus', again);
    return () => {
      stopWatching();
      window.removeEventListener(SESSION_KEPT_EVENT, again);
      window.removeEventListener('focus', again);
    };
  }, [load]);

  // While the sign-in service cannot be reached, ask again with longer and longer waits.
  useEffect(() => {
    if (phase.kind !== 'unreachable') return;
    const timer = setTimeout(() => void load(), retryDelay(attempt - 1));
    return () => clearTimeout(timer);
  }, [phase.kind, attempt, load]);

  const signOut = useCallback(async () => {
    await endSession();
    setPhase({ kind: 'signed-out-by-me' });
  }, []);

  // The guide needs no sign-in: the sign-in screens link to it, so a person who cannot get in can still read how.
  if (route.name === 'guide' && phase.kind !== 'user') return <PublicGuide section={route.section} />;
  switch (phase.kind) {
    case 'user':
      return <AccessProvider user={phase.me} onSignOut={signOut}>{children}</AccessProvider>;
    case 'signed-out':
      return <SignInScreen onSignIn={startSignIn} />;
    case 'signed-out-by-me':
      return <SignInScreen onSignIn={startSignIn} note="You are signed out." />;
    case 'ended':
      return <SessionEndedScreen onSignIn={startSignIn} />;
    case 'not-set-up':
      return <NotSetUpScreen message={phase.message} />;
    case 'unreachable':
      return <UnreachableScreen message={phase.message} attempt={attempt - 1} onRetry={() => void load()} />;
    default:
      return <CheckingScreen />;
  }
}
