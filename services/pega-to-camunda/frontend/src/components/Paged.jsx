import { useEffect, useState } from "react";
import { PAGE_SIZE } from "../config.js";
import { useLoad } from "../hooks.js";
import { Loading } from "./common.jsx";
import { ResultError } from "./DesignPage.jsx";

/** A searchable list the service sends a page at a time. `load(query, signal)` returns `{rows, total, matched, offset}`. */
export default function Paged({ slug, load, id, search, noun, children }) {
  const [text, setText] = useState("");
  const [query, setQuery] = useState({ q: "", offset: 0 });
  useEffect(() => {
    const timer = setTimeout(() => setQuery((old) => (old.q === text ? old : { q: text, offset: 0 })), 300);
    return () => clearTimeout(timer);
  }, [text]);
  const { data, error, reload } = useLoad(
    (signal) => load({ ...query, limit: PAGE_SIZE }, signal), `${slug}:${id}:${query.q}:${query.offset}`);
  const move = (offset) => setQuery((old) => ({ ...old, offset }));

  return (
    <>
      <div className="control search">
        <label htmlFor={`${id}-search`}>{search}</label>
        <input id={`${id}-search`} type="search" maxLength={200} value={text} onChange={(e) => setText(e.target.value)} />
      </div>
      {error && <ResultError slug={slug} error={error} retry={reload} />}
      {!data && !error && <Loading />}
      {data && (
        <>
          <p role="status">
            {data.matched
              ? `${data.offset + 1} to ${data.offset + data.rows.length} of ${data.matched} ${noun}`
              : data.total ? `No ${noun} match the search.` : `The export holds no ${noun}.`}
            {data.matched !== data.total && data.matched > 0 && ` (${data.total} in total)`}
          </p>
          {data.rows.length > 0 && children(data.rows, data.build)}
          {data.matched > PAGE_SIZE && (
            <div className="row">
              <button type="button" className="secondary" disabled={query.offset === 0}
                onClick={() => move(Math.max(0, query.offset - PAGE_SIZE))}>Previous page</button>
              <button type="button" className="secondary" disabled={query.offset + PAGE_SIZE >= data.matched}
                onClick={() => move(query.offset + PAGE_SIZE)}>Next page</button>
            </div>
          )}
        </>
      )}
    </>
  );
}
