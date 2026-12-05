import { PanelRightClose, PanelRightOpen } from 'lucide-react';
import { secondary } from '../lib/ui';

interface Props {
  hidden: boolean;
  onToggle: () => void;
  /** New replies since the chat was hidden. */
  unread: number;
  /** A question or an approval waits for the person. */
  needsYou: boolean;
  controls: string;
}

/** Hides or shows the chat. Always on screen, and says on itself when something happened in the hidden chat. */
export function ChatToggle({ hidden, onToggle, unread, needsYou, controls }: Props) {
  const note = needsYou ? 'waiting for you' : unread > 0 ? `${unread} new ${unread === 1 ? 'message' : 'messages'}` : '';
  const Icon = hidden ? PanelRightOpen : PanelRightClose;
  return (
    <button
      type="button" onClick={onToggle} aria-expanded={!hidden} aria-controls={controls}
      aria-label={hidden ? `Show chat${note ? `, ${note}` : ''}` : 'Hide chat'}
      title={hidden ? 'Show the chat' : 'Hide the chat to give the screen more room'}
      className={`${secondary} relative inline-flex items-center gap-2`}
    >
      <Icon size={15} aria-hidden="true" />
      <span aria-hidden="true">{hidden ? 'Show chat' : 'Hide chat'}</span>
      {hidden && note !== '' && (
        <span
          data-testid="chat-badge" aria-hidden="true"
          className={`absolute -right-2 -top-2 flex h-5 min-w-5 items-center justify-center rounded-full border border-surface px-1 text-label font-semibold leading-none ${needsYou ? 'bg-lantern text-course-ink' : 'bg-course text-course-ink'}`}
        >
          {needsYou ? '!' : unread > 9 ? '9+' : unread}
        </span>
      )}
    </button>
  );
}

/** The handle on the chat's left edge: drag it, or use the arrow keys, to change the width. Double-click restores the usual width. */
export function ChatSplitter({ handleProps, dragging }: { handleProps: object; dragging: boolean }) {
  return (
    <div
      {...handleProps} data-testid="chat-splitter" data-dragging={dragging}
      title="Drag to resize the chat"
      className={`group absolute inset-y-0 -left-1.5 z-10 hidden w-3 cursor-col-resize touch-none justify-center lg:flex focus-visible:outline-none ${dragging ? '[&>span]:bg-course' : ''}`}
    >
      <span aria-hidden="true" className="w-0.5 bg-rule transition-colors group-hover:bg-course group-focus-visible:bg-course" />
    </div>
  );
}
