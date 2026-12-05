import '@fontsource-variable/jetbrains-mono';
import '@fontsource-variable/geist';
import '@fontsource/ibm-plex-sans/500.css';
import '@fontsource/ibm-plex-sans/600.css';
import '@fontsource/ibm-plex-sans/700.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { startPersonProof } from './api/person';
import { App } from './App';
import { AuthGate } from './components/AuthGate';
import './index.css';

// A link from Studio's window is used before the page draws, so the first requests already carry the proof (api/person.ts).
void startPersonProof().finally(() =>
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <AuthGate>
        <App />
      </AuthGate>
    </StrictMode>,
  ),
);
