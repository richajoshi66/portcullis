#!/usr/bin/env node
/**
 * Portcullis command line.
 *
 *   portcullis verify-audit --url https://gateway.example     (token from PORTCULLIS_TOKEN)
 *   portcullis verify-audit --file records.jsonl [--anchors anchors.json]
 *
 * Exit codes: 0 the chain is intact, 1 it is broken, 2 the command could not run.
 * The token is read from the environment, never from the command line, so it stays out of
 * shell history and process listings.
 */
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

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
  portcullis verify-audit --file <records.jsonl> [--anchors <anchors.json>]`;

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
      options: { url: { type: "string" }, file: { type: "string" }, anchors: { type: "string" } },
    });
  } catch (error) {
    io.err(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }
  const { positionals, values } = parsed;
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
