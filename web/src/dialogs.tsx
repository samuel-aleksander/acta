import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

// In-page replacements for window.confirm / prompt / alert. Native dialogs are
// blocked in some embedded browsers (they silently answer "Cancel"), so Acta
// never relies on them.

export interface Choice {
  value: string;
  label: string;
  danger?: boolean;
}

type Request =
  | { kind: "choose"; message: string; title?: string; choices: Choice[]; resolve: (v: string | null) => void }
  | { kind: "confirm"; message: string; title?: string; confirmLabel?: string; danger?: boolean; resolve: (v: boolean) => void }
  | { kind: "prompt"; message: string; title?: string; confirmLabel?: string; defaultValue?: string; placeholder?: string; resolve: (v: string | null) => void };

type Toast = { id: number; message: string };

let pushRequest: ((r: Request) => void) | null = null;
let pushToast: ((t: Toast) => void) | null = null;
let toastId = 0;

export function confirmDialog(message: string, opts: { title?: string; confirmLabel?: string; danger?: boolean } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    if (!pushRequest) return resolve(false);
    pushRequest({ kind: "confirm", message, ...opts, resolve });
  });
}

export function promptDialog(
  message: string,
  opts: { title?: string; confirmLabel?: string; defaultValue?: string; placeholder?: string } = {},
): Promise<string | null> {
  return new Promise((resolve) => {
    if (!pushRequest) return resolve(null);
    pushRequest({ kind: "prompt", message, ...opts, resolve });
  });
}

/** Ask the user to pick one of several actions; null if they cancel. */
export function chooseDialog(message: string, choices: Choice[], opts: { title?: string } = {}): Promise<string | null> {
  return new Promise((resolve) => {
    if (!pushRequest) return resolve(null);
    pushRequest({ kind: "choose", message, choices, ...opts, resolve });
  });
}

/** Show an error without blocking (replaces alert). */
export function notifyError(message: string): void {
  pushToast?.({ id: ++toastId, message });
  console.warn(`[acta] ${message}`);
}

export function DialogHost() {
  const [queue, setQueue] = useState<Request[]>([]);
  const [toasts, setToasts] = useState<Toast[]>([]);
  useEffect(() => {
    pushRequest = (r) => setQueue((q) => [...q, r]);
    pushToast = (t) => {
      setToasts((ts) => [...ts, t]);
      window.setTimeout(() => setToasts((ts) => ts.filter((x) => x.id !== t.id)), 6000);
    };
    return () => {
      pushRequest = null;
      pushToast = null;
    };
  }, []);
  const current = queue[0];
  const finish = (value: boolean | string | null) => {
    if (!current) return;
    if (current.kind === "confirm") current.resolve(value === true);
    else current.resolve(typeof value === "string" ? value : null);
    setQueue((q) => q.slice(1));
  };
  return createPortal(
    <>
      {current && <Dialog key={queue.length} request={current} onDone={finish} />}
      {toasts.length > 0 && (
        <div className="toasts">
          {toasts.map((t) => (
            <div key={t.id} className="toast" onClick={() => setToasts((ts) => ts.filter((x) => x.id !== t.id))}>
              {t.message}
            </div>
          ))}
        </div>
      )}
    </>,
    document.body,
  );
}

function Dialog({ request, onDone }: { request: Request; onDone: (v: boolean | string | null) => void }) {
  const [text, setText] = useState(request.kind === "prompt" ? (request.defaultValue ?? "") : "");
  const okRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (request.kind !== "prompt") okRef.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onDone(request.kind === "confirm" ? false : null);
      }
    };
    document.addEventListener("keydown", key, true);
    return () => document.removeEventListener("keydown", key, true);
  }, [request, onDone]);
  const ok = () => onDone(request.kind === "confirm" ? true : request.kind === "prompt" ? text : null);
  const cancel = () => onDone(request.kind === "confirm" ? false : null);
  return (
    <div className="acta-dialog" onMouseDown={(e) => e.target === e.currentTarget && cancel()}>
      <div className="dialog-box" role="dialog" aria-modal="true">
        {request.title && <div className="dialog-title">{request.title}</div>}
        <div className="dialog-message">{request.message}</div>
        {request.kind === "prompt" && (
          <input
            autoFocus
            className="input"
            value={text}
            placeholder={request.placeholder}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && ok()}
          />
        )}
        {request.kind === "choose" ? (
          <div className="dialog-choices">
            {request.choices.map((c, i) => (
              <button key={c.value} ref={i === 0 ? okRef : undefined} className={`btn ${c.danger ? "danger-solid" : i === 0 ? "primary" : ""}`} onClick={() => onDone(c.value)}>
                {c.label}
              </button>
            ))}
            <button className="btn ghost" onClick={cancel}>
              Cancel
            </button>
          </div>
        ) : (
          <div className="dialog-actions">
            <button className="btn ghost" onClick={cancel}>
              Cancel
            </button>
            <button ref={okRef} className={`btn ${request.kind === "confirm" && request.danger ? "danger-solid" : "primary"}`} onClick={ok}>
              {request.confirmLabel ?? "OK"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
