import { describe, expect, test } from "bun:test";
import { readIgnored, toggleIgnored } from "../core/ignored";

describe("ignored PRs, kept for every session", () => {
  test("ignore and stop ignoring; anything stored that isn't a list is nothing", () => {
    expect(toggleIgnored([], "o/r#1", true)).toEqual(["o/r#1"]);
    expect(toggleIgnored(["o/r#1"], "o/r#1", false)).toEqual([]);
    expect(readIgnored(JSON.stringify(["o/r#1"]))).toEqual(["o/r#1"]);
    expect(readIgnored("nope")).toEqual([]);
  });
});
