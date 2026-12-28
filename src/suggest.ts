/** Optimal string alignment distance: adjacent transposition counts as one edit. */
export function damerauLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        dp[i][j] = Math.min(dp[i][j], dp[i - 2][j - 2] + 1);
      }
    }
  }
  return dp[m][n];
}

function lastUsedOrder(
  x: { name: string; lastUsed: string | null },
  y: { name: string; lastUsed: string | null },
): number {
  return (
    Number(x.lastUsed === null) - Number(y.lastUsed === null) ||
    (y.lastUsed ?? "").localeCompare(x.lastUsed ?? "") ||
    x.name.localeCompare(y.name)
  );
}

function maxTypoDistance(typed: string): number {
  return typed.length <= 4 ? 1 : 2;
}

/** Rank `rows` for a typed project name. Every row is returned. Close rows have suggested: true and come first. */
export function rankByName<T extends { name: string; lastUsed: string | null }>(
  rows: T[],
  typed: string,
): Array<T & { suggested: boolean }> {
  if (!typed) return rows.map((r) => ({ ...r, suggested: false }));

  const needle = typed.toLowerCase();
  const maxDist = maxTypoDistance(typed);
  const scored = rows.map((row, index) => {
    const name = row.name.toLowerCase();
    const distance = damerauLevenshtein(needle, name);
    let bucket = 4;
    if (name === needle) bucket = 0;
    else if (name.startsWith(needle)) bucket = 1;
    else if (name.includes(needle)) bucket = 2;
    else if (distance <= maxDist) bucket = 3;
    return { row, index, bucket, distance, suggested: bucket < 4 };
  });

  const suggested = scored.filter((s) => s.suggested).sort((a, b) => a.bucket - b.bucket || a.distance - b.distance || lastUsedOrder(a.row, b.row));
  const rest = scored.filter((s) => !s.suggested).sort((a, b) => a.index - b.index);
  return [...suggested, ...rest].map((s) => ({ ...s.row, suggested: s.suggested }));
}
