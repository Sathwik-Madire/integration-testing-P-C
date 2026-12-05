import { useCallback, useEffect, useRef, useState } from "react";

/** Load something for `key`; an answer for an earlier key is never shown. */
export function useLoad(load, key) {
  const [state, setState] = useState({ key: null, data: null, error: null, loading: true });
  const [turn, setTurn] = useState(0);
  const loader = useRef(load);
  useEffect(() => {
    loader.current = load;
  });
  useEffect(() => {
    const controller = new AbortController();
    setState((previous) => ({ key, data: previous.key === key ? previous.data : null, error: null, loading: true }));
    loader.current(controller.signal).then(
      (data) => controller.signal.aborted || setState({ key, data, error: null, loading: false }),
      (error) => controller.signal.aborted || setState({ key, data: null, error, loading: false }),
    );
    return () => controller.abort();
  }, [key, turn]);
  const reload = useCallback(() => setTurn((value) => value + 1), []);
  const current = state.key === key ? state : { data: null, error: null, loading: true };
  return { ...current, reload };
}
