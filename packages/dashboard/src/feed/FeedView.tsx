import type { CallFilters } from "../api/types.ts";
import { callName, clockTime, DECISION_LABELS, latency } from "./format.ts";
import { useLiveCalls, type Fetcher } from "./useLiveCalls.ts";

interface Props {
  readonly token: string;
  readonly filters: CallFilters;
  readonly paused: boolean;
  readonly onUnauthorized: (message: string) => void;
  readonly fetcher?: Fetcher;
  readonly intervalMs?: number;
}

function statusText(status: string, updatedAt: number | null): string {
  if (status === "loading") {
    return "Loading…";
  }
  if (status === "paused") {
    return "Paused";
  }
  if (status === "error") {
    return "Not updating";
  }
  return updatedAt === null
    ? "Live"
    : `Live, updated ${clockTime(new Date(updatedAt).toISOString())} UTC`;
}

export function FeedView({ token, filters, paused, onUnauthorized, fetcher, intervalMs }: Props) {
  const feed = useLiveCalls({
    token,
    filters,
    paused,
    onUnauthorized,
    ...(fetcher === undefined ? {} : { fetcher }),
    ...(intervalMs === undefined ? {} : { intervalMs }),
  });
  return (
    <section aria-labelledby="feed-heading">
      <div className="feed-status">
        <h2 id="feed-heading">Tool calls</h2>
        <p className={`status status-${feed.status}`}>{statusText(feed.status, feed.updatedAt)}</p>
      </div>
      {feed.error !== null && (
        <p className="notice" role="alert">
          {feed.error} Retrying every few seconds.
        </p>
      )}
      <p className="visually-hidden" aria-live="polite">
        {feed.arrived === 0
          ? ""
          : `${String(feed.arrived)} new ${feed.arrived === 1 ? "call" : "calls"}`}
      </p>
      {feed.calls.length === 0 && feed.status !== "loading" ? (
        <p className="empty">
          No calls yet. Calls appear here a few seconds after an agent makes them.
        </p>
      ) : (
        <div className="table-scroll">
          <table>
            <caption className="visually-hidden">
              Tool calls through the gateway, newest first
            </caption>
            <thead>
              <tr>
                <th scope="col">Time (UTC)</th>
                <th scope="col">Caller</th>
                <th scope="col">Server</th>
                <th scope="col">Call</th>
                <th scope="col">Decision</th>
                <th scope="col">Rule</th>
                <th scope="col">Policy</th>
                <th scope="col" className="number">
                  Status
                </th>
                <th scope="col" className="number">
                  Latency
                </th>
              </tr>
            </thead>
            <tbody>
              {feed.calls.map((call) => (
                <tr key={call.seq}>
                  <td>
                    <time dateTime={call.at}>{clockTime(call.at)}</time>
                  </td>
                  <td>{call.principal}</td>
                  <td>{call.upstream}</td>
                  <td className="mono">{callName(call)}</td>
                  <td>
                    <span className={`badge badge-${call.decision}`}>
                      {DECISION_LABELS[call.decision]}
                    </span>
                    {call.reason !== null && call.decision !== "allow" && (
                      <span className="reason"> {call.reason}</span>
                    )}
                  </td>
                  <td className="mono">{call.rule ?? "—"}</td>
                  <td>{call.policyVersion === null ? "—" : `v${String(call.policyVersion)}`}</td>
                  <td className="number">{call.status}</td>
                  <td className="number">{latency(call.latencyMs)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
