import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  LABEL,
  projectName,
  containerName,
  composeLogs,
  inspectState,
  observedState,
  publishedPorts,
  freePort,
  labelSession,
  composeUpCheck,
  cleanupList,
  dfList,
  injectComposeLogLimits,
  type WaitState,
  run,
  execIn,
  logs,
  stop,
  remove,
  pruneOwn,
  composeUp,
  composeDown,
  parsePs,
  type OwnedOp,
  type PsRow,
} from "../src/docker";

const SID = "abcdefgh12345678";

describe("docker: names", () => {
  test("session label", () => {
    expect(LABEL).toBe("povodok.session");
  });

  test("compose project name", () => {
    expect(projectName(SID, "web")).toBe("povodok-abcdefgh-web");
  });

  test("project name uses only the first 8 characters of the session", () => {
    expect(projectName("zzzzzzzzqqqqqqqq", "db")).toBe("povodok-zzzzzzzz-db");
  });

  test("container name without the word project", () => {
    expect(containerName(SID, "web")).toBe("abcdefgh-web");
  });

  test("name cleaning: invalid characters are replaced", () => {
    expect(containerName(SID, "My App/Test!")).toBe("abcdefgh-my-app-test");
  });

  test("name cleaning: hyphen, underscore, digits are kept", () => {
    expect(containerName(SID, "a-b_c9")).toBe("abcdefgh-a-b_c9");
  });

  test("empty name after cleaning falls back to stand", () => {
    expect(containerName(SID, "!!!")).toBe("abcdefgh-stand");
    expect(projectName(SID, "***")).toBe("povodok-abcdefgh-stand");
  });
});

describe("docker: run", () => {
  test("basic run with default limits", () => {
    const op = run(SID, { name: "app", image: "alpine" });
    expect(op.tool).toBe("docker");
    expect(op.destructive).toBe(false);
    expect(op.args).toEqual([
      "run",
      "--name",
      "abcdefgh-app",
      "--label",
      "povodok.session=" + SID,
      "--cpus",
      "1",
      "--memory",
      "512M",
      "--pids-limit",
      "256",
      "--log-driver",
      "json-file",
      "--log-opt",
      "max-size=10m",
      "--log-opt",
      "max-file=3",
      "alpine",
    ]);
    expect(op.note).toContain("1 CPU");
    expect(op.note).toContain("512M");
    expect(op.note).toContain("256");
  });

  test("each argument: detach and rm", () => {
    const op = run(SID, { name: "app", image: "alpine", detach: true, rm: true });
    expect(op.args[1]).toBe("--detach");
    expect(op.args[2]).toBe("--rm");
  });

  test("custom limits", () => {
    const op = run(SID, { name: "app", image: "alpine", cpus: 2, memoryMb: 1024, pids: 512 });
    expect(op.args).toContain("2");
    expect(op.args).toContain("1024M");
    expect(op.args).toContain("512");
    expect(op.note).toContain("2 CPU");
  });

  test("environment variables", () => {
    const op = run(SID, { name: "app", image: "alpine", env: { KEY: "value", A: "b" } });
    expect(op.args).toEqual(["run", "--name", "abcdefgh-app", "--label", "povodok.session=" + SID, "--cpus", "1", "--memory", "512M", "--pids-limit", "256", "--log-driver", "json-file", "--log-opt", "max-size=10m", "--log-opt", "max-file=3", "-e", "KEY=value", "-e", "A=b", "alpine"]);
  });

  test("ports are published only on 127.0.0.1", () => {
    const op = run(SID, { name: "app", image: "alpine", ports: [{ host: 8080, container: 80 }] });
    expect(op.args).toContain("-p");
    expect(op.args).toContain("127.0.0.1:8080:80");
    const joined = op.args.join(" ");
    expect(joined.includes("8080:80") && !joined.includes("127.0.0.1:8080:80")).toBe(false);
  });

  test("workdir and command", () => {
    const op = run(SID, { name: "app", image: "alpine", workdir: "/app", cmd: ["sh", "-c", "echo hi"] });
    const idx = op.args.indexOf("alpine");
    expect(op.args[idx - 2]).toBe("--workdir");
    expect(op.args.slice(idx + 1)).toEqual(["sh", "-c", "echo hi"]);
  });
});

describe("docker: auxiliary operations", () => {
  test("pruneOwn removes only the session's containers", () => {
    const op = pruneOwn(SID);
    expect(op.args).toEqual([
      "container",
      "prune",
      "--force",
      "--filter",
      "label=povodok.session=" + SID,
    ]);
    expect(op.note).toBeUndefined();
  });

  test("pruneOwn with a task removes all stopped containers and names the task", () => {
    const op = pruneOwn(SID, "clean up the old test stands");
    expect(op.args).toEqual(["container", "prune", "--force"]);
    expect(op.note).toContain("clean up the old test stands");
  });

  test("pruneOwn ignores an empty task", () => {
    expect(pruneOwn(SID, "").args).toContain(`label=povodok.session=${SID}`);
  });

  test("execIn without a user", () => {
    const op = execIn({ container: "abcdefgh-app", cmd: ["ls", "-la"] });
    expect(op.args).toEqual(["exec", "abcdefgh-app", "ls", "-la"]);
    expect(op.destructive).toBe(false);
  });

  test("execIn with a user", () => {
    const op = execIn({ container: "c", cmd: ["id"], user: "root" });
    expect(op.args).toEqual(["exec", "-u", "root", "c", "id"]);
  });

  test("logs without options", () => {
    const op = logs({ container: "abcdefgh-app" });
    expect(op.args).toEqual(["logs", "abcdefgh-app"]);
  });

  test("logs with tail and since", () => {
    const op = logs({ container: "c", tail: 100, since: "1h" });
    expect(op.args).toEqual(["logs", "--tail", "100", "--since", "1h", "c"]);
  });
});

describe("docker: ownership on stop and remove", () => {
  test("stop of any container builds the label check and the action", () => {
    const op = stop({ container: "other-app" });
    expect(op.destructive).toBe(true);
    expect(op.check.args).toContain("other-app");
    expect(op.action.args).toEqual(["stop", "-t", "10", "other-app"]);
  });

  test("remove of any container builds the label check and the action", () => {
    const op = remove({ container: "other-server", force: true }) as OwnedOp;
    expect(op.check.args).toContain("other-server");
    expect(op.action.args).toEqual(["rm", "-f", "other-server"]);
  });

  test("task is accepted and optional on stop and remove", () => {
    expect(stop({ container: "c", task: "quote" }).action.args).toEqual(["stop", "-t", "10", "c"]);
    expect(remove({ container: "c", task: undefined }).action.args).toEqual(["rm", "c"]);
  });

  test("stop of an owned container - OwnedOp with a label check", () => {
    const op = stop({ container: "abcdefgh-app" }) as OwnedOp;
    expect(op.destructive).toBe(true);
    expect(op.check.args).toEqual([
      "inspect",
      "--format",
      `{{ index .Config.Labels "${LABEL}" }}`,
      "abcdefgh-app",
    ]);
    expect(op.check.destructive).toBe(false);
    expect(op.action.args).toEqual(["stop", "-t", "10", "abcdefgh-app"]);
    expect(op.action.destructive).toBe(true);
  });

  test("stop of an owned container with a timeout", () => {
    const op = stop({ container: "c", timeoutSec: 30 }) as OwnedOp;
    expect(op.action.args).toEqual(["stop", "-t", "30", "c"]);
  });

  test("remove of an owned container", () => {
    const op = remove({ container: "c" }) as OwnedOp;
    expect(op.action.args).toEqual(["rm", "c"]);
  });

  test("remove of an owned container with force and volumes", () => {
    const op = remove({ container: "c", force: true, volumes: true }) as OwnedOp;
    expect(op.action.args).toEqual(["rm", "-f", "-v", "c"]);
  });
});

describe("docker: compose", () => {
  test("composeUp returns a chain of four steps", () => {
    const ops = composeUp(SID, {
      name: "stack",
      specPath: "/tmp/spec.json",
      composePath: "/tmp/compose.yaml",
    });
    expect(ops.length).toBe(4);
    for (const op of ops) expect(op.destructive).toBe(false);
  });

  test("step 1: another script directory is named by POVODOK_COMPOSE_SCRIPTS", () => {
    const before = process.env.POVOOK_COMPOSE_SCRIPTS;
    process.env.POVOOK_COMPOSE_SCRIPTS = "/opt/compose";
    try {
      const ops = composeUp(SID, { name: "stack", specPath: "/tmp/spec.json", composePath: "/tmp/c.yaml" });
      expect(ops[0].args.slice(0, 2)).toEqual(["python3", "/opt/compose/gen_compose.py"]);
      expect(ops[1].args.slice(0, 2)).toEqual(["python3", "/opt/compose/validate_compose.py"]);
    } finally {
      if (before === undefined) delete process.env.POVOOK_COMPOSE_SCRIPTS;
      else process.env.POVOOK_COMPOSE_SCRIPTS = before;
    }
  });

  test("step 1: compose file generator", () => {
    const ops = composeUp(SID, { name: "stack", specPath: "/tmp/spec.json", composePath: "/tmp/c.yaml" });
    expect(ops[0].args).toEqual([
      "python3",
      join(homedir(), ".omp", "agent", "managed-skills", "docker-local-stands", "scripts", "gen_compose.py"),
      "--spec",
      "/tmp/spec.json",
      "--stdout",
    ]);
    expect(ops[0].note).toContain("ports bound to 127.0.0.1");
  });

  test("step 2: compose file validation", () => {
    const ops = composeUp(SID, { name: "stack", specPath: "/s", composePath: "/c.yaml" });
    expect(ops[1].args[0]).toBe("python3");
    expect(ops[1].args[1]).toContain("validate_compose.py");
    expect(ops[1].args[2]).toBe("/c.yaml");
  });

  test("step 3: run with a project name and argument order", () => {
    const ops = composeUp(SID, { name: "stack", specPath: "/s", composePath: "/c.yaml" });
    expect(ops[2].args).toEqual([
      "docker",
      "compose",
      "-p",
      "povodok-abcdefgh-stack",
      "-f",
      "/c.yaml",
      "up",
      "--detach",
    ]);
  });

  test("step 3 with build and selected services", () => {
    const ops = composeUp(SID, {
      name: "stack",
      specPath: "/s",
      composePath: "/c.yaml",
      build: true,
      services: ["web", "db"],
    });
    expect(ops[2].args.slice(-4)).toEqual(["--detach", "--build", "web", "db"]);
    expect(ops[2].args).toContain("--detach");
  });

  test("step 4: project status", () => {
    const ops = composeUp(SID, { name: "stack", specPath: "/s", composePath: "/c.yaml" });
    expect(ops[3].args).toEqual(["docker", "compose", "-p", "povodok-abcdefgh-stack", "ps"]);
  });

  test("composeDown without volumes", () => {
    const op = composeDown(SID, { name: "stack" });
    expect(op.destructive).toBe(true);
    expect(op.args).toEqual(["docker", "compose", "-p", "povodok-abcdefgh-stack", "down"]);
  });

  test("composeDown with volumes", () => {
    const op = composeDown(SID, { name: "stack", volumes: true });
    expect(op.args[op.args.length - 1]).toBe("--volumes");
  });

  test("composeDown of a foreign project uses the given project name and names the task", () => {
    const op = composeDown(SID, { project: "povodok-other-demo", task: "tear down the old stand" });
    expect(op.args).toEqual(["docker", "compose", "-p", "povodok-other-demo", "down"]);
    expect(op.note).toContain("tear down the old stand");
    expect(op.note).toContain("povodok-other-demo");
  });

  test("composeDown of a foreign project without a task keeps the plain command", () => {
    const op = composeDown(SID, { project: "povodok-other-demo" });
    expect(op.args).toEqual(["docker", "compose", "-p", "povodok-other-demo", "down"]);
    expect(op.note).toBeUndefined();
  });
});

describe("docker: parsePs", () => {
  const SEP = "\t";

  test("row with a session label", () => {
    const rows: PsRow[] = parsePs(
      `abcdefgh-app${SEP}alpine${SEP}Up 2 min${SEP}127.0.0.1:8080->80/tcp${SEP}povodok.session=${SID},other=1`
    );
    expect(rows.length).toBe(1);
    expect(rows[0]).toEqual({
      names: "abcdefgh-app",
      image: "alpine",
      status: "Up 2 min",
      ports: "127.0.0.1:8080->80/tcp",
      session: SID,
      user: false,
    });
  });

  test("row without a label - a user container", () => {
    const rows = parsePs(`other-server${SEP}game${SEP}Up${SEP}${SEP}`);
    expect(rows[0].session).toBeNull();
    expect(rows[0].user).toBe(true);
  });

  test("a labeled container is never a user container in parsePs", () => {
    const rows = parsePs(`other-app${SEP}st${SEP}Up${SEP}${SEP}povodok.session=${SID}`);
    expect(rows[0].user).toBe(false);
    expect(rows[0].session).toBe(SID);
  });

  test("multiple rows and empty rows are skipped", () => {
    const rows = parsePs(
      `a${SEP}i${SEP}s${SEP}p${SEP}povodok.session=x\n\nb${SEP}i${SEP}s${SEP}p${SEP}\n`
    );
    expect(rows.length).toBe(2);
    expect(rows[0].session).toBe("x");
    expect(rows[1].session).toBeNull();
  });

  test("a truncated row does not throw", () => {
    const rows = parsePs("only-name");
    expect(rows[0].names).toBe("only-name");
    expect(rows[0].image).toBe("");
    expect(rows[0].session).toBeNull();
    expect(rows[0].user).toBe(true);
  });

  test("empty input gives an empty list", () => {
    expect(parsePs("")).toEqual([]);
    expect(parsePs("\n\n")).toEqual([]);
  });
});

describe("docker: wait helpers", () => {
  test("inspectState asks for the JSON state document", () => {
    const op = inspectState("abcdefgh-app");
    expect(op.tool).toBe("docker");
    expect(op.destructive).toBe(false);
    expect(op.args).toEqual(["inspect", "--format", "{{json .State}}", "abcdefgh-app"]);
  });

  test("observedState reads running from .State.Running", () => {
    const json = '{"Status":"running","Running":true,"Health":{"Status":"starting"}}';
    expect(observedState(json, "running")).toBe("running");
    expect(observedState('{"Status":"exited","Running":false}', "running")).toBe("exited");
  });

  test("observedState reads exited from .State.Status", () => {
    expect(observedState('{"Status":"exited","Running":false}', "exited")).toBe("exited");
    expect(observedState('{"Status":"running","Running":true}', "exited")).toBe("running");
  });

  test("observedState reads healthy from .State.Health.Status", () => {
    const json = '{"Status":"running","Running":true,"Health":{"Status":"healthy"}}';
    expect(observedState(json, "healthy")).toBe("healthy");
    expect(observedState('{"Status":"running","Health":{"Status":"starting"}}', "healthy")).toBe("starting");
  });

  test("observedState without a healthcheck never reports healthy", () => {
    expect(observedState('{"Status":"running","Running":true}', "healthy")).toBe("none");
  });

  test("observedState on broken JSON gives an empty state", () => {
    expect(observedState("not json", "running" as WaitState)).toBe("");
  });

  test("composeLogs targets one service of the session project", () => {
    const op = composeLogs({ project: "povodok-abcdefgh-web", service: "web", tail: 10, since: "10m" });
    expect(op.tool).toBe("compose");
    expect(op.destructive).toBe(false);
    expect(op.args).toEqual(["docker", "compose", "-p", "povodok-abcdefgh-web", "logs", "--since", "10m", "--tail", "10", "web"]);
  });

  test("composeLogs without tail and since is a plain call", () => {
    expect(composeLogs({ project: "p", service: "db" }).args).toEqual(["docker", "compose", "-p", "p", "logs", "db"]);
  });
});

describe("docker: port helpers", () => {
  test("publishedPorts reads single mapped ports", () => {
    expect(publishedPorts("127.0.0.1:8080->80/tcp")).toEqual([8080]);
    expect(publishedPorts("0.0.0.0:5432->5432/tcp,:::5432->5432/tcp")).toEqual([5432, 5432]);
  });

  test("publishedPorts expands ranges", () => {
    expect(publishedPorts("127.0.0.1:30000-30002->30000-30002/tcp")).toEqual([30000, 30001, 30002]);
  });

  test("publishedPorts on an empty column gives nothing", () => {
    expect(publishedPorts("")).toEqual([]);
    expect(publishedPorts("host mail excluded")).toEqual([]);
  });

  test("freePort scans 30000-40000", () => {
    expect(freePort([])).toBe(30000);
    expect(freePort([30000, 30001])).toBe(30002);
    expect(freePort([39999])).toBe(30000);
  });

  test("freePort with the whole range taken gives -1", () => {
    const all: number[] = [];
    for (let p = 30000; p <= 40000; p++) all.push(p);
    expect(freePort(all)).toBe(-1);
  });

  test("labelSession reads the session label from a label column", () => {
    expect(labelSession(`povodok.session=${SID},other=1`)).toBe(SID);
    expect(labelSession("")).toBeNull();
    expect(labelSession("just=one")).toBeNull();
  });

  test("composeUpCheck asks for running containers of the project", () => {
    const op = composeUpCheck("povodok-abcdefgh-stack");
    expect(op.destructive).toBe(false);
    expect(op.args).toEqual([
      "ps",
      "--filter",
      "label=com.docker.compose.project=povodok-abcdefgh-stack",
      "--filter",
      "status=running",
      "--format",
      "{{.Names}}",
    ]);
  });

  test("cleanupList lists the session containers with their compose project", () => {
    const op = cleanupList(SID);
    expect(op.destructive).toBe(false);
    expect(op.args).toContain(`label=povodok.session=${SID}`);
    // docker ps hands `.Labels` over as a slice: `index` on it fails on every container since CLI 23.
    expect(op.args[op.args.length - 1]).toBe('{{.Names}}\t{{.Label "com.docker.compose.project"}}');
  });
});

describe("docker: compose log limits", () => {
  test("injects a logging block for every service", () => {
    const yaml = "services:\n  web:\n    image: alpine\n    ports:\n      - \"8080:80\"\n  db:\n    image: postgres\n";
    const out = injectComposeLogLimits(yaml);
    expect(out).toBe(
      "services:\n" +
      "  web:\n" +
      "    image: alpine\n" +
      "    ports:\n" +
      "      - \"8080:80\"\n" +
      "    logging:\n" +
      "      driver: json-file\n" +
      "      options:\n" +
      "        max-size: \"10m\"\n" +
      "        max-file: \"3\"\n" +
      "  db:\n" +
      "    image: postgres\n" +
      "    logging:\n" +
      "      driver: json-file\n" +
      "      options:\n" +
      "        max-size: \"10m\"\n" +
      "        max-file: \"3\"\n",
    );
  });

  test("a service that already declares logging is left alone", () => {
    const yaml = "services:\n  web:\n    image: alpine\n    logging:\n      driver: none\n";
    expect(injectComposeLogLimits(yaml)).toBe(yaml);
  });

  test("input without a services key is returned unchanged", () => {
    const yaml = "version: \"3\"\nvolumes:\n  data: {}\n";
    expect(injectComposeLogLimits(yaml)).toBe(yaml);
  });

  test("inline empty services are returned unchanged", () => {
    expect(injectComposeLogLimits("services: {}\n")).toBe("services: {}\n");
  });

  test("top-level keys after services stay outside the service blocks", () => {
    const yaml = "services:\n  web:\n    image: alpine\nvolumes:\n  data: {}\n";
    const out = injectComposeLogLimits(yaml);
    expect(out.endsWith("volumes:\n  data: {}\n")).toBe(true);
    expect(out).toContain("    logging:\n");
  });
});

describe("docker: dfList", () => {
  test("lists the session containers with their size", () => {
    const op = dfList(SID);
    expect(op.destructive).toBe(false);
    expect(op.args).toContain(`label=povodok.session=${SID}`);
    expect(op.args[op.args.length - 1]).toContain("{{.Size}}");
  });
});

