import { asText } from "../lib/format.js";
import { words } from "../lib/design.js";
import { Facts, Scroll, useMore } from "./common.jsx";

const MAX_DEPTH = 8;
const isEmpty = (value) => !value || (typeof value === "object" && !Object.keys(value).length);

/** Any nested settings of a rule, as text. Nothing in them is ever treated as markup or a link. */
export function Settings({ value, depth = 0 }) {
  const entries = value && typeof value === "object" ? Object.entries(value) : [];
  const [shown, more] = useMore(entries, 50);
  if (!value || typeof value !== "object" || depth >= MAX_DEPTH) return <span className="value">{asText(value)}</span>;
  if (!entries.length) return <span className="muted">None</span>;
  const list = Array.isArray(value);
  return (
    <>
      <dl className="settings">
        {shown.map(([key, item]) => (
          <div key={key} className={item && typeof item === "object" ? "nested" : undefined}>
            <dt>{list ? Number(key) + 1 : key}</dt>
            <dd><Settings value={item} depth={depth + 1} /></dd>
          </div>
        ))}
      </dl>
      {more}
    </>
  );
}

function Assignments({ rows }) {
  const [shown, more] = useMore(rows, 50);
  return (
    <>
      <Scroll label="Property assignments">
        <table>
          <thead><tr><th scope="col">Set</th><th scope="col">To</th></tr></thead>
          <tbody>
            {shown.map((a, i) => (
              <tr key={i}><td><code>{asText(a.to)}</code></td><td><code>{asText(a.from)}</code></td></tr>
            ))}
          </tbody>
        </table>
      </Scroll>
      {more}
    </>
  );
}

/** The steps of an activity: what a developer has to reimplement. */
export default function ActivitySteps({ steps }) {
  const [shown, more] = useMore(steps ?? [], 50);
  if (!steps?.length) return <p className="placeholder">The export holds no steps for this activity.</p>;
  return (
    <>
      <ol className="activity">
        {shown.map((step, i) => (
          <li key={i}>
            <p><strong>{asText(step.method) || "No method"}</strong>{step.description ? ` ${asText(step.description)}` : ""}</p>
            <Facts items={[["Page", asText(step.page)]]} />
            {step.assignments?.length > 0 && <Assignments rows={step.assignments} />}
            {[["parameters", step.parameters], ["arguments", step.arguments], ["conditions", step.conditions], ["loop", step.loop]]
              .filter(([, value]) => !isEmpty(value))
              .map(([name, value]) => (
                <div key={name} className="part">
                  <span className="part-name">{words(name)}</span>
                  <Settings value={value} />
                </div>
              ))}
            {step.java && (
              <div className="part">
                <span className="part-name">Java</span>
                <pre tabIndex={0}><code>{asText(step.java)}</code></pre>
              </div>
            )}
          </li>
        ))}
      </ol>
      {more}
    </>
  );
}
