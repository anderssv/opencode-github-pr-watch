/**
 * A checklist filter (repos, sources): "All" is ticked exactly when every item is. Stored as the chosen items, with
 * nothing chosen meaning all, so items that come later (a new repo) are included; a list with only NONE means none.
 */
export const NONE = "(none)";

export function checklistShown(chosen: readonly string[], items: readonly string[]): { all: boolean; ticked: string[] } {
  const ticked = chosen.length === 0 ? [...items] : items.filter((item) => chosen.includes(item));
  return { all: ticked.length === items.length && items.length > 0, ticked };
}

export function toggleChecklist(chosen: readonly string[], items: readonly string[], item: string, on: boolean): string[] {
  if (item === "all") return on ? [] : [NONE];
  const { ticked } = checklistShown(chosen, items);
  const next = items.filter((i) => (i === item ? on : ticked.includes(i)));
  if (next.length === items.length) return [];
  return next.length === 0 ? [NONE] : next;
}
