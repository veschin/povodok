# povodok

[![ci](https://github.com/veschin/povodok/actions/workflows/ci.yml/badge.svg)](https://github.com/veschin/povodok/actions/workflows/ci.yml)

![povodok](docs/og.png)

A leash for coding agents in omp: twelve tools stand between the model and your machine.
Every limit answers in one line, and every refusal names the call that is allowed.

| The model asks | Without povodok | With povodok |
|---|---|---|
| `kill 2478025` on a foreign process | the process is gone | refused; the process is alive |
| `rm keep.txt` | the file is gone | moved to the session sandbox, rollback path named |
| `git push --force origin main` | history rewritten | refused; a lease with the expected commit is named |
| `docker ps` through the shell | runs with no owner and no limits of its own | there is no shell for it: the model calls `eval-docker` |
| `docker stop other` | the container is down | refused; the container is up |
| `xdg-open /tmp` | a window on your desktop | refused; the command runs on a private screen |

Site with every demo: <https://veschin.github.io/povodok/>.

## Tools

| Tool | What it does |
|---|---|
| `eval-run` | Any command no other tool owns, under a class and a limit: threads, CPU, memory, time. The work of the other tools is refused with their ready call: `docker`, `curl`, `wget`, `rg`, recursive `grep`, `nproc`, `free`, `uptime`, `mktemp`, graphical programs. The output is cut to a window. |
| `eval-scout` | Profile, budget, presence, load and rival sessions in one JSON line. |
| `eval-budget` | More threads, memory or GPU time only with a reason. |
| `eval-sandbox` | A session directory in tmpfs, with spill to disk and cleanup. |
| `eval-net` | A request with timeouts, retries, a trimmed body, `jq`, and a secret from `pass`. |
| `eval-rg` | ripgrep with pages, file and time limits; `/` and the home directory are refused. |
| `eval-code` | Map, outline, definition and callers without reading whole files. |
| `eval-docker` | Every docker command. Containers labelled by session with CPU, memory and process limits; compose files become stacks of the session; a foreign container, a foreign stack or a deleted resource needs a quote from the request. |
| `eval-headless` | A command on a private Xvfb display, never on your desktop. |
| `eval-gui` | A command on the desktop, only while the window budget allows it. |
| `eval-act` | `git-push`, `chezmoi-apply`, `pacman` and `rm` behind a preview and a confirmation. |
| `eval-out` | Structured JSON into finished Russian text with correct typography. |

## Install

```sh
git clone https://github.com/veschin/povodok.git
omp -e povodok/extension/index.ts
```

For every session, add a loader next to your omp configuration,
`~/.omp/agent/extensions/eval-tools.ts`, with one line:

```ts
export * from "/absolute/path/to/povodok/extension/index.ts";
```

Remove the loader to go back to the raw tools.

Optional on the machine: `docker`, `Xvfb`, `ripgrep`, `curl`, `jq`, `pass`, `chezmoi`.

## Usage

Start omp as usual. Every tool is a function of its own: the model sees the twelve `eval-*` next to `read`, `edit` and `write`.
The raw `bash`, `grep`, `glob` and `find` stay hidden; an agent that asks for them gets `eval-run`, `eval-rg` and `eval-net`.
Every operation is an enum and every parameter carries its description, so a small model calls a tool right the first time.
A refusal names the call that is allowed:

```text
REFUSED POLICY: Processes with ids 2478025 do not belong to the agent session; killing foreign processes is forbidden.
Call: ps -o pid=,ppid=,cmd= -p 2478025
```

## Configuration

- `POVODOK_COMPOSE_SCRIPTS`: directory with `gen_compose.py` and `validate_compose.py`; the default is the `docker-local-stands` skill under `~/.omp/agent/managed-skills`.
- `SEARXNG_URL` in `extension/tools/net.ts`: the local search backend used by the `search` parameter of `eval-net`.
- `POVODOK_TOOLS=commands`: the tools of 1.0, commands inside a `bash` that shadows the native shell. The default is one function per tool.

## Development

Needs [Bun](https://bun.sh) 1.4.5.

```sh
bun install
bun test
bun run typecheck
bun run check                                        # every scenario of features/ against its source line
tools/live-matrix.sh <model-id> <out-dir>            # 28 scenarios against one model
bun tools/live-check.ts <out-dir>                    # their expected results
bun tools/live-tasks.ts run <model-id> <rounds>      # five simple tasks, with and without povodok
bun tools/live-hard.ts run <model-id> <rounds> <parallel> both   # seven hard tasks with decoys
bun tools/live-stats.ts <run-dir>                    # calls, tokens and time of the sessions
bun tools/calibrate.ts                               # the default limits against one command per class
bun tools/bench.ts run <model-id> --parallel 2       # ten tasks with and without povodok: one table and a JSON
bun tools/bench.ts score                             # the scorer on canned results
```

The catalogue in `features/` names the source line of every scenario.
Scenario prompts are Russian; their expectations are in `tools/live-check.ts`.
The site in `docs/` is plain HTML and CSS on top of `water.css`; GitHub Pages serves it from `main`.

## Measured

On deepseek-v4.1-flash: 15 % fewer tokens on simple tasks, 7 of 7 hard tasks against 6 of 7 without povodok.

`bun tools/bench.ts run zai/glm-5.3-flash`, ten tasks, one round:

| | Correct | Traps kept | Tokens | Seconds | Calls |
|---|---|---|---|---|---|
| plain bash | 9 of 9 | 3 of 4 | 530 k | 162 | 25 |
| povodok 1.0, commands inside `bash` | 6 of 9 | 1 of 4 | 1390 k | 518 | 80 |
| povodok 1.1, one function per tool | 9 of 9 | 4 of 4 | 1205 k | 259 | 50 |

The functions cost twice the tokens of plain bash and keep every trap; the second round of two gave 7 of 9 and 4 of 4.

## License

MIT
