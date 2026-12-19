/** A command wrapped in an inner shell is classified by what the inner shell runs. Found live: `bash -c 'python3 ...'` ran as a light command. */
import { describe, expect, test } from "bun:test";
import { classifyCommand } from "../src/defaults";

describe("classifyCommand through an inner shell", () => {
  test("bash -c takes the class of the inner command", () => {
    expect(classifyCommand("bash -c 'python3 -c \"print(1)\"'")).toBe("python");
    expect(classifyCommand("sh -c 'make -j8'")).toBe("build");
    expect(classifyCommand("bash -c 'pytest -q'")).toBe("test");
  });
  test("an inner shell without -c keeps its own class", () => {
    expect(classifyCommand("bash /tmp/povodok/deploy.sh")).toBe(classifyCommand("bash /tmp/povodok/other.sh"));
    expect(classifyCommand("bash -c 'ls -la'")).toBe("light");
  });
});
