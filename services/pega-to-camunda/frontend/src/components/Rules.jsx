import { api } from "../api.js";
import { useLoad } from "../hooks.js";
import ActivitySteps, { Settings } from "./ActivitySteps.jsx";
import { Disclosure, ErrorNote, Loading } from "./common.jsx";
import Paged from "./Paged.jsx";

const VIEWS = {
  activities: {
    title: "Activities",
    about: "Every activity of the export with its steps. Inline Java and parameters are shown as the export holds them, so treat them as confidential.",
    hint: (row) => [`${row.steps} step${row.steps === 1 ? "" : "s"}`, row.java && "has Java"].filter(Boolean).join(", "),
    body: (item) => <ActivitySteps steps={item.steps} />,
  },
  connectors: {
    title: "Connectors",
    about: "Every connector of the export with its settings. The parser redacts the credentials it recognises; treat the rest as confidential.",
    hint: (row) => row.type,
    body: (item) => <Settings value={item.settings ?? {}} />,
  },
};

function Detail({ slug, kind, index, build }) {
  const { data, error, reload } = useLoad((signal) => api.rule(slug, kind, index, signal), `${slug}:${kind}:${index}:${build}`);
  if (error) return <ErrorNote error={error} retry={reload} />;
  if (!data) return <Loading />;
  return VIEWS[kind].body(data.item);
}

export default function Rules({ slug, kind }) {
  const view = VIEWS[kind];
  return (
    <section aria-labelledby="rules-title">
      <h2 id="rules-title">{view.title}</h2>
      <p>{view.about}</p>
      <Paged slug={slug} id={kind} noun={kind} search="Search by name or class"
        load={(query, signal) => api.rules(slug, kind, query, signal)}>
        {(rows, build) => (
          <ul className="rules">
            {rows.map((row) => (
              <li key={`${build}:${row.index}`}>
                <Disclosure className="panel"
                  summary={(
                    <>
                      <span className="step-name">{row.name}</span>
                      <span className="hint">{row.class}</span>
                      <span className="hint">{view.hint(row)}</span>
                    </>
                  )}>
                  {() => <Detail slug={slug} kind={kind} index={row.index} build={build} />}
                </Disclosure>
              </li>
            ))}
          </ul>
        )}
      </Paged>
    </section>
  );
}
