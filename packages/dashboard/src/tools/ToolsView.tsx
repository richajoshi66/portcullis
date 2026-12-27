/**
 * The tool inventory: every pinned tool, quarantined ones first. Reviewing one shows each
 * version the server has listed, and what changed against the pinned definition, line by line.
 * Approving a version pins it; keeping the pinned one ends the quarantine without the change.
 */
import { useCallback, useId, useState } from "react";

import { ApiError, type Api } from "../api/client.ts";
import type { Tool } from "../api/types.ts";
import { usePoll } from "../api/usePoll.ts";
import { definitionText, diffLines, type DiffLine } from "./diff.ts";

interface Props {
  readonly token: string;
  readonly api: Api;
  readonly onUnauthorized: (message: string) => void;
}

const MARKS: Readonly<Record<DiffLine["kind"], string>> = { same: " ", removed: "-", added: "+" };

function Diff({ lines }: { readonly lines: readonly DiffLine[] }) {
  return (
    <pre className="code diff" aria-label="Changes from the pinned definition">
      {lines.map((line, index) => (
        <span key={index} className={`diff-${line.kind}`}>
          {/* The mark carries the meaning; colour only repeats it. */}
          {MARKS[line.kind]} {line.text}
        </span>
      ))}
    </pre>
  );
}

function ToolReview({
  token,
  api,
  upstream,
  name,
  onUnauthorized,
  onChanged,
}: Props & {
  readonly upstream: string;
  readonly name: string;
  readonly onChanged: (message: string) => void;
}) {
  const load = useCallback(
    (signal: AbortSignal) => api.tool(token, upstream, name, signal),
    [api, token, upstream, name],
  );
  const { data, error, reload } = usePoll(load, null, onUnauthorized);
  const [chosen, setChosen] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const selectId = useId();
  if (data === null) {
    return error === null ? <p className="muted">Loading…</p> : <p role="alert">{error}</p>;
  }
  const { tool, versions } = data;
  const others = versions.filter((version) => version.hash !== tool.hash);
  const pinned = versions.find((version) => version.hash === tool.hash);
  const shown = others.find((version) => version.hash === chosen) ?? others.at(-1);

  const pin = async (hash: string, message: string) => {
    try {
      await api.approveTool(token, upstream, name, hash);
      setFailure(null);
      onChanged(message);
    } catch (thrown) {
      if (thrown instanceof ApiError && thrown.unauthorized) {
        onUnauthorized(thrown.message);
        return;
      }
      setFailure(thrown instanceof ApiError ? thrown.message : "Something went wrong.");
    }
    reload();
  };

  return (
    <section className="card" aria-label={`Review ${name}`}>
      <h3>
        {name} <span className="muted">on {upstream}</span>
      </h3>
      <p>
        Pinned version <code>{tool.hash.slice(0, 12)}</code>
        {tool.status === "quarantined"
          ? ", quarantined since a different definition was listed."
          : "."}
      </p>
      {failure === null ? null : <p role="alert">{failure}</p>}
      {shown === undefined || pinned === undefined ? (
        <p className="muted">The server has listed only the pinned definition.</p>
      ) : (
        <>
          {others.length > 1 ? (
            <div>
              <label htmlFor={selectId}>Compare with</label>
              <select
                id={selectId}
                value={shown.hash}
                onChange={(event) => {
                  setChosen(event.target.value);
                }}
              >
                {others.map((version) => (
                  <option key={version.hash} value={version.hash}>
                    {version.hash.slice(0, 12)}, first seen {version.firstSeen.slice(0, 16)} UTC
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <p>
              Changed version <code>{shown.hash.slice(0, 12)}</code>, first seen{" "}
              {shown.firstSeen.slice(0, 16)} UTC.
            </p>
          )}
          <Diff
            lines={diffLines(definitionText(pinned.definition), definitionText(shown.definition))}
          />
          <div className="actions">
            <button
              type="button"
              onClick={() => void pin(shown.hash, `Pinned the changed version of ${name}.`)}
            >
              Approve this version
            </button>
            {tool.status === "quarantined" ? (
              <button
                type="button"
                onClick={() => void pin(tool.hash, `Kept the pinned version of ${name}.`)}
              >
                Keep the pinned version
              </button>
            ) : null}
          </div>
        </>
      )}
    </section>
  );
}

function byReviewOrder(a: Tool, b: Tool): number {
  if (a.status !== b.status) {
    return a.status === "quarantined" ? -1 : 1;
  }
  return `${a.upstream}\n${a.name}`.localeCompare(`${b.upstream}\n${b.name}`);
}

export function ToolsView({ token, api, onUnauthorized }: Props) {
  const load = useCallback((signal: AbortSignal) => api.tools(token, signal), [api, token]);
  const { data, error, reload } = usePoll(load, null, onUnauthorized);
  const [selected, setSelected] = useState<{ upstream: string; name: string } | null>(null);
  const [announcement, setAnnouncement] = useState("");

  return (
    <main>
      <h2>Tools</h2>
      <p className="visually-hidden" aria-live="polite">
        {announcement}
      </p>
      {error === null ? null : (
        <p role="alert" className="notice">
          {error}
        </p>
      )}
      {data === null ? null : data.length === 0 ? (
        <p className="muted">
          No tools yet: they are pinned when an agent lists them through the gateway.
        </p>
      ) : (
        <table>
          <caption className="visually-hidden">Pinned tools, quarantined first</caption>
          <thead>
            <tr>
              <th scope="col">Server</th>
              <th scope="col">Tool</th>
              <th scope="col">Status</th>
              <th scope="col">Last listed (UTC)</th>
              <th scope="col">
                <span className="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {[...data].sort(byReviewOrder).map((tool) => (
              <tr key={`${tool.upstream}\n${tool.name}`}>
                <td>{tool.upstream}</td>
                <td>{tool.name}</td>
                <td>
                  <span className={`badge badge-${tool.status === "active" ? "allow" : "held"}`}>
                    {tool.status === "active" ? "Active" : "Quarantined"}
                  </span>
                </td>
                <td>{tool.lastSeen.slice(0, 16).replace("T", " ")}</td>
                <td>
                  <button
                    type="button"
                    aria-label={`${tool.status === "active" ? "Show" : "Review"} ${tool.name} on ${tool.upstream}`}
                    onClick={() => {
                      setSelected({ upstream: tool.upstream, name: tool.name });
                    }}
                  >
                    {tool.status === "active" ? "Show" : "Review"}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {selected === null ? null : (
        <ToolReview
          key={`${selected.upstream}\n${selected.name}`}
          token={token}
          api={api}
          upstream={selected.upstream}
          name={selected.name}
          onUnauthorized={onUnauthorized}
          onChanged={(message) => {
            setAnnouncement(message);
            reload();
          }}
        />
      )}
    </main>
  );
}
