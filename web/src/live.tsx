import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { ChangeEvent } from "./api.ts";

/** Bumps a version number whenever the vault changes (from this tab, Claude or another app). */
const LiveContext = createContext<{ version: number; bump: () => void; last?: ChangeEvent }>({ version: 0, bump: () => undefined });

export function LiveProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<{ version: number; last?: ChangeEvent }>({ version: 0 });
  const bump = useCallback(() => setState((s) => ({ ...s, version: s.version + 1 })), []);
  useEffect(() => {
    let timer: number | undefined;
    const onChange = (ev: ChangeEvent) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setState((s) => ({ version: s.version + 1, last: ev })), 60);
    };
    const resync = () => setState((s) => ({ ...s, version: s.version + 1 }));

    /** Listens to the server; `onOpen(first)` runs on each (re)connect. */
    const connect = (onOpen: (first: boolean) => void, onEvent: (ev: ChangeEvent) => void) => {
      const es = new EventSource("/api/events");
      let first = true;
      es.onopen = () => {
        onOpen(first);
        first = false;
      };
      es.onmessage = (m) => onEvent(JSON.parse(m.data) as ChangeEvent);
      return es;
    };

    // Browsers allow about 6 open connections to one site, so one per tab would leave a
    // 7th tab unable to load anything. Instead one tab (holding a lock) listens to the
    // server and passes changes on to the others; when it closes, another takes over.
    if (!("locks" in navigator) || typeof BroadcastChannel === "undefined") {
      // After a reconnect (e.g. the server restarted) changes may have been missed: refetch.
      const es = connect((first) => !first && resync(), onChange);
      return () => es.close();
    }
    const channel = new BroadcastChannel("acta-live");
    channel.onmessage = (m: MessageEvent<{ type: "change"; ev: ChangeEvent } | { type: "resync" }>) =>
      m.data.type === "change" ? onChange(m.data.ev) : resync();
    const stop = new AbortController();
    const startedAt = Date.now();
    navigator.locks
      .request("acta-live", { signal: stop.signal }, async () => {
        // Taking over from a tab that closed: changes may have been missed in between.
        const tookOver = Date.now() - startedAt > 1000;
        const es = connect(
          (first) => {
            if (first && !tookOver) return;
            resync();
            channel.postMessage({ type: "resync" });
          },
          (ev) => {
            onChange(ev);
            channel.postMessage({ type: "change", ev });
          },
        );
        await new Promise<void>((resolve) => stop.signal.addEventListener("abort", () => resolve()));
        es.close();
      })
      .catch(() => undefined); // aborted while waiting for the lock
    return () => {
      stop.abort();
      channel.close();
      window.clearTimeout(timer);
    };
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
