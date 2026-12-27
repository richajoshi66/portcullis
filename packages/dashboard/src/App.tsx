import { useCallback, useMemo, useState } from "react";

import { GATEWAY, type Api } from "./api/client.ts";
import { ApprovalsView } from "./approvals/ApprovalsView.tsx";
import { TokenForm } from "./auth/TokenForm.tsx";
import { LiveFeed } from "./feed/LiveFeed.tsx";
import { ToolsView } from "./tools/ToolsView.tsx";

const TOKEN_KEY = "portcullis.token";

type View = "feed" | "approvals" | "tools";

const VIEWS: readonly { readonly id: View; readonly label: string }[] = [
  { id: "feed", label: "Live feed" },
  { id: "approvals", label: "Approvals" },
  { id: "tools", label: "Tools" },
];

interface Props {
  /** Where the token is kept: this tab's session storage, so closing the tab forgets it. */
  readonly storage?: Storage;
  /** Replaces parts of the gateway client; tests pass fakes here. */
  readonly api?: Partial<Api>;
  /** How often the feed and the approvals inbox poll. */
  readonly intervalMs?: number;
}

export function App({ storage = sessionStorage, api: overrides, intervalMs }: Props) {
  const [token, setToken] = useState<string | null>(() => storage.getItem(TOKEN_KEY));
  const [notice, setNotice] = useState<string | null>(null);
  const [view, setView] = useState<View>("feed");
  const api = useMemo<Api>(() => ({ ...GATEWAY, ...overrides }), [overrides]);

  const signIn = (value: string) => {
    storage.setItem(TOKEN_KEY, value);
    setNotice(null);
    setToken(value);
  };
  const signOut = useCallback(
    (message?: string) => {
      storage.removeItem(TOKEN_KEY);
      setNotice(message ?? null);
      setView("feed");
      setToken(null);
    },
    [storage],
  );

  if (token === null) {
    return <TokenForm onSubmit={signIn} notice={notice} />;
  }
  const interval = intervalMs === undefined ? {} : { intervalMs };
  return (
    <>
      <header className="bar">
        <h1>Portcullis</h1>
        <nav aria-label="Views" className="tabs">
          {VIEWS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              aria-current={view === id ? "page" : undefined}
              onClick={() => {
                setView(id);
              }}
            >
              {label}
            </button>
          ))}
        </nav>
        <button
          type="button"
          onClick={() => {
            signOut();
          }}
        >
          Sign out
        </button>
      </header>
      {view === "feed" ? (
        <LiveFeed token={token} onSignOut={signOut} fetcher={api.calls} {...interval} />
      ) : view === "approvals" ? (
        <ApprovalsView token={token} api={api} onUnauthorized={signOut} {...interval} />
      ) : (
        <ToolsView token={token} api={api} onUnauthorized={signOut} />
      )}
    </>
  );
}
