import { href, TABS } from "../router.js";
import DataModel from "./DataModel.jsx";
import DesignPage from "./DesignPage.jsx";
import Migration from "./Migration.jsx";
import Rules from "./Rules.jsx";
import RunPanel from "./RunPanel.jsx";

export default function ProjectPage({ route }) {
  const { slug, tab, rest } = route;
  return (
    <>
      <p className="crumbs"><a href={href("projects")}>All projects</a></p>
      <h1>{slug}</h1>
      <nav className="tabs" aria-label="Project views">
        {TABS.map(([id, label]) => (
          <a key={id} href={href("projects", slug, id)} aria-current={id === tab ? "page" : undefined}>{label}</a>
        ))}
      </nav>
      {tab === "run" && <RunPanel slug={slug} />}
      {tab === "design" && <DesignPage slug={slug} rest={rest} />}
      {tab === "data" && <DataModel slug={slug} />}
      {(tab === "activities" || tab === "connectors") && <Rules key={tab} slug={slug} kind={tab} selected={rest[0]} />}
      {tab === "migration" && <Migration slug={slug} target={rest[0]} />}
    </>
  );
}
