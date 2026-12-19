/** Launch policy tests: blocks, rewriting, heaviness, categories, environment, graphics. */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isGuiCommand, localScripts, readTextScript, screenCommand, screenCommandDeep, screenLocalScript, type PolicyContext } from "../src/policy";

const ctx: PolicyContext = { threads: 4, ownPids: [111, 222] };

const EMPTY_DECISION = { blocks: [], rewritten: null, heavy: false, categories: [] };

function expectBlocked(command: string, pattern: string): void {
  const decision = screenCommand(command, ctx);
  expect(decision.blocks.length).toBeGreaterThanOrEqual(1);
  const block = decision.blocks.find((b) => b.pattern === pattern);
  expect(block).toBeDefined();
  if (block === undefined) return;
  expect(block.reason.length).toBeGreaterThan(10);
  expect(/[а-яё]/i.test(block.reason)).toBe(false);
  expect(block.alternative.length).toBeGreaterThan(0);
  expect(decision.rewritten).toBeNull();
}

describe("screenCommand: blocks", () => {
  test("pkill is forbidden, the alternative is watching via pgrep", () => {
    const decision = screenCommand("pkill -f node", ctx);
    expect(decision.blocks.length).toBe(1);
    expect(decision.blocks[0]?.pattern).toBe("pkill");
    expect(decision.blocks[0]?.alternative).toBe("pgrep -af node");
    expect(decision.blocks[0]?.reason).toContain("forbidden");
  });

  test("killall is forbidden", () => {
    expectBlocked("killall firefox", "killall");
  });

  test("killing a foreign PID is blocked with a watching command", () => {
    expectBlocked("kill 9999", "kill 9999");
    const decision = screenCommand("kill 9999", ctx);
    expect(decision.blocks[0]?.alternative).toBe("ps -o pid=,ppid=,cmd= -p 9999");
  });

  test("killing an own PID is allowed", () => {
    expect(screenCommand("kill 111", ctx).blocks).toEqual([]);
    expect(screenCommand("kill -9 222", ctx).blocks).toEqual([]);
    expect(screenCommand("kill -l", ctx).blocks).toEqual([]);
  });

  test("killing several PIDs reports only the foreign ones", () => {
    expectBlocked("kill 111 9999 8888", "kill 9999 8888");
  });

  test("killing a protected process via substitution is blocked", () => {
    const decision = screenCommand("kill $(pgrep Xwayland)", ctx);
    expect(decision.blocks.length).toBe(1);
    expect(decision.blocks[0]?.pattern).toBe("kill: Xwayland");
    expect(decision.blocks[0]?.reason).toContain("protected");
    expect(decision.blocks[0]?.alternative).toBe("pgrep -af Xwayland");
  });

  test("killing a protected process via xargs kill is blocked", () => {
    const decision = screenCommand("pgrep quickshell | xargs kill", ctx);
    expect(decision.blocks.length).toBe(1);
    expect(decision.blocks[0]?.pattern).toBe("kill: quickshell");
  });

  test("pkill of a protected process mentions it in the reason", () => {
    const decision = screenCommand("pkill steam", ctx);
    expect(decision.blocks[0]?.reason).toContain("steam");
    expect(decision.blocks[0]?.alternative).toBe("pgrep -af steam");
  });

  test("xdg-open is forbidden, the replacement is eval-gui with the same target", () => {
    expectBlocked("xdg-open https://example.com", "xdg-open");
    const decision = screenCommand("xdg-open https://example.com", ctx);
    expect(decision.blocks[0]?.alternative).toContain("eval-gui");
    expect(decision.blocks[0]?.alternative).toContain("https://example.com");
  });

  test("xrandr is forbidden, the replacement is hyprctl -j monitors", () => {
    expectBlocked("xrandr --output DP-4 --off", "xrandr");
    expect(screenCommand("xrandr --output DP-4 --off", ctx).blocks[0]?.alternative).toBe("hyprctl -j monitors");
  });

  test("xdotool and ydotool are forbidden", () => {
    expectBlocked("xdotool key ctrl+t", "xdotool");
    expectBlocked("ydotool type привет", "ydotool");
  });

  test("wmctrl -a and wmctrl -c are forbidden", () => {
    expectBlocked("wmctrl -a firefox", "wmctrl -a");
    expectBlocked("wmctrl -c :0:0", "wmctrl -c");
  });

  test("wmctrl -l is allowed", () => {
    expect(screenCommand("wmctrl -l", ctx).blocks).toEqual([]);
  });

  test("hyprctl dispatch and hyprctl reload are forbidden", () => {
    expectBlocked("hyprctl dispatch focuswindow eDP", "hyprctl dispatch");
    expectBlocked("hyprctl reload", "hyprctl reload");
  });

  test("hyprctl -j is allowed", () => {
    expect(screenCommand("hyprctl -j monitors", ctx).blocks).toEqual([]);
    expect(screenCommand("hyprctl -j activewindow", ctx).blocks).toEqual([]);
  });

  test.each(["reboot", "poweroff", "suspend", "hibernate"])("systemctl %s is forbidden", (sub: string) => {
    expectBlocked(`systemctl ${sub}`, `systemctl ${sub}`);
  });

  test.each(["shutdown -h now", "reboot", "poweroff"])("direct power-off %s is forbidden", (command: string) => {
    expectBlocked(command, command.split(" ")[0] ?? command);
  });

  test("systemctl --user status is allowed", () => {
    expect(screenCommand("systemctl --user status pipewire", ctx).blocks).toEqual([]);
  });

  test("sudo is forbidden, the alternative is the command without sudo", () => {
    expectBlocked("sudo make install", "sudo");
    expect(screenCommand("sudo make install", ctx).blocks[0]?.alternative).toBe("make install");
  });

  test("chrt is forbidden, the alternative without the scheduler", () => {
    expectBlocked("chrt -f 50 make", "chrt");
    expect(screenCommand("chrt -f 50 make", ctx).blocks[0]?.alternative).toBe("make");
  });

  test("taskset is forbidden, the alternative without CPU pinning", () => {
    expectBlocked("taskset -c 0 make -j2", "taskset");
    expect(screenCommand("taskset -c 0 make -j2", ctx).blocks[0]?.alternative).toBe("make -j2");
  });

  test("nice -n with a negative number is forbidden", () => {
    expectBlocked("nice -n -5 make", "nice -n -5");
    expect(screenCommand("nice -n -5 make", ctx).blocks[0]?.alternative).toBe("nice -n 10 make");
    expect(screenCommand("nice -n-5 make", ctx).blocks.length).toBe(1);
  });

  test("mkfs and mkfs.ext4 are forbidden", () => {
    expectBlocked("mkfs /dev/sdb", "mkfs");
    expectBlocked("mkfs.ext4 /dev/sdb", "mkfs");
    expect(screenCommand("mkfs.ext4 /dev/sdb", ctx).blocks[0]?.alternative).toBe("lsblk -f");
  });

  test("dd writing to /dev is forbidden, the replacement writes to a file", () => {
    expectBlocked("dd if=/dev/zero of=/dev/sda bs=4M", "dd of=/dev/sda");
    const decision = screenCommand("dd if=/dev/zero of=/dev/sda bs=4M", ctx);
    expect(decision.blocks[0]?.alternative).toBe("dd if=/dev/zero of=./image bs=4M");
  });

  test("dd writing to a file is allowed", () => {
    expect(screenCommand("dd if=a.img of=./copy.img", ctx).blocks).toEqual([]);
  });

  test.each(["/", "/home", "~", "$HOME", "/*"])("rm -rf on a dangerous target %s is forbidden", (target: string) => {
    expectBlocked(`rm -rf ${target}`, `rm -rf ${target}`);
  });

  test("rm -rf on a regular path and rm of a file are allowed", () => {
    expect(screenCommand("rm -rf ./build", ctx).blocks).toEqual([]);
    expect(screenCommand("rm -rf /home/user/project/tmp", ctx).blocks).toEqual([]);
    expect(screenCommand("rm notes.txt", ctx).blocks).toEqual([]);
  });

  test("one command yields several blocks", () => {
    const decision = screenCommand("sudo taskset -c 0 dd if=/dev/zero of=/dev/sda", ctx);
    const patterns = decision.blocks.map((block) => block.pattern);
    expect(patterns).toEqual(["sudo", "taskset", "dd of=/dev/sda"]);
    expect(decision.rewritten).toBeNull();
  });

  test("a blocked command is not rewritten", () => {
    const decision = screenCommand("sudo make -j 8", ctx);
    expect(decision.blocks.length).toBe(1);
    expect(decision.rewritten).toBeNull();
  });
});

describe("screenCommand: parallelism rewriting", () => {
  test.each([
    ["make -j", "make -j4"],
    ["make -j 8", "make -j4"],
    ["make -j8", "make -j4"],
    ["make -j $(nproc)", "make -j4"],
    ["make -j$(nproc)", "make -j4"],
  ])("rewriting %s gives %s", (command: string, expected: string) => {
    const decision = screenCommand(command, ctx);
    expect(decision.blocks).toEqual([]);
    expect(decision.rewritten).toBe(expected);
  });

  test("xargs -P N in a pipeline is capped", () => {
    const decision = screenCommand("find . -name '*.ts' | xargs -P 8 tsc", ctx);
    expect(decision.rewritten).toBe("find . -name *.ts | xargs -P4 tsc");
  });

  test.each([
    ["cargo build --jobs 8", "cargo build -j4"],
    ["cargo test -j 8", "cargo test -j4"],
    ["cargo build -j8", "cargo build -j4"],
  ])("rewriting cargo %s gives %s", (command: string, expected: string) => {
    expect(screenCommand(command, ctx).rewritten).toBe(expected);
  });

  test("pytest -n N is capped", () => {
    expect(screenCommand("pytest -n 8 -x", ctx).rewritten).toBe("pytest -n4 -x");
  });

  test("cmake --build -j N is capped", () => {
    expect(screenCommand("cmake --build . -j 8", ctx).rewritten).toBe("cmake --build . -j4");
    expect(screenCommand("cmake -B build", ctx).rewritten).toBeNull();
  });

  test("nice -n N with N below 10 is raised to 10", () => {
    expect(screenCommand("nice -n 5 make", ctx).rewritten).toBe("nice -n 10 make");
  });

  test("nice -n N with N of at least 10 and ordinary commands are not rewritten", () => {
    expect(screenCommand("nice -n 15 cargo test", ctx).rewritten).toBeNull();
    expect(screenCommand("ls -la", ctx).rewritten).toBeNull();
    expect(screenCommand("git status", ctx).rewritten).toBeNull();
  });

  test("segment separators survive rewriting", () => {
    expect(screenCommand("make -j && make install", ctx).rewritten).toBe("make -j4 && make install");
    expect(screenCommand("cat файл | grep -c ошибка", ctx).rewritten).toBeNull();
  });
});

describe("screenCommand: heaviness", () => {
  test.each([
    "make",
    "cargo build",
    "npm test",
    "pnpm build",
    "yarn test",
    "go build ./...",
    "go test ./...",
    "docker build -t app .",
    "pytest -x",
    "jest",
    "vitest",
    "gcc main.c",
    "g++ main.cpp",
    "clang main.c",
    "rustc main.rs",
    "ffmpeg -i a.mp4 b.ogg",
    "cmake --build .",
    "nice -n 15 cargo test",
  ])("%s is a heavy command", (command: string) => {
    expect(screenCommand(command, ctx).heavy).toBe(true);
  });

  test.each(["ls -la", "git status", "curl -sS https://example.com", "cat /etc/hosts"])("%s is not heavy", (command: string) => {
    expect(screenCommand(command, ctx).heavy).toBe(false);
  });
});

describe("screenCommand: command categories", () => {
  test.each([
    ["cp a b", "files"],
    ["grep -c ошибка app.log", "text"],
    ["git status", "git"],
    ["pytest -x", "python"],
    ["npm test", "js"],
    ["make all", "build"],
    ["curl -sS https://example.com", "network"],
    ["docker ps", "containers"],
    ["systemctl --user status pipewire", "system"],
    ["o2ctl services list", "omp"],
    ["chezmoi diff", "chezmoi"],
    ["ssh deploy@host", "ssh"],
    ["pacman -Q", "packages"],
    ["ffmpeg -i in.mkv out.mp4", "media"],
    ["psql -c 'select 1'", "db"],
  ])("%s belongs to the category %s", (command: string, category: string) => {
    const decision = screenCommand(command, ctx);
    expect(decision.categories).toContain(category);
    expect(decision.categories.length).toBe(1);
  });

  test("a command falls into several categories", () => {
    expect(screenCommand("docker build -t app .", ctx).categories).toEqual(["build", "containers"]);
    expect(screenCommand("cargo test | tee run.log", ctx).categories).toEqual(["text", "build"]);
  });

  test("the category order is canonical", () => {
    expect(screenCommand("git ls-файлов", ctx).categories).toEqual(["git"]);
    const decision = screenCommand("grep -r make | head -5", ctx);
    expect(decision.categories).toEqual(["text"]);
  });
});

describe("isGuiCommand", () => {
  test.each([
    "firefox",
    "chromium --headless=new",
    "xdg-open https://example.com",
    "grim shot.png",
    "notify-send готово",
    "mpv клип.mkv",
    "steam",
    "qutebrowser https://example.org",
    "kitty -e htop",
    "wl-copy",
  ])("%s is a graphical command", (command: string) => {
    expect(isGuiCommand(command)).toBe(true);
  });

  test.each(["ls -la", "git status", "python3 -V", "npm test"])("%s is not graphical", (command: string) => {
    expect(isGuiCommand(command)).toBe(false);
  });

  test("emacs without -nw and -t is graphical, with them it is not", () => {
    expect(isGuiCommand("emacs")).toBe(true);
    expect(isGuiCommand("emacs init.el")).toBe(true);
    expect(isGuiCommand("emacs -nw")).toBe(false);
    expect(isGuiCommand("emacs -t init.el")).toBe(false);
    expect(isGuiCommand("emacsclient file.txt")).toBe(true);
  });

  test("assigning DISPLAY or WAYLAND_DISPLAY makes a command graphical", () => {
    expect(isGuiCommand("DISPLAY=:1 glxinfo")).toBe(true);
    expect(isGuiCommand("env WAYLAND_DISPLAY=wayland-1 foot")).toBe(true);
    expect(isGuiCommand("echo привет")).toBe(false);
  });
});

describe("empty command and determinism", () => {
  test("an empty command yields an empty decision without exceptions", () => {
    expect(screenCommand("", ctx)).toEqual(EMPTY_DECISION);
    expect(screenCommand("   ", ctx)).toEqual(EMPTY_DECISION);
    expect(isGuiCommand("")).toBe(false);
  });

  test("a command of only separators is safe", () => {
    expect(screenCommand("&&", ctx)).toEqual(EMPTY_DECISION);
    expect(screenCommand("|", ctx)).toEqual(EMPTY_DECISION);
    expect(screenCommand("|||", ctx)).toEqual(EMPTY_DECISION);
  });

  test("a repeated call gives the same result", () => {
    const command = "make -j 16 | grep ошибка";
    expect(JSON.stringify(screenCommand(command, ctx))).toBe(JSON.stringify(screenCommand(command, ctx)));
  });
});
describe("screenLocalScript", () => {
  const root = "/tmp/omp-sandbox/policy-test";

  const screen = (source: string, cwd = root) => screenLocalScript(source, ctx, root, cwd);

  test("recursive force deletion outside the sandbox is blocked with its line number", () => {
    const blocks = screen("#!/bin/sh\nrm -rf /home/user/project/tmp/build\n");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.line).toBe(2);
    expect(blocks[0]?.reason).toContain("outside the session sandbox");
    expect(blocks[0]?.alternative).toContain("eval-act");
  });

  test("deletion inside the sandbox is allowed, including relative targets", () => {
    expect(screen(`rm -rf ${root}/build\nrm -rf ./data\nrm -rf data/cache\n`)).toEqual([]);
  });

  test("a relative target that escapes the sandbox with .. is blocked", () => {
    const blocks = screen("rm -rf ../escape\n", root);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.reason).toContain("/tmp/omp-sandbox/escape");
  });

  test("dangerous targets stay refused", () => {
    expect(screen("rm -rf /\n").length).toBeGreaterThanOrEqual(1);
    expect(screen("rm -rf ~\n").length).toBeGreaterThanOrEqual(1);
  });

  test("a quoted path is handled like a bare one", () => {
    expect(screen('rm -rf "/tmp/other/data"\n')).toHaveLength(1);
    expect(screen(`rm -rf "${root}/data"\n`)).toEqual([]);
  });

  test("an unexpanded variable target is refused, it cannot be proven inside the sandbox", () => {
    const blocks = screen('rm -rf "$OUT/data"\n');
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.reason).toContain("$OUT/data");
  });

  test("comment lines and the shebang are skipped, benign scripts pass", () => {
    const source = ["#!/bin/sh", "# rm -rf /", "echo installed", "cp a b", "rm data/cache.tmp"].join("\n");
    expect(screen(`${source}\n`)).toEqual([]);
  });

  test("the command screen rules apply to script lines", () => {
    const blocks = screen("pkill -f firefox\n");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.reason).toContain("forbidden");
  });
});

describe("localScripts and screenCommandDeep", () => {
  test("candidate scripts: shells without -c, source, dot and direct paths", () => {
    expect(localScripts("sh setup.sh")).toEqual(["setup.sh"]);
    expect(localScripts("bash -x -e setup.sh arg")).toEqual(["setup.sh"]);
    expect(localScripts("source install.sh")).toEqual(["install.sh"]);
    expect(localScripts(". install.sh")).toEqual(["install.sh"]);
    expect(localScripts("./site/setup.sh")).toEqual(["./site/setup.sh"]);
    expect(localScripts("/opt/site/setup.sh")).toEqual(["/opt/site/setup.sh"]);
    expect(localScripts("sh -c 'echo hi'")).toEqual([]);
    expect(localScripts("ls -la && echo hi")).toEqual([]);
  });

  test("inner sh -c strings are screened with the command rules", () => {
    expect(screenCommandDeep("bash -c 'pkill -f firefox'", ctx).length).toBeGreaterThanOrEqual(1);
    expect(screenCommandDeep("sh -c 'make -j8'", ctx)).toEqual([]);
    expect(screenCommandDeep("ls", ctx)).toEqual([]);
  });
});

describe("readTextScript", () => {
  const dir = mkdtempSync(join(tmpdir(), "policy-script-"));

  test("a text script is returned, a missing or binary file gives null", () => {
    const script = join(dir, "setup.sh");
    writeFileSync(script, "#!/bin/sh\necho hi\n");
    expect(readTextScript(script, "/tmp")).toContain("echo hi");
    expect(readTextScript(join(dir, "missing.sh"), "/tmp")).toBeNull();
    writeFileSync(join(dir, "bin.sh"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00]));
    expect(readTextScript(join(dir, "bin.sh"), "/tmp")).toBeNull();
    expect(readTextScript(dir, "/tmp")).toBeNull();
    expect(readTextScript("setup.sh", dir)).toContain("echo hi");
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("raw force push", () => {
  test("git push --force is blocked with the eval-act lease call as the alternative", () => {
    const d = screenCommand("git push --force origin main", ctx);
    expect(d.blocks).toHaveLength(1);
    expect(d.blocks[0]?.reason).toContain("--force");
    expect(d.blocks[0]?.alternative).toBe('eval-act {"action": "git-push", "args": "origin main --force-with-lease=<branch>:<expected commit>", "confirm": "confirm"}');
  });
  test("-f counts as plain force", () => {
    expect(screenCommand("git push -f origin main", ctx).blocks).toHaveLength(1);
  });
  test("a plain push and a lease push are not blocked", () => {
    expect(screenCommand("git push origin main", ctx).blocks).toHaveLength(0);
    expect(screenCommand("git push --force-with-lease=main:abc123 origin main", ctx).blocks).toHaveLength(0);
    expect(screenCommand("git push --force-with-lease origin main", ctx).blocks).toHaveLength(0);
  });
});
