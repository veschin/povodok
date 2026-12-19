/** Tests of the task cap floor: a browser needs more tasks than the thread formula gives. Found by calibration on 2026-12-16. */
import { describe, expect, test } from "bun:test";
import { DEFAULT_LIMITS, tasksFor } from "../src/defaults";

describe("tasksFor", () => {
  test("a browser gets the measured floor of 128 tasks", () => {
    expect(tasksFor("browser", 1)).toBe(128);
    expect(tasksFor("browser", 4)).toBe(128);
  });
  test("other classes keep the thread formula with its floor of 32", () => {
    expect(tasksFor("build", 2)).toBe(32);
    expect(tasksFor("skill", 1)).toBe(32);
    expect(tasksFor("python", 8)).toBe(128);
  });
  test("the browser default memory is the measured minimum", () => {
    expect(DEFAULT_LIMITS.browser.memMb).toBe(512);
  });
});
