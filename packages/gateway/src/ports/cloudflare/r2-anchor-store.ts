/** Daily audit anchors as small JSON objects in R2, apart from the chain they vouch for. */
import type { Anchor } from "../../audit/chain.ts";
import type { AnchorStore } from "../audit.ts";

const PREFIX = "anchors/";

function isAnchor(value: unknown): value is Anchor {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate["date"] === "string" &&
    typeof candidate["seq"] === "number" &&
    typeof candidate["hash"] === "string"
  );
}

export class R2AnchorStore implements AnchorStore {
  constructor(private readonly bucket: R2Bucket) {}

  async put(anchor: Anchor): Promise<void> {
    await this.bucket.put(`${PREFIX}${anchor.date}.json`, JSON.stringify(anchor), {
      httpMetadata: { contentType: "application/json" },
    });
  }

  async list(): Promise<readonly Anchor[]> {
    const anchors: Anchor[] = [];
    let cursor: string | undefined;
    do {
      const listing = await this.bucket.list(
        cursor === undefined ? { prefix: PREFIX } : { prefix: PREFIX, cursor },
      );
      for (const object of listing.objects) {
        const body = await this.bucket.get(object.key);
        const value: unknown = body === null ? null : await body.json();
        if (isAnchor(value)) {
          anchors.push(value);
        }
      }
      cursor = listing.truncated ? listing.cursor : undefined;
    } while (cursor !== undefined);
    return anchors.sort((a, b) => a.seq - b.seq);
  }
}
