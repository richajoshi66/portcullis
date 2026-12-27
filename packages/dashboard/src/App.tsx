import { useCallback, useState } from "react";

import { TokenForm } from "./auth/TokenForm.tsx";
import { LiveFeed } from "./feed/LiveFeed.tsx";
import type { Fetcher } from "./feed/useLiveCalls.ts";

const TOKEN_KEY = "portcullis.token";

interface Props {
  /** Where the token is kept: this tab's session storage, so closing the tab forgets it. */
  readonly storage?: Storage;
  readonly fetcher?: Fetcher;
  readonly intervalMs?: number;
}

export function App({ storage = sessionStorage, fetcher, intervalMs }: Props) {
  const [token, setToken] = useState<string | null>(() => storage.getItem(TOKEN_KEY));
  const [notice, setNotice] = useState<string | null>(null);

  const signIn = (value: string) => {
    storage.setItem(TOKEN_KEY, value);
    setNotice(null);
    setToken(value);
  };
  const signOut = useCallback(
    (message?: string) => {
      storage.removeItem(TOKEN_KEY);
      setNotice(message ?? null);
      setToken(null);
    },
    [storage],
  );

  if (token === null) {
    return <TokenForm onSubmit={signIn} notice={notice} />;
  }
  return (
    <LiveFeed
      token={token}
      onSignOut={signOut}
      {...(fetcher === undefined ? {} : { fetcher })}
      {...(intervalMs === undefined ? {} : { intervalMs })}
    />
  );
}
