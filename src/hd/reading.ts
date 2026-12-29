// Retain identifiers only. Content and deletions must always come from the
// latest authoritative result, even while the reader is holding the order.
export function readingOrder<T>(
  latest: readonly T[],
  previous: readonly string[] | undefined,
  key: (row: T) => string,
  reveal?: ReadonlySet<string>,
) {
  if (!previous) return { rows: latest, pending: 0 }
  const byKey = new Map(latest.map((row) => [key(row), row]))
  const rows: T[] = []
  for (const id of previous) {
    const row = byKey.get(id)
    if (row !== undefined) {
      rows.push(row)
      byKey.delete(id)
    }
  }
  // Older pages explicitly requested by the user should appear at the end,
  // even when a more recent row is still waiting for acknowledgement.
  if (reveal) {
    for (const [id, row] of byKey) {
      if (reveal.has(id)) {
        rows.push(row)
        byKey.delete(id)
      }
    }
  }
  // Count only inserted or promoted rows, not every row displaced by one insert.
  let frontier = -1
  let promoted = 0
  const positions = new Map(rows.map((row, i) => [key(row), i]))
  for (let i = latest.length - 1; i >= 0; i--) {
    const pos = positions.get(key(latest[i]))
    if (pos === undefined) continue
    const fromBottom = rows.length - pos
    if (fromBottom < frontier) promoted++
    else frontier = fromBottom
  }
  return { rows, pending: promoted + byKey.size }
}
