// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

// Tie-break order matches the platform, which tries pipe first.
const CANDIDATES = ['|', ';', ',', '\t'] as const;

/**
 * Detects the CSV delimiter that splits every non-blank line in [sample] into the same number
 * of columns (at least two), ignoring delimiters inside double quotes.
 */
export function detectDelimiter(sample: string): string | null {
  const rawLines = sample.split(/\r?\n/);
  const trimmedLines = sample.endsWith('\n') || rawLines.length === 1 ? rawLines : rawLines.slice(0, -1);
  const lines = trimmedLines.filter((line) => line.trim().length > 0);
  if (lines.length === 0) {
    return null;
  }

  let best: { delimiter: string; count: number } | null = null;
  for (const delimiter of CANDIDATES) {
    const counts = lines.map((line) => countOutsideQuotes(line, delimiter));
    const first = counts[0];
    if (first > 0 && counts.every((c) => c === first)) {
      if (!best || first > best.count) {
        best = { delimiter, count: first };
      }
    }
  }
  return best?.delimiter ?? null;
}

function countOutsideQuotes(line: string, delimiter: string): number {
  let quoted = false;
  let count = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      quoted = !quoted;
    } else if (ch === delimiter && !quoted) {
      count += 1;
    }
  }
  return count;
}
