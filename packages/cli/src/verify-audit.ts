/**
 * `portcullis verify-audit`: verify the whole audit chain on your own machine, with the same
 * code the gateway uses, from the gateway's control plane or from an exported file.
 */
import {
  verifyChain,
  type Anchor,
  type AuditRecord,
  type VerifyReport,
} from "@portcullis/gateway/audit-chain";

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export class SourceError extends Error {
  override readonly name = "SourceError";
}

function isRecord(value: unknown): value is AuditRecord {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const r = value as Record<string, unknown>;
  return (
    typeof r["seq"] === "number" &&
    typeof r["prevHash"] === "string" &&
    typeof r["payload"] === "string" &&
    typeof r["hash"] === "string"
  );
}

function isAnchor(value: unknown): value is Anchor {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const a = value as Record<string, unknown>;
  return (
    typeof a["date"] === "string" && typeof a["seq"] === "number" && typeof a["hash"] === "string"
  );
}

/** One record per line, as `GET /api/audit/records` returns them. Blank lines are skipped. */
export function parseRecords(text: string): AuditRecord[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line, index) => {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        throw new SourceError(`line ${String(index + 1)} is not JSON`);
      }
      if (!isRecord(value)) {
        throw new SourceError(`line ${String(index + 1)} is not an audit record`);
      }
      return value;
    });
}

export function parseAnchors(text: string): Anchor[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new SourceError("the anchors file is not JSON");
  }
  const list =
    typeof value === "object" && value !== null && "anchors" in value ? value.anchors : value;
  if (!Array.isArray(list) || !list.every(isAnchor)) {
    throw new SourceError("the anchors file must hold a list of anchors");
  }
  return list;
}

async function getJson(fetch: Fetch, url: URL, token: string): Promise<unknown> {
  const response = await fetch(url.toString(), {
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
  });
  if (!response.ok) {
    throw new SourceError(`${url.pathname} answered ${String(response.status)}`);
  }
  return response.json();
}

/** Page through every record the gateway holds. */
export async function* remoteRecords(
  fetch: Fetch,
  base: URL,
  token: string,
): AsyncGenerator<AuditRecord> {
  let after = 0;
  for (;;) {
    const url = new URL("/api/audit/records", base);
    url.searchParams.set("after", String(after));
    url.searchParams.set("limit", "500");
    const page = (await getJson(fetch, url, token)) as { records?: unknown; next?: unknown };
    if (!Array.isArray(page.records) || !page.records.every(isRecord)) {
      throw new SourceError("the gateway returned something that is not a page of audit records");
    }
    yield* page.records;
    if (typeof page.next !== "number") {
      return;
    }
    after = page.next;
  }
}

export async function remoteAnchors(fetch: Fetch, base: URL, token: string): Promise<Anchor[]> {
  return parseAnchors(
    JSON.stringify(await getJson(fetch, new URL("/api/audit/anchors", base), token)),
  );
}

export function verify(
  records: Iterable<AuditRecord> | AsyncIterable<AuditRecord>,
  anchors: readonly Anchor[],
): Promise<VerifyReport> {
  return verifyChain(records, { anchors });
}
