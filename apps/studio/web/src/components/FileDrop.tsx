import { useRef, useState } from 'react';
import type { CheckView } from '../hooks/useDocumentChecks';
import { secondary } from '../lib/ui';
import { FileList } from './FileList';

interface Props {
  /** The line inside the zone, for example "Drop requirements files here". */
  prompt: string;
  hint: string;
  /** The types the picker offers; the server decides what is accepted. */
  extensions: string[] | undefined;
  pickerLabel: string;
  listLabel: string;
  files: File[];
  onAdd: (picked: File[]) => void;
  onRemove: (file: File) => void;
  /** The check result for a file, or undefined when it is not being checked. */
  view: (file: File) => CheckView | undefined;
  onAcknowledge: (file: File, on: boolean) => void;
  /** "Use anyway" for one file inside a zip of the BRD folder; give it wherever a zip is accepted. */
  onAcknowledgeEntry?: (file: File, entryPath: string, on: boolean) => void;
  /** Gives each file that can be shown a Preview button (not a zip, which only lists its file names). */
  onPreview?: (file: File, button: HTMLButtonElement) => void;
  previewing?: File | null;
  /** A smaller zone, for input that is optional. */
  quiet?: boolean;
  /** The files are a Camunda 7 project (the migration): a zip is described as project files, not documents. */
  project?: boolean;
}

/** A drop zone with a picker and the list of what was chosen, each file with its check result, so every kind of upload behaves the same way. */
export function FileDrop({ prompt, hint, extensions, pickerLabel, listLabel, files, onAdd, onRemove, view, onAcknowledge, onAcknowledgeEntry, onPreview, previewing, quiet = false, project = false }: Props) {
  const [dragging, setDragging] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const choose = useRef<HTMLButtonElement>(null);

  return (
    <>
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          onAdd([...e.dataTransfer.files]);
        }}
        className={`border border-dashed px-6 text-center transition-colors ${quiet ? 'py-5' : 'py-8'} ${dragging ? 'border-course bg-raised' : 'border-control bg-surface'}`}
      >
        <p className="m-0 text-body text-ink">{prompt}</p>
        <p className="m-0 mt-1 text-label text-haze">{hint}</p>
        {/* The input is emptied after the change so the same file can be chosen again; the files are copied out first because the list is live. */}
        <input ref={picker} type="file" multiple hidden accept={extensions?.join(',')} aria-label={pickerLabel} onChange={(e) => { onAdd([...(e.target.files ?? [])]); e.target.value = ''; }} />
        <button ref={choose} type="button" className={`${secondary} mt-3`} onClick={() => picker.current?.click()}>Choose files</button>
      </div>

      <FileList files={files} listLabel={listLabel} view={view} onAcknowledge={onAcknowledge} onAcknowledgeEntry={onAcknowledgeEntry} onRemove={onRemove} onPreview={onPreview} previewing={previewing} onEmptied={() => choose.current?.focus()} project={project} />
    </>
  );
}
