import { words } from "../lib/design.js";
import { Facts, Scroll, useMore } from "./common.jsx";

function Gaps({ items }) {
  const [shown, more] = useMore(items);
  if (!items.length) return <p>The reader reports nothing it could not read.</p>;
  return (
    <>
      <Scroll label="What the reader could not take">
        <table>
          <thead><tr><th scope="col">Kind</th><th scope="col">Name</th><th scope="col">Count</th></tr></thead>
          <tbody>
            {shown.map((item, i) => <tr key={i}><td>{words(item.kind)}</td><th scope="row">{item.name}</th><td>{item.count}</td></tr>)}
          </tbody>
        </table>
      </Scroll>
      {more}
    </>
  );
}

/** How much of the export was read, and the version reader's list of what could not be. */
export default function Coverage({ coverage, reader, counts }) {
  return (
    <section className="panel" aria-labelledby="coverage-title">
      <h2 id="coverage-title">Coverage of the export</h2>
      {coverage ? (
        <>
          <p className={`note ${coverage.ok ? "note-ok" : "note-warn"}`}>
            {coverage.ok
              ? "The coverage check passed: every listed record was decoded."
              : "The coverage check found gaps. The implementation report on the Run page lists them."}
          </p>
          <Facts items={[
            ["Records decoded", coverage.decoded !== null && `${coverage.decoded} of ${coverage.expected}`],
            ["Missing", coverage.missing],
            ["Not decoded", coverage.undecoded],
            ["Parse errors", coverage.parseErrors],
            ["Schema objects", coverage.schemaFound !== null && `${coverage.schemaFound} of ${coverage.schemaDeclared}`],
          ]} />
        </>
      ) : <p className="placeholder">There is no coverage report for this run.</p>}
      <Facts items={[["Case types", counts?.case_types], ["Screens", counts?.screens], ["Data properties", counts?.properties]]} />
      <h3>What the reader could not take</h3>
      {reader ? (
        <>
          <Facts items={[
            ["Pega version", reader.version || "Unknown"],
            ["Release line", reader.line],
            ["How far this line is verified", words(reader.evidence_level)],
            ["Constellation views", reader.user_interface?.constellation_views],
            ["Sections", reader.user_interface?.sections],
          ]} />
          <Gaps items={reader.items ?? []} />
        </>
      ) : <p className="placeholder">This run recorded no version reader report.</p>}
    </section>
  );
}
