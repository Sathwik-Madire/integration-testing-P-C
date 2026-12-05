import { Copy } from 'lucide-react';
import { useState } from 'react';
import { useConfig } from '../hooks/useConfig';
import { detectOs, OS_LABEL, osOrder, type OsName } from '../lib/os';
import { secondary } from '../lib/ui';

const PLACEHOLDER = 'your key here';

/** The lines a person types themselves, with a placeholder where their own key goes. Studio never runs them and never holds a key. */
export function commandsFor(os: OsName, name: string, withConnectorSecret = true): string[] {
  // The SECRET_ copy is only for Camunda 8 Run's connector; an engine that has none needs the first line alone.
  if (os === 'windows') return [`setx ${name} "${PLACEHOLDER}"`, ...(withConnectorSecret ? [`setx SECRET_${name} "${PLACEHOLDER}"`] : [])];
  return [`export ${name}="${PLACEHOLDER}"`, ...(withConnectorSecret ? [`export SECRET_${name}="${PLACEHOLDER}"`] : [])];
}

const WHERE: Record<OsName, string> = {
  windows: 'Type these in PowerShell, with your own key in place of the placeholder. Then open a new window.',
  macos: 'Add these lines to your shell profile (for example ~/.zshrc), with your own key in place of the placeholder. Then open a new Terminal window.',
  linux: 'Add these lines to your shell profile (for example ~/.bashrc), with your own key in place of the placeholder. Then open a new terminal window.',
};

/**
 * "How to set it": copy-ready lines per system. Studio never runs these commands and never stores the key. Controlled, so the
 * helper under a key field can open it.
 */
export function KeyHelp({ id, name, open, onToggle }: { id: string; name: string; open: boolean; onToggle: (open: boolean) => void }) {
  const [copied, setCopied] = useState<string | null>(null);
  const current = detectOs();
  const { has } = useConfig();
  const connectorSecret = has('c8run');

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(text);
    } catch {
      setCopied(null); // the lines are on screen to select by hand
    }
  }

  return (
    <details id={id} open={open} onToggle={(e) => onToggle((e.currentTarget as HTMLDetailsElement).open)} className="mt-3 w-full max-w-prose text-label">
      <summary className="inline-block cursor-pointer text-ink underline underline-offset-4 hover:text-course">How to set it</summary>
      <div className="mt-2 grid grid-cols-[minmax(0,1fr)] gap-3">
        <p className="m-0 text-haze">
          {connectorSecret
            ? <>The first line is for anything that reads the key by its own name, the second for Camunda 8 Run: its connector reads <span className="font-mono text-[0.85em]">SECRET_{name}</span>. </>
            : <>This line is for anything that reads the key by its own name. </>}
          Save key on this computer does this for you, in the secret store. If you set it yourself instead, Studio never runs {connectorSecret ? 'these lines' : 'it'}.
        </p>
        {osOrder(current).map((os) => (
          <div key={os} className="min-w-0">
            <h5 className="m-0 font-semibold">{OS_LABEL[os]}{os === current ? ' (this computer)' : ''}</h5>
            <p className="m-0 mt-0.5 text-small text-haze">{WHERE[os]}</p>
            {commandsFor(os, name, connectorSecret).map((line) => (
              <div key={line} className="mt-1.5 flex items-center gap-2">
                <code className="min-w-0 flex-1 break-all rounded-[10px] bg-raised px-3 py-2 font-mono text-[0.85em]">{line}</code>
                <button type="button" className={`${secondary} inline-flex shrink-0 items-center gap-1.5`} aria-label={`Copy: ${line}`} onClick={() => void copy(line)}>
                  <Copy size={14} aria-hidden="true" /> {copied === line ? 'Copied' : 'Copy'}
                </button>
              </div>
            ))}
          </div>
        ))}
      </div>
    </details>
  );
}
