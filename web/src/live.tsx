import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { ChangeEvent } from "./api.ts";

/** Bumps a version number whenever the vault changes (from this tab, Claude or another app). */
const LiveContext = createContext<{ version: number; bump: () => void; last?: ChangeEvent }>({ version: 0, bump: () => undefined });

export function LiveProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<{ version: number; last?: ChangeEvent }>({ version: 0 });
  const bump = useCallback(() => setState((s) => ({ ...s, version: s.version + 1 })), []);
  useEffect(() => {
    const es = new EventSource("/api/events");
    let timer: number | undefined;
    // After a reconnect (e.g. the server restarted) changes may have been missed: refetch.
    let opened = false;
    es.onopen = () => {
      if (opened) setState((s) => ({ ...s, version: s.version + 1 }));
      opened = true;
    };
    es.onmessage = (m) => {
      const ev = JSON.parse(m.data) as ChangeEvent;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setState((s) => ({ version: s.version + 1, last: ev })), 60);
    };
    return () => es.close();
  }, []);
  return <LiveContext.Provider value={{ ...state, bump }}>{children}</LiveContext.Provider>;
}

export const useLive = () => useContext(LiveContext);

/** Fetch data and refetch it whenever the vault changes. */
export function useLiveQuery<T>(fetcher: () => Promise<T>, deps: unknown[]): { data?: T; error?: string; reload: () => void } {
  const { version } = useLive();
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [tick, setTick] = useState(0);
  const fetchRef = useRef(fetcher);
  fetchRef.current = fetcher;
  useEffect(() => {
    let alive = true;
    fetchRef
      .current()
      .then((d) => {
        if (alive) {
          setData(d);
          setError(undefined);
        }
      })
      .catch((e: Error) => alive && setError(e.message));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version, tick, ...deps]);
  return { data, error, reload: () => setTick((t) => t + 1) };
}
