import { api } from "../api.js";
import { Scroll } from "./common.jsx";
import Paged from "./Paged.jsx";

export default function DataModel({ slug }) {
  return (
    <section aria-labelledby="data-title">
      <h2 id="data-title">Data model</h2>
      <Paged slug={slug} id="data" noun="properties" search="Search by class, property or label"
        load={(query, signal) => api.dataModel(slug, query, signal)}>
        {(rows) => (
          <Scroll label="Data properties">
            <table>
              <thead>
                <tr>
                  <th scope="col">Property</th><th scope="col">Label</th><th scope="col">Class</th><th scope="col">Mode</th>
                  <th scope="col">Type</th><th scope="col">Page class</th><th scope="col">Control</th><th scope="col">Description</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((p, i) => (
                  <tr key={i}>
                    <th scope="row">{p.name}</th><td>{p.label}</td><td>{p.class}</td><td>{p.mode}</td>
                    <td>{p.type}</td><td>{p.page_class}</td><td>{p.control}</td><td>{p.description}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Scroll>
        )}
      </Paged>
    </section>
  );
}
