import { describe, expect, test } from "bun:test";
import { checklistShown, toggleChecklist } from "../core/checklist";

const repos = ["o/a", "o/b", "o/c"];

describe("checklists: All is ticked exactly when every item is", () => {
  test("nothing chosen yet (all) shows every item ticked, and All", () => {
    expect(checklistShown([], repos)).toEqual({ all: true, ticked: repos });
  });

  test("unticking one item from all leaves the others ticked, and All unticked", () => {
    const next = toggleChecklist([], repos, "o/b", false);
    expect(next).toEqual(["o/a", "o/c"]);
    expect(checklistShown(next, repos).all).toBe(false);
  });

  test("ticking the last missing item is All again (stored as nothing chosen)", () => {
    expect(toggleChecklist(["o/a", "o/c"], repos, "o/b", true)).toEqual([]);
  });

  test("All ticks every item; unticking All unticks every item", () => {
    expect(toggleChecklist(["o/a"], repos, "all", true)).toEqual([]);
    expect(toggleChecklist([], repos, "all", false)).toEqual(["(none)"]);
    expect(checklistShown(["(none)"], repos)).toEqual({ all: false, ticked: [] });
  });
});
