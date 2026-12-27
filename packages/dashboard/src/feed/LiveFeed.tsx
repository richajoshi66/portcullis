import { useId, useState, type SyntheticEvent } from "react";

import { DECISIONS, NO_FILTERS, type CallFilters, type Decision } from "../api/types.ts";
import { FeedView } from "./FeedView.tsx";
import { DECISION_LABELS } from "./format.ts";
import type { Fetcher } from "./useLiveCalls.ts";

interface Props {
  readonly token: string;
  readonly onSignOut: (message?: string) => void;
  readonly fetcher?: Fetcher;
  readonly intervalMs?: number;
}

function filterKey(filters: CallFilters): string {
  return JSON.stringify([filters.decision, filters.tool.trim(), filters.principal.trim()]);
}

export function LiveFeed({ token, onSignOut, fetcher, intervalMs }: Props) {
  const [filters, setFilters] = useState<CallFilters>(NO_FILTERS);
  const [draft, setDraft] = useState<CallFilters>(NO_FILTERS);
  const [paused, setPaused] = useState(false);
  const ids = { decision: useId(), tool: useId(), principal: useId() };

  const apply = (event: SyntheticEvent) => {
    event.preventDefault();
    setFilters(draft);
  };
  const clear = () => {
    setDraft(NO_FILTERS);
    setFilters(NO_FILTERS);
  };

  return (
    <>
      <header className="bar">
        <h1>Portcullis</h1>
        <div className="bar-actions">
          <button
            type="button"
            aria-pressed={paused}
            onClick={() => {
              setPaused((value) => !value);
            }}
          >
            {paused ? "Resume" : "Pause"}
          </button>
          <button
            type="button"
            onClick={() => {
              onSignOut();
            }}
          >
            Sign out
          </button>
        </div>
      </header>
      <main>
        <form className="filters" onSubmit={apply} aria-label="Filter calls">
          <div>
            <label htmlFor={ids.decision}>Decision</label>
            <select
              id={ids.decision}
              value={draft.decision ?? ""}
              onChange={(event) => {
                const value = event.target.value;
                setDraft({ ...draft, decision: value === "" ? null : (value as Decision) });
              }}
            >
              <option value="">Any</option>
              {DECISIONS.map((decision) => (
                <option key={decision} value={decision}>
                  {DECISION_LABELS[decision]}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor={ids.tool}>Tool</label>
            <input
              id={ids.tool}
              value={draft.tool}
              placeholder="notes.search"
              onChange={(event) => {
                setDraft({ ...draft, tool: event.target.value });
              }}
            />
          </div>
          <div>
            <label htmlFor={ids.principal}>Caller</label>
            <input
              id={ids.principal}
              value={draft.principal}
              placeholder="agent-1"
              onChange={(event) => {
                setDraft({ ...draft, principal: event.target.value });
              }}
            />
          </div>
          <div className="filter-actions">
            <button type="submit">Apply</button>
            <button type="button" onClick={clear}>
              Clear
            </button>
          </div>
        </form>
        <FeedView
          key={filterKey(filters)}
          token={token}
          filters={filters}
          paused={paused}
          onUnauthorized={onSignOut}
          {...(fetcher === undefined ? {} : { fetcher })}
          {...(intervalMs === undefined ? {} : { intervalMs })}
        />
      </main>
    </>
  );
}
