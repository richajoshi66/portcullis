#!/usr/bin/env node
/**
 * Portcullis command line.
 *
 *   portcullis verify-audit --url https://gateway.example     (token from PORTCULLIS_TOKEN)
 *   portcullis verify-audit --file records.jsonl [--anchors anchors.json]
 *   portcullis policy dry-run --policy candidate.yaml (--file records.jsonl | --url ...)
 *                             [--roles roles.json] [--fail-on-change]
 *
 * verify-audit exits 0 when the chain is intact, 1 when it is broken. policy dry-run exits 0,
 * or 1 with --fail-on-change when any decision would change or cannot be told. Both exit 2
 * when the command could not run.
 * The token is read from the environment, never from the command line, so it stays out of
 * shell history and process listings.
 */
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

import type { AuditRecord } from "@portcullis/gateway/audit-chain";

import { parseRoles, policyDryRun } from "./dry-run.ts";
import {
  SourceError,
  parseAnchors,
  parseRecords,
  remoteAnchors,
  remoteRecords,
  verify,
  type Fetch,
} from "./verify-audit.ts";

const USAGE = `usage:
  portcullis verify-audit --url <gateway url>                 (admin token in PORTCULLIS_TOKEN)
  portcullis verify-audit --file <records.jsonl> [--anchors <anchors.json>]
  portcullis policy dry-run --policy <candidate.yaml> (--file <records.jsonl> | --url <gateway url>)
                            [--roles <roles.json>] [--fail-on-change]`;

export interface Io {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetch: Fetch;
  readonly readText: (path: string) => Promise<string>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

export async function run(argv: readonly string[], io: Io): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        url: { type: "string" },
        file: { type: "string" },
        anchors: { type: "string" },
        policy: { type: "string" },
        roles: { type: "string" },
        "fail-on-change": { type: "boolean" },
      },
    });
  } catch (error) {
    io.err(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }
  const { positionals, values } = parsed;
  if (positionals[0] === "policy") {
    return dryRunCommand(positionals, values, io);
  }
  if (
    positionals[0] !== "verify-audit" ||
    positionals.length !== 1 ||
    (values.url === undefined) === (values.file === undefined)
  ) {
    io.err(USAGE);
    return 2;
  }
  try {
    let report;
    if (values.url !== undefined) {
      const token = io.env["PORTCULLIS_TOKEN"];
      if (token === undefined || token === "") {
        io.err("set PORTCULLIS_TOKEN to an admin token for the gateway");
        return 2;
      }
      const base = new URL(values.url);
      report = await verify(
        remoteRecords(io.fetch, base, token),
        await remoteAnchors(io.fetch, base, token),
      );
    } else {
      const records = parseRecords(await io.readText(values.file ?? ""));
      const anchors =
        values.anchors === undefined ? [] : parseAnchors(await io.readText(values.anchors));
      report = await verify(records, anchors);
    }
    io.out(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  } catch (error) {
    if (
      error instanceof SourceError ||
      error instanceof TypeError ||
      (error instanceof Error && "code" in error)
    ) {
      io.err(`could not read the chain: ${error.message}`);
      return 2;
    }
    throw error;
  }
}

interface Values {
  readonly url?: string | undefined;
  readonly file?: string | undefined;
  readonly policy?: string | undefined;
  readonly roles?: string | undefined;
  readonly "fail-on-change"?: boolean | undefined;
}

/** The recorded traffic: an exported file, or the gateway's own records (null without a token). */
async function recordSource(
  values: Values,
  io: Io,
): Promise<AuditRecord[] | AsyncIterable<AuditRecord> | null> {
  if (values.url === undefined) {
    return parseRecords(await io.readText(values.file ?? ""));
  }
  const token = io.env["PORTCULLIS_TOKEN"];
  return token === undefined || token === ""
    ? null
    : remoteRecords(io.fetch, new URL(values.url), token);
}

async function dryRunCommand(
  positionals: readonly string[],
  values: Values,
  io: Io,
): Promise<number> {
  if (
    positionals[1] !== "dry-run" ||
    positionals.length !== 2 ||
    values.policy === undefined ||
    (values.url === undefined) === (values.file === undefined)
  ) {
    io.err(USAGE);
    return 2;
  }
  try {
    const source = await recordSource(values, io);
    if (source === null) {
      io.err("set PORTCULLIS_TOKEN to an admin token for the gateway");
      return 2;
    }
    const roles = values.roles === undefined ? {} : parseRoles(await io.readText(values.roles));
    const outcome = await policyDryRun(await io.readText(values.policy), source, roles);
    if (!outcome.ok) {
      io.err(`the candidate policy does not compile:\n${outcome.problems.join("\n")}`);
      return 2;
    }
    io.out(JSON.stringify(outcome.report, null, 2));
    const { changed, undecidable } = outcome.report;
    return values["fail-on-change"] === true && changed + undecidable > 0 ? 1 : 0;
  } catch (error) {
    if (
      error instanceof SourceError ||
      error instanceof TypeError ||
      (error instanceof Error && "code" in error)
    ) {
      io.err(`could not read the records: ${error.message}`);
      return 2;
    }
    throw error;
  }
}

/* c8 ignore start -- the process wiring, exercised by running the command */
if (import.meta.main) {
  const code = await run(process.argv.slice(2), {
    env: process.env,
    fetch: (url, init) => fetch(url, init),
    readText: (path) => readFile(path, "utf8"),
    out: (line) => {
      console.log(line);
    },
    err: (line) => {
      console.error(line);
    },
  });
  process.exitCode = code;
}
/* c8 ignore stop */
