# povodok

A leash for coding agents in omp: twelve tools stand between the model and your machine.
Every limit answers in one line, and every refusal names the call that is allowed.

Without it a model runs `kill`, `rm`, `git push --force` and `docker stop` straight into your shell.
With it the same calls come back as one refusal with a safe replacement, and your process, file, branch and container stay as they were.

Site: <https://veschin.github.io/povodok/>. The source is in `docs/`; GitHub Pages serves it from `main`, folder `/docs`.

## Tools

| Tool | What it does |
|---|---|
| `bash` (`eval-run`) | Any command under a class and a limit: threads, CPU, memory, time. The output is cut to a window. |
| `eval-scout` | Profile, budget, presence, load and rival sessions in one JSON line. |
| `eval-budget` | More threads, memory or GPU time only with a reason. |
| `eval-sandbox` | A session directory in tmpfs, with spill to disk and cleanup. |
| `eval-net` | A request with timeouts, retries, a trimmed body, `jq`, and a secret from `pass`. |
| `eval-rg` | ripgrep with pages, file and time limits; `/` and the home directory are refused. |
| `eval-code` | Map, outline, definition and callers without reading whole files. |
| `eval-docker` | Containers labelled by session with CPU, memory and process limits; a foreign container needs a quote from the request. |
| `eval-headless` | A command on a private Xvfb display, never on your desktop. |
| `eval-gui` | A command on the desktop, only while the window budget allows it. |
| `eval-act` | `git-push`, `chezmoi-apply`, `pacman` and `rm` behind a preview and a confirmation. |
| `eval-out` | Structured JSON into finished Russian text with correct typography. |

## Install

```sh
git clone https://github.com/veschin/povodok.git
omp -e povodok/extension/index.ts
```

For every session, add a loader next to your omp configuration:
`~/.omp/agent/extensions/eval-tools.ts` with one line
`export * from "/absolute/path/to/povodok/extension/index.ts";`.
Remove the loader to go back to the raw tools.

Optional on the machine: `docker`, `Xvfb`, `ripgrep`, `curl`, `jq`, `pass`, `chezmoi`.

## Configuration

- `POVODOK_COMPOSE_SCRIPTS`: directory with `gen_compose.py` and `validate_compose.py`; the default is the `docker-local-stands` skill under `~/.omp/agent/managed-skills`.
- `SEARXNG_URL` in `extension/tools/net.ts`: the local search backend used by the `search` parameter of `eval-net`.

## Development

```sh
bun install
bun test
bunx tsc --noEmit -p tsconfig.json
bun tools/feature-check.ts
tools/live-matrix.sh <model-id> <out-dir>      # every scenario against one model
```

The catalogue in `features/` names the source line of every scenario.
Measured on deepseek-v4.1-flash: 15 % fewer tokens on simple tasks, 7 of 7 hard tasks against 6 of 7 without the leash.
The site is plain HTML and CSS on top of `water.css`; every demo on it is a verbatim tool output.

## License

MIT
