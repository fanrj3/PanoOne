/** Input and output participate in layout, but are never part of the saved operation list. */
export function metadataFlowLayout(count: number, width: number) {
  const total = count + 2;
  const gap = 44;
  const inset = 14;
  const capacity = Math.max(1, Math.floor((width - 2 * inset + gap) / (140 + gap)));
  let columns = Math.min(capacity, total);
  // On the first wrap keep at least two nodes together. Longer flows keep stable column positions.
  if (columns > 3 && total === columns + 1) columns--;
  const rows = Math.ceil(total / columns);
  const compact = rows > 1 || columns >= 5;
  const gridTemplateColumns = Array.from({ length: columns }, (_, col) => {
    const endpoint = col === 0 || col === columns - 1;
    return compact ? "minmax(0, 1fr)" : endpoint ? "minmax(0, 138px)" : "minmax(0, 180px)";
  }).join(compact ? " " + gap + "px " : " minmax(" + gap + "px, 1fr) ");

  // Successive rows alternate direction so the next step is always a single edge away.
  function node(index: number) {
    const row = Math.floor(index / columns);
    const col = row % 2 ? columns - 1 - index % columns : index % columns;
    return { gridRow: row * 2 + 1, gridColumn: col * 2 + 1 };
  }
  function edge(index: number) {
    const a = node(index), b = node(index + 1);
    return {
      position: { gridRow: (a.gridRow + b.gridRow) / 2, gridColumn: (a.gridColumn + b.gridColumn) / 2 },
      direction: a.gridRow !== b.gridRow ? "down" : a.gridColumn < b.gridColumn ? "right" : "left",
    };
  }
  return { node, edge, rows, gridTemplateColumns, paddingInline: inset };
}

/** Find the nearest insertion button, accounting for scrolling since the drag began. */
export function nearestFlowGap(gaps: { x: number; y: number }[], x: number, y: number) {
  let nearest = 0;
  let best = Infinity;
  gaps.forEach((gap, index) => {
    const distance = (x - gap.x) ** 2 + (y - gap.y) ** 2;
    if (distance < best) { best = distance; nearest = index; }
  });
  return nearest;
}
