/**
 * The approvals inbox: calls a `require_approval` rule is holding, with what a person needs to
 * decide (the arguments, the rule and why it held the call, the labels), and approve or deny.
 */
import { useCallback, useId, useState } from "react";

import { ApiError, type Api } from "../api/client.ts";
import type { Approval } from "../api/types.ts";
import { usePoll } from "../api/usePoll.ts";
import { clockTime } from "../feed/format.ts";

interface Props {
  readonly token: string;
  readonly api: Api;
  readonly onUnauthorized: (message: string) => void;
  readonly intervalMs?: number;
}

function Labels({ labels }: { readonly labels: readonly string[] }) {
  if (labels.length === 0) {
    return <>none</>;
  }
  return (
    <ul className="labels">
      {labels.map((label) => (
        <li key={label}>{label}</li>
      ))}
    </ul>
  );
}

function ApprovalCard({
  approval,
  decide,
}: {
  readonly approval: Approval;
  readonly decide: (
    approval: Approval,
    decision: "approve" | "deny",
    note: string,
  ) => Promise<void>;
}) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const noteId = useId();
  const headingId = useId();
  const act = async (decision: "approve" | "deny") => {
    setBusy(true);
    await decide(approval, decision, note);
    setBusy(false);
  };
  return (
    <article className="card" aria-labelledby={headingId}>
      <h3 id={headingId}>
        {approval.target} <span className="muted">on {approval.upstream}</span>
      </h3>
      <dl className="facts">
        <dt>Caller</dt>
        <dd>
          {approval.principal}
          {approval.session === null ? "" : ` (session ${approval.session})`}
        </dd>
        <dt>Held by</dt>
        <dd>
          <code>{approval.rule}</code>
          {approval.reason === null ? null : <span className="reason"> {approval.reason}</span>}
        </dd>
        <dt>Call labels</dt>
        <dd>
          <Labels labels={approval.labels} />
        </dd>
        <dt>Session labels</dt>
        <dd>
          <Labels labels={approval.sessionLabels} />
        </dd>
        <dt>Open until</dt>
        <dd>{clockTime(approval.expiresAt)} UTC</dd>
      </dl>
      <h4>Arguments</h4>
      {approval.arguments === null ? (
        <p className="muted">
          Too large to keep for review. Argument names: {approval.argKeys.join(", ") || "none"}.
        </p>
      ) : (
        <pre className="code">{JSON.stringify(approval.arguments, null, 2)}</pre>
      )}
      <label htmlFor={noteId}>Note for the agent (optional)</label>
      <textarea
        id={noteId}
        value={note}
        maxLength={500}
        rows={2}
        onChange={(event) => {
          setNote(event.target.value);
        }}
      />
      <div className="actions">
        <button type="button" disabled={busy} onClick={() => void act("approve")}>
          Approve
        </button>
        <button type="button" disabled={busy} onClick={() => void act("deny")}>
          Deny
        </button>
      </div>
    </article>
  );
}

export function ApprovalsView({ token, api, onUnauthorized, intervalMs = 5000 }: Props) {
  const load = useCallback((signal: AbortSignal) => api.approvals(token, signal), [api, token]);
  const { data, error, reload } = usePoll(load, intervalMs, onUnauthorized);
  const [announcement, setAnnouncement] = useState("");
  const [failure, setFailure] = useState<string | null>(null);

  const decide = async (approval: Approval, decision: "approve" | "deny", note: string) => {
    try {
      await api.decide(token, approval.id, decision, note);
      setFailure(null);
      setAnnouncement(
        `${decision === "approve" ? "Approved" : "Denied"} ${approval.target} for ${approval.principal}.`,
      );
    } catch (thrown) {
      if (thrown instanceof ApiError && thrown.unauthorized) {
        onUnauthorized(thrown.message);
        return;
      }
      setFailure(thrown instanceof ApiError ? thrown.message : "Something went wrong.");
    }
    reload();
  };

  const shown = error ?? failure;
  return (
    <main>
      <h2>Approvals</h2>
      <p className="visually-hidden" aria-live="polite">
        {announcement}
      </p>
      {shown === null ? null : (
        <p role="alert" className="notice">
          {shown}
        </p>
      )}
      {data === null ? (
        error === null ? (
          <p className="muted">Loading…</p>
        ) : null
      ) : data.length === 0 ? (
        <p className="muted">No calls are waiting for approval.</p>
      ) : (
        data.map((approval) => (
          <ApprovalCard key={approval.id} approval={approval} decide={decide} />
        ))
      )}
    </main>
  );
}
