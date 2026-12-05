import { useEffect, useRef } from "react";
import ProjectPage from "./components/ProjectPage.jsx";
import ProjectsPage from "./components/ProjectsPage.jsx";
import { href, useRoute } from "./router.js";

export default function App() {
  const route = useRoute();
  const main = useRef(null);
  const place = route.page === "project" ? `${route.slug}/${route.tab}` : "projects";
  const previous = useRef(place);

  useEffect(() => {
    document.title = route.page === "project" ? `${route.slug} - Pega case design` : "Pega case design";
    if (previous.current !== place) main.current?.focus({ preventScroll: true });
    previous.current = place;
  }, [place, route.page, route.slug]);

  return (
    <>
      <button type="button" className="skip" onClick={() => main.current?.focus()}>Skip to content</button>
      <header className="top">
        <a className="brand" href={href("projects")}>
          <span className="brand-mark" aria-hidden="true" />
          Pega case design
        </a>
      </header>
      <main ref={main} tabIndex={-1}>
        {route.page === "project" ? <ProjectPage key={route.slug} route={route} /> : <ProjectsPage />}
      </main>
    </>
  );
}
