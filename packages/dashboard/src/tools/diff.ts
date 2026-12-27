/**
 * A line diff, for comparing a tool's pinned definition with a changed one: the longest common
 * subsequence of lines, then what was removed from the first and added in the second.
 * Definitions are small, so the quadratic table is fine; past a bound it shows a full rewrite.
 */
export type DiffLine =
  | { readonly kind: "same"; readonly text: string }
  | { readonly kind: "removed"; readonly text: string }
  | { readonly kind: "added"; readonly text: string };

const MAX_CELLS = 1_000_000;

export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  if (a.length * b.length > MAX_CELLS) {
    return [
      ...a.map((text) => ({ kind: "removed" as const, text })),
      ...b.map((text) => ({ kind: "added" as const, text })),
    ];
  }
  // common[i][j]: the longest common subsequence of a[i..] and b[j..].
  const common = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--) {
    const row = common[i] as number[];
    const below = common[i + 1] as number[];
    for (let j = b.length - 1; j >= 0; j--) {
      row[j] =
        a[i] === b[j]
          ? (below[j + 1] as number) + 1
          : Math.max(below[j] as number, row[j + 1] as number);
    }
  }
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      lines.push({ kind: "same", text: a[i] as string });
      i++;
      j++;
    } else if ((common[i + 1]?.[j] ?? 0) >= (common[i]?.[j + 1] ?? 0)) {
      lines.push({ kind: "removed", text: a[i] as string });
      i++;
    } else {
      lines.push({ kind: "added", text: b[j] as string });
      j++;
    }
  }
  for (; i < a.length; i++) {
    lines.push({ kind: "removed", text: a[i] as string });
  }
  for (; j < b.length; j++) {
    lines.push({ kind: "added", text: b[j] as string });
  }
  return lines;
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sorted);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sorted((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

/**
 * A definition as the diff compares it: pretty JSON with keys sorted, as the pinning hash sees
 * it, so a reordering the hash ignores shows no difference either.
 */
export function definitionText(definition: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(sorted(definition), null, 2);
}
