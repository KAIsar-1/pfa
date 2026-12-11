/**
 * Reconstructs text lines and table columns from PDF.js textContent items.
 *
 * Coordinates are PDF user-space coordinates as reported by PDF.js
 * (`item.transform[4]`, `item.transform[5]`), i.e. origin at the bottom-left
 * of the page, Y increasing upward. Lines are produced top-to-bottom by
 * sorting on descending Y.
 *
 * PDF.js's getTextContent() already merges consecutive glyphs that share the
 * same text run into a single item, so in practice each table cell (date,
 * amount, operation type, description) typically arrives as exactly one
 * item. This module still merges items whose horizontal gap is small
 * (`xGap`), as a defensive measure for documents where a cell is split
 * across multiple items (e.g. due to a font change) — but it is not relied
 * upon to join unrelated columns, because real column gaps in this bank's
 * layout are always much larger than `xGap`.
 */
export function groupTextItems(items, { yTolerance = 3, xGap = 12 } = {}) {
  const normalized = items
    .filter(x => typeof x.str === "string" && x.str.trim())
    .map(x => {
      const t = x.transform || [1, 0, 0, 1, 0, 0];
      return {
        text: x.str.trim(),
        x: Number(t[4] ?? 0),
        y: Number(t[5] ?? 0),
        width: Number(x.width ?? 0)
      };
    })
    .sort((a, b) => b.y - a.y || a.x - b.x);

  // Group into lines using the Y of the *first* item in each line (never an
  // average), and only compare against the most recently opened line. This
  // is safe because `normalized` is already sorted by descending Y, so all
  // items belonging to one physical line are contiguous in this array.
  const lines = [];
  for (const item of normalized) {
    const current = lines.length ? lines[lines.length - 1] : null;
    if (current && Math.abs(current.y - item.y) <= yTolerance) {
      current.items.push(item);
    } else {
      lines.push({ y: item.y, items: [item] });
    }
  }

  return lines.map(line => {
    const sorted = [...line.items].sort((a, b) => a.x - b.x);
    const cells = [];
    for (const item of sorted) {
      const prev = cells.at(-1);
      if (prev && item.x - (prev.x + prev.width) <= xGap) {
        prev.text += " " + item.text;
        prev.width = Math.max(prev.width, item.x + item.width - prev.x);
      } else {
        cells.push({ text: item.text, x: item.x, width: item.width });
      }
    }
    return {
      y: line.y,
      cells,
      text: cells.map(c => c.text).join(" ").replace(/\s+/g, " ").trim()
    };
  });
}

function norm(s) {
  return s.toLocaleLowerCase("ru").replace(/ё/g, "е").replace(/\s+/g, " ").trim();
}

/**
 * Finds the header line: the first line whose combined text contains at
 * least one alias from EVERY group in `aliasGroups`. `aliasGroups` is an
 * object such as { date: [...], amount: [...], type: [...], description: [...] }.
 * Returns the line index, or -1 if no line satisfies all groups (e.g. a page
 * with no transactions table).
 */
export function detectHeader(lines, aliasGroups) {
  const groups = Object.values(aliasGroups);
  return lines.findIndex(line => {
    const text = norm(line.text);
    return groups.every(aliases => aliases.some(a => text.includes(norm(a))));
  });
}

/**
 * Given the header line's cells and the same `aliasGroups` used for
 * detectHeader, resolves each column's X position by matching cell text
 * against that group's aliases. Returns an object keyed the same way as
 * `aliasGroups`, with `null` for any column that could not be resolved.
 */
export function resolveColumnPositions(headerCells, aliasGroups) {
  const positions = {};
  for (const [key, aliases] of Object.entries(aliasGroups)) {
    const cell = headerCells.find(c => aliases.some(a => norm(c.text).includes(norm(a))));
    positions[key] = cell ? cell.x : null;
  }
  return positions;
}
