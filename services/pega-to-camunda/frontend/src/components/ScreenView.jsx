import { useId } from "react";
import { asText } from "../lib/format.js";
import { fieldKind, flag, plainLabel, tableOf } from "../lib/screen.js";
import { Scroll, useMore } from "./common.jsx";

const INPUT_TYPES = { text: "text", number: "number", date: "date", datetime: "datetime-local", email: "email", tel: "tel", url: "url" };
const MAX_DEPTH = 10;

function Hint({ id, field, info }) {
  const readOnly = flag(field.read_only);
  const required = flag(field.required);
  const notes = [
    info.known ? info.component : `${info.component} (no direct equivalent, shown as text)`,
    field.property,
    readOnly.on && "read-only",
    readOnly.when && `read-only when ${readOnly.when}`,
    required.when && `required when ${required.when}`,
    (info.kind === "select" || info.kind === "radio") && !field.options?.length && "the export holds no option list",
  ].filter(Boolean);
  return <span id={id} className="hint">{notes.join(", ")}</span>;
}

const Required = () => (
  <>
    <span aria-hidden="true" className="required"> *</span>
    <span className="visually-hidden"> (required)</span>
  </>
);

/** One field of a screen as the control it would be. The values typed here go nowhere. */
function Field({ field }) {
  const id = useId();
  const info = fieldKind(field);
  const readOnly = flag(field.read_only).on;
  const required = flag(field.required).on && !readOnly;
  const label = plainLabel(field.label) || field.property;
  const options = Array.isArray(field.options) ? field.options : [];
  const kind = (info.kind === "select" || info.kind === "radio") && !options.length ? "text" : info.kind;
  const described = { id, "aria-describedby": `${id}-hint` };

  if (kind === "radio") {
    return (
      <fieldset className="control" aria-describedby={`${id}-hint`}>
        <legend>{label}{required && <Required />}</legend>
        {options.map((o, i) => (
          <label key={i} className="check">
            <input type="radio" name={id} value={o.value} disabled={readOnly} required={required} /> {o.label}
          </label>
        ))}
        <Hint id={`${id}-hint`} field={field} info={info} />
      </fieldset>
    );
  }
  let control;
  if (kind === "select") {
    control = (
      <select {...described} disabled={readOnly} required={required} defaultValue="">
        <option value="">Select</option>
        {options.map((o, i) => <option key={i} value={o.value}>{o.label}</option>)}
      </select>
    );
  } else if (kind === "textarea") {
    control = <textarea {...described} rows={3} readOnly={readOnly} required={required} />;
  } else if (kind === "checkbox") {
    control = <input {...described} type="checkbox" disabled={readOnly} required={required} />;
  } else if (kind === "static") {
    control = <output {...described} className="static">Displayed value</output>;
  } else if (kind === "table") {
    return <TableField label={label} columns={[]} selector={field} />;
  } else {
    control = <input {...described} type={INPUT_TYPES[kind] ?? "text"} readOnly={readOnly} required={required} />;
  }
  return (
    <div className={`control${kind === "textarea" ? " wide" : ""}`}>
      <label htmlFor={id}>{label}{required && <Required />}</label>
      {control}
      <Hint id={`${id}-hint`} field={field} info={info} />
    </div>
  );
}

function TableField({ label, columns, selector, listInfo, details = [] }) {
  const id = useId();
  const mode = String(selector?.config?.selectionMode ?? listInfo?.selectionMode ?? "").toLowerCase();
  const listed = listInfo?.mode === "readonly" || listInfo?.renderMode === "ReadOnly";
  const selectable = Boolean(selector) && !listed;
  const notes = [
    selector && `${fieldKind(selector).component}, ${selector.property}`,
    !selector && plainLabel(listInfo?.referenceList),
    selectable && mode && `${mode} selection`,
    listed && "read-only",
  ].filter(Boolean);
  return (
    <div className="control wide">
      <span id={id} className="table-title">{label}</span>
      {columns.length ? (
        <Scroll label={`Table ${label}`}>
          <table aria-labelledby={id}>
            <thead>
              <tr>
                {selectable && <th scope="col">Select</th>}
                {columns.map((c, i) => (
                  <th key={i} scope="col">
                    {plainLabel(c.label) || c.property}
                    <span className="hint">{fieldKind(c).component}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              <tr>
                {selectable && (
                  <td><input type={mode === "single" ? "radio" : "checkbox"} disabled aria-label="Select this row" /></td>
                )}
                {columns.map((c, i) => <td key={i} className="muted">{c.property}</td>)}
              </tr>
            </tbody>
          </table>
        </Scroll>
      ) : (
        <p className="placeholder">A table. The export does not state its columns.</p>
      )}
      <span className="hint">{notes.join(", ")}{columns.length > 0 && ". Rows come from the running application."}</span>
      {details.length > 0 && (
        <span className="hint">Also shown for a chosen row: {details.map((f) => plainLabel(f.label) || f.property).join(", ")}</span>
      )}
    </div>
  );
}

function Include({ include, depth }) {
  if (include.screen) {
    return (
      <fieldset className="include">
        <legend>{plainLabel(include.screen.label) || include.name}</legend>
        <Screen screen={include.screen} depth={depth + 1} />
      </fieldset>
    );
  }
  return (
    <p className="placeholder">
      Included screen <strong>{asText(include.name)}</strong>:{" "}
      {include.status === "not_in_export" ? "not in the export" : asText(include.status || "not shown").replaceAll("_", " ")}
      {include.note ? `. ${include.note}` : ""}
    </p>
  );
}

function Screen({ screen, depth }) {
  const table = tableOf(screen);
  const [fields, moreFields] = useMore(table ? [] : screen.fields ?? []);
  const [includes, moreIncludes] = useMore(screen.includes ?? [], 25);
  const buttons = screen.buttons ?? [];
  if (screen.status && screen.status !== "resolved") {
    return (
      <p className="placeholder">
        Screen <strong>{asText(screen.name)}</strong>: {asText(screen.status).replaceAll("_", " ")}. {asText(screen.note)}
      </p>
    );
  }
  const empty = !table && !(screen.fields?.length || screen.includes?.length || buttons.length || screen.labels?.length);
  return (
    <>
      {screen.note && <p className="placeholder">{screen.note}</p>}
      {screen.labels?.map((text, i) => <p key={i} className="screen-label">{plainLabel(text)}</p>)}
      {table && (
        <TableField selector={table.table} columns={table.columns} details={table.details} listInfo={screen.list}
          label={plainLabel(table.table?.label || screen.list?.propertyLabel || screen.list?.heading || screen.label || screen.name)} />
      )}
      {fields.length > 0 && <div className="form-grid">{fields.map((f, i) => <Field key={i} field={f} />)}</div>}
      {moreFields}
      {depth < MAX_DEPTH
        ? includes.map((include, i) => <Include key={i} include={include} depth={depth} />)
        : includes.length > 0 && <p className="placeholder">Deeper included screens are not shown.</p>}
      {moreIncludes}
      {buttons.length > 0 && (
        <div className="row">
          {buttons.map((b, i) => (
            <button key={i} type="button" className="secondary">{b.label || `${b.component} (no label)`}</button>
          ))}
        </div>
      )}
      {empty && !screen.note && <p className="placeholder">The export holds no fields for this screen.</p>}
    </>
  );
}

/** A step's screen as a form. `actions` are the buttons that finish the step (they do nothing in this preview). */
export default function ScreenView({ screen, actions = [] }) {
  if (!screen) return <p className="placeholder">The export holds no screen for this action.</p>;
  return (
    <form className="screen" onSubmit={(e) => e.preventDefault()}
      aria-label={`Screen ${plainLabel(screen.label) || screen.name || ""}`}>
      <p className="screen-name">
        {plainLabel(screen.label) || screen.name}
        <span className="hint">{[screen.kind, screen.name, screen.class].filter(Boolean).join(", ")}</span>
      </p>
      <Screen screen={screen} depth={0} />
      {actions.length > 0 && (
        <div className="row actions">
          {actions.map((a) => (
            <button key={a.label} type="button" className={a.secondary ? "secondary" : undefined}>{a.label}</button>
          ))}
        </div>
      )}
    </form>
  );
}
