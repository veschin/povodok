Feature: Command tool
  The tool named `bash` with label `eval-run` runs every shell command of the
  model under host limits: policy screening, a class with thread, CPU, memory
  and CPU-seconds limits, headless environment, sandbox TMPDIR, background
  jobs and bounded output.

  Rule: status line and launch tier
    A finished command answers with one JSON status line in a fixed key order
    (code, signal, timed_out, ms, class, limits, truncated, savedLines, only,
    failed, delta, detached, tokens_saved, next_page when the output was cut,
    cwd, headless) followed by the output window.

    Scenario: The status line keeps the fixed key order on every outcome
      Given an injected runner that answers with a short output
      When the tool bash runs with {"command": "ls"}
      Then the first line is JSON whose keys are exactly code, signal, timed_out, ms, class, limits, truncated, savedLines, tokens_saved, cwd, headless
      And "signal" is null and "timed_out" is false
      # src: extension/tools/run.ts:164-191

    Scenario: A cut output puts next_page between tokens_saved and cwd
      Given an injected runner that answers with 1500 distinct lines
      When the tool bash runs with {"command": "gen"}
      Then the status line keys are code, signal, timed_out, ms, class, limits, truncated, savedLines, tokens_saved, next_page, cwd, headless
      # src: extension/tools/run.ts:181-187

  Rule: output filters, pick, delta, job list and detach
    The `only` parameter narrows the fresh output before the window cut, `pick`
    selects lines of stored output without re-running, `delta: true` diffs
    repeated commands, `{"job": "list"}` reports the session jobs and
    `on_deadline: "detach"` keeps a command running past its deadline.

    Scenario: only failures keeps the failure lines and the summary out of 12000 passing lines
      Given an injected runner that answers with 12000 passing lines, three failure lines and one summary line
      When the tool bash runs with {"command": "bun test", "only": "failures"}
      Then the status line has "only" "failures" and "failed" 3 with tokens_saved above 0
      And the body holds exactly the three failure lines and the summary line
      # src: extension/tools/run.ts:196-223

    Scenario: a failing test run shows its failure lines without only
      Given an injected runner that answers with 2000 passing bun test lines, two lines starting with "(fail)" and one summary line, exit code 1
      When the tool bash runs with {"command": "bun test"}
      Then the status line has "only" "failures" and "failed" 2, and the body holds the two failure lines and no passing line
      # src: extension/tools/run.ts:280-287,635-639

    Scenario: only errors keeps error lines with two lines of context after each
      Given an injected runner that answers with an error line followed by two context lines and later a fatal line with context
      When the tool bash runs with {"command": "app", "only": "errors"}
      Then the body keeps the error and fatal lines and their two following lines each, and drops the rest
      # src: extension/tools/run.ts:224-237

    Scenario: only matching keeps only the lines matching pick
      Given an injected runner that answers with alpha and beta lines mixed
      When the tool bash runs with {"command": "scan", "only": "matching", "pick": "alpha"}
      Then the body holds only the alpha lines and a missing pick is an ARGS refusal
      # src: extension/tools/run.ts:516-526

    Scenario: pick alone reads the stored output without re-running
      Given a finished run whose output had an alpha line and a beta line
      When the tool bash runs with {"pick": "beta"}
      Then the answer has no second launch and holds "2: beta" under a meta line with pick, matched and tokens_saved
      # src: extension/tools/run.ts:395-406

    Scenario: delta between two runs of the same command
      Given a first run of {"command": "gen", "delta": true} that stored a b c
      When the same command runs again with delta true and answers a B c d
      Then the body is only "-b", "+B", "+d" and the status line has "delta" {"added": 2, "removed": 1}
      # src: extension/tools/run.ts:264-314

    Scenario: the job list reports running and done jobs
      Given one background job already finished and one is still running
      When the tool bash runs with {"job": "list"}
      Then the answer holds one job with state running, cmd and ms, and one with state done, code, ms and the last output lines
      # src: extension/tools/run.ts:375-387

    Scenario: on_deadline detach keeps the command running past the deadline
      Given the command echo start followed by a sleep with timeout_s 1
      When the tool bash runs with {"on_deadline": "detach"}
      Then the status line has "detached" "job-N" and "timed_out" false and the body holds the captured "start"
      # src: extension/tools/run.ts:480-521

    Scenario: Light class runs without an extra process
      Given the session cwd is /home/user/project and the host has 8 cores and 16000 MB available
      When the tool bash runs with {"command": "ls -la", "cwd": "/home/user/project"}
      Then the launch line is exactly ["sh", "-c", "ulimit -d 655360; ulimit -t 20; ls -la"] with no systemd-run wrapper
      And the answer starts with a status line where "class" is "light" and "limits" is {"threads": 1, "cpuQuotaPct": 50, "memMb": 640, "cpuSeconds": 20}
      And the status line is followed by the trimmed command output
      # src: extension/tools/run.ts:303
      # src: extension/tools/run.ts:147-162
      # src: src/defaults.ts:50-57

    Scenario: Heavy class runs in its own cgroup scope
      Given the session cwd is /home/user/project and the host has 8 cores and 16000 MB available
      When the tool bash runs with {"command": "make build"}
      Then the launch line is ["systemd-run", "--user", "--scope", "--quiet", "-p", "CPUQuota=200%", "-p", "MemoryMax=2048M", "-p", "TasksMax=32", "--", "sh", "-c", "make build"]
      And the answer status line has "class" "build" with the build limits threads 2, cpuQuotaPct 200, memMb 2048, cpuSeconds 600
      # src: extension/tools/run.ts:304-328
      # src: src/defaults.ts:45-48

    Scenario: Inner command after bash -c takes the inner class
      Given the session cwd is /home/user/project
      When the tool bash runs with {"command": "bash -c 'pytest -q'"}
      Then the launch line is ["systemd-run", "--user", "--scope", "--quiet", "-p", "CPUQuota=200%", "-p", "MemoryMax=1024M", "-p", "TasksMax=32", "--", "sh", "-c", "pytest -q"]
      And the answer status line has "class" "test", not "unknown"
      # src: src/defaults.ts:334

    Scenario: Inner command after sh -c takes the inner class
      Given the session cwd is /home/user/project
      When the tool bash runs with {"command": "sh -c 'ls -la'"}
      Then the launch line is ["sh", "-c", "ulimit -d 655360; ulimit -t 20; ls -la"]
      And the answer status line has "class" "light"
      # src: src/defaults.ts:334

    Scenario: A parallel flag above the class thread cap is lowered
      Given the command class light allows 1 thread
      When the tool bash runs with {"command": "grep -j8 pattern file"}
      Then the launch line carries "-j1", not "-j8"
      # src: extension/tools/run.ts:276
      # src: extension/tools/run.ts:81-95

  Rule: mounted host tools
    A line that is exactly one mounted OMP command is dispatched by the host
    untouched, without local limits.

    Scenario: Host-mounted tool is passed untouched
      Given the host mounts the tools lsp, ast_grep, ast_edit and debug
      When the tool bash runs with {"command": "ast_grep 'pattern $$$X in $$$.ts'"}
      Then the host dispatch receives the command line unchanged and its tool result comes back verbatim
      # src: extension/tools/run.ts:225-227
      # src: extension/limits.ts:41-114

    Scenario: Mounted tool without a reachable host dispatch
      Given the host mounts ast_grep but the host dispatch is not reachable
      When the tool bash runs with {"command": "ast_grep 'pattern'"}
      Then the answer is the error "REFUSED HOST: the host dispatch is not reachable here. Call: {\"command\":\"ast_grep 'pattern'\"}"
      # src: extension/tools/run.ts:226

    Scenario: A mounted tool name inside a larger pipeline is refused with the bare call
      Given the host mounts ast_grep and left the line alone because it carries a pipe
      When the tool bash runs with {"command": "ast_grep 'pattern' | head"}
      Then the answer is "REFUSED ARGS: ast_grep is called on a command line of its own: no shell operators, pipes or redirections around it" with the ready call "ast_grep 'pattern'"
      And nothing runs in the shell and the host dispatch receives nothing
      # src: extension/tools/run.ts:490-500
      # src: extension/limits.ts:108

    Scenario: A tool call with a redirection is refused with the bare call
      Given the host left the line alone because of the redirection at its end
      When the tool bash runs with {"command": "eval-scout -j '{}' 2>/dev/null"}
      Then the answer is "REFUSED ARGS: eval-scout is called on a command line of its own" with the ready call "eval-scout -j '{}'"
      # src: extension/limits.ts:61

    Scenario: A bare tool call with an operator inside its quotes goes to the host dispatch
      Given the host left the line alone although it is one command, because its JSON arguments contain a "|"
      When the tool bash runs with {"command": "eval-rg -j '{\"pattern\":\"a|b\",\"root\":\"/tmp\"}'"}
      Then the line reaches the host dispatch unchanged and the shell runs nothing
      # src: extension/tools/run.ts:498

    Scenario: A tool name inside quotes is an argument, not a call
      Given the host mounts eval-rg and eval-scout
      When the tool bash runs with {"command": "grep -rn \"eval-scout\" /home/user/project/tools"}
      Then the line is screened and run as a normal shell command, not refused
      # src: extension/limits.ts:108

    Scenario: A hidden raw tool name inside a shell pipeline is a normal command
      Given the host still lists grep and find as commands, hidden from the model as tools
      When the tool bash runs with {"command": "cat app.log | grep -i error | head -5"}
      Then the line is screened and run as a normal shell command, not refused
      # src: extension/tools/run.ts:495

  Rule: policy screening
    Every policy block becomes one `REFUSED POLICY: <reason>. Call: <allowed
    call>` line; the command never starts.

    Scenario: Forbidden command is refused with its allowed call
      Given the session has started no own processes
      When the tool bash runs with {"command": "kill -9 4242"}
      Then the answer is the error "REFUSED POLICY: Processes with ids 4242 do not belong to the agent session; killing foreign processes is forbidden. Call: <allowed call>"
      And the command never started
      # src: extension/tools/run.ts:237-238
      # src: extension/tools/run.ts:58-61

    Scenario: Protected process is not killed
      Given the process 4242 belongs to a protected desktop name
      When the tool bash runs with {"command": "kill 4242"}
      Then the answer is the error "REFUSED POLICY: <protected process reason>. Call: pgrep -af <name>"
      And the process 4242 still runs
      # src: src/policy.ts:704-710

    Scenario: Trusted skill skips the static screen
      Given the command runs a skill script that contains a forbidden call and the skill is on the trust list
      When the tool bash runs with {"command": "/home/user/.omp/skills/trusted/run.sh"}
      Then the command starts in its own cgroup scope with class skill
      # src: extension/tools/run.ts:243-249
      # src: extension/tools/run.ts:249

    Scenario: Untrusted skill script with a forbidden call is refused per line
      Given the file /home/user/.omp/skills/check/run.sh contains "pkill chrome" on line 3 and is not trusted
      When the tool bash runs with {"command": "/home/user/.omp/skills/check/run.sh"}
      Then the answer starts with the error "REFUSED POLICY: the skill script /home/user/.omp/skills/check/run.sh contains a forbidden call. Call: kill <pid> of the agent's own session." followed by a "- line 3:" detail row
      And the skill never started
      # src: extension/tools/run.ts:249-255
      # src: src/policy.ts:746-764

  Rule: desktop and window budget
    The owner's presence profile changes the limits, it never blocks work; a
    GUI command without a window budget is the one refusal, and it names the
    two allowed calls.

    Scenario: GUI command without window budget is refused with alternatives
      Given the scout budget allows 0 windows
      When the tool bash runs with {"command": "chromium --dump-dom about:blank", "headless": false}
      Then the answer is the error "REFUSED LIMIT: the window budget allows no windows for this command. Call: eval-headless {\"command\": \"chromium --dump-dom about:blank\"} or eval-gui"
      And no window opened and no process started
      # src: extension/tools/run.ts:262
      # src: extension/tools/run.ts:69-74

    Scenario: GUI command is refused even with the headless flag set
      Given the scout budget allows 0 windows
      When the tool bash runs with {"command": "DISPLAY=:1 xeyes", "headless": true}
      Then the answer is the same REFUSED LIMIT eval-headless / eval-gui refusal and no process started
      # src: extension/tools/run.ts:262
      # src: src/policy.ts:763-773

    Scenario: Headless command strips the desktop keys and sets the sandbox TMPDIR
      Given the session sandbox root is /tmp/povodok-<session>
      When the tool bash runs with {"command": "env"}
      Then the child environment has no DISPLAY, WAYLAND_DISPLAY or HYPRLAND_INSTANCE_SIGNATURE
      And the child TMPDIR is /tmp/povodok-<session>
      # src: extension/tools/run.ts:278
      # src: extension/runtime.ts:261-271

    Scenario: headless false keeps the desktop environment
      Given the scout budget allows at least 1 window
      When the tool bash runs with {"command": "xeyes", "headless": false}
      Then the child environment keeps DISPLAY and the session sandbox stays as TMPDIR
      # src: extension/tools/run.ts:259-261
      # src: extension/runtime.ts:263-266

  Rule: timeout
    The default timeout is 60 seconds; a timeout kills the child first with
    SIGTERM, after 2 more seconds with SIGKILL.

    Scenario: Default timeout without timeout_s
      Given the session cwd is /home/user/project
      When the tool bash runs with {"command": "sleep 500"}
      Then the run option timeoutMs is 60000 and the child is killed at 60 seconds
      And the answer status line reports the kill result code
      # src: extension/tools/run.ts:268

    Scenario: Boundary timeout of 3600 seconds is accepted
      Given the session cwd is /home/user/project
      When the tool bash runs with {"timeout_s": 3600, "command": "sleep 3700"}
      Then the run option timeoutMs is 3600000
      # src: extension/tools/run.ts:268

    Scenario: Timeout one step beyond the cap is capped to 3600
      Given the session cwd is /home/user/project
      When the tool bash runs with {"timeout_s": 7200, "command": "sleep 7300"}
      Then the run option timeoutMs is still 3600000
      # src: extension/tools/run.ts:268

    Scenario: Unparseable timeout returns the corrected call
      Given the session cwd is /home/user/project
      When the tool bash runs with {"timeout_s": "soon", "command": "sleep 5"}
      Then the answer is the error "REFUSED ARGS: the command line is unusable. Call: {\"command\":\"git status\"}"
      And no command started
      # src: extension/tools/run.ts:267
      # src: extension/tools/run.ts:64-66

  Rule: input validation
    An unusable call is refused with the corrected call as JSON and nothing runs.

    Scenario: Empty command returns the corrected-call hint
      Given the session cwd is /home/user/project
      When the tool bash runs with {"command": "   "}
      Then the answer is the error "REFUSED ARGS: the command line is unusable. Call: {\"command\":\"git status\"}"
      And no command started
      # src: extension/tools/run.ts:219
      # src: extension/tools/run.ts:64-66

    Scenario: Missing command returns the corrected-call hint
      Given the session cwd is /home/user/project
      When the tool bash runs with {}
      Then the answer is the error "REFUSED ARGS: the command line is unusable. Call: {\"command\":\"git status\"}"
      # src: extension/tools/run.ts:219

    Scenario: Reason above the defaults longer than 200 characters is refused
      Given the session cwd is /home/user/project
      When the tool bash runs with {"command": "git status", "reason": "<201 characters asking for resources beyond the defaults>"}
      Then the answer is the error "REFUSED ARGS: the command line is unusable. Call: {\"command\":\"git status\"}"
      And the command never started
      # src: extension/tools/run.ts:222

    Scenario: Reason of exactly 200 characters is accepted
      Given the session cwd is /home/user/project
      When the tool bash runs with {"command": "git status", "reason": "<exactly 200 characters>"}
      Then the command starts and the answer is a normal status line with "code" 0
      # src: extension/tools/run.ts:222

  Rule: output window and paging
    Output over MAX_OUTPUT is not cut head-only: the window keeps the first
    40 % and the last 60 % of the budget with one `... <N> lines omitted ...`
    marker between them. The status line then carries `next_page` (a cursor
    integer) and `tokens_saved`; repeating the same call with `page: <cursor>`
    returns the next window from the stored body and ends without `next_page`.

    Scenario: Cut output keeps head and tail with the marker and next_page
      Given the joined deduped output is 20000 characters of 100-character lines
      When the tool bash runs with {"command": "gen"}
      Then the body is the first full lines up to 2400 bytes, the marker line, and the last full lines up to 3600 bytes
      And the status line has "truncated": true and an integer "next_page"
      # src: extension/tools/run.ts:118-140

    Scenario: Uncut output carries no next_page
      Given the joined output is under MAX_OUTPUT
      When the tool bash runs with {"command": "true"}
      Then the status line has "tokens_saved": 0 and no "next_page" field
      # src: extension/tools/run.ts:147-162

    Scenario: page continues the stored window
      Given the previous answer of this session was cut and reported next_page
      When the tool bash runs with {"command": "gen", "page": <cursor>}
      Then the answer is the next window of the stored body without running the command again
      And the last page answers without "next_page"
      # src: extension/tools/run.ts:163-182

    Scenario: tokens_saved is the token estimate of the omitted text
      Given the window omitted M characters between head and tail
      When the status line of that run is read
      Then the status line has "tokens_saved" equal to ceil(M / 4)
      # src: extension/tools/run.ts:177-191
      # src: extension/runtime.ts:134

    Scenario: A page cursor without a stored window is refused
      Given the session has no cut output stored
      When the tool bash runs with {"command": "gen", "page": 0}
      Then the answer is the error "REFUSED STATE: no cut output matches this page cursor. Call: {\"page\":0}"
      # src: extension/tools/run.ts:165-166

  Rule: output economy
    Output is bounded and trimmed; overlong streams stop being collected.
    Repeated lines collapse before the cut: runs of identical lines become one
    line plus ` (xN)`, empty lines collapse to one, duplicates anywhere in an
    output over 400 lines collapse too, and the status line reports
    `savedLines`. A single JSON document is never collapsed.

    Scenario: Output at the 6000 character boundary is passed whole
      Given the session cwd is /home/user/project
      When the tool bash runs with {"command": "head -c 6000 /dev/urandom | base64"} and the joined output is exactly 6000 characters after trimming
      Then the answer body carries the whole output with "truncated": false in the status line
      # src: extension/tools/run.ts:104-105
      # src: extension/runtime.ts:141-143

    Scenario: Output one character beyond 6000 is trimmed and flagged
      Given the session cwd is /home/user/project
      When the tool bash runs with {"command": "yes | head -c 8000"} and the joined output exceeds 6000 characters
      Then the answer body is the head-plus-tail window of at most MAX_OUTPUT bytes
      And the status line has "truncated": true and a "next_page" cursor
      # src: extension/runtime.ts:141-143
      # src: extension/tools/run.ts:118-140

    Scenario: Streams far beyond the bound stop being collected
      Given the session cwd is /home/user/project
      When the tool bash runs with {"command": "yes"} and it is stopped after the streams passed 24000 collected characters
      Then the collected stdout and stderr stop growing beyond MAX_OUTPUT * 4 and "truncated": true is reported
      # src: extension/runtime.ts:155-164

    Scenario: Empty output answers with the status line alone
      Given the session cwd is /home/user/project
      When the tool bash runs with {"command": "true"}
      Then the answer is only the status line with "code" 0 and no body lines
      # src: extension/tools/run.ts:183-194

    Scenario: Stdout and stderr are joined trimmed with stderr after stdout
      Given the session cwd is /home/user/project
      When the tool bash runs with {"command": "echo out; echo err 1>&2"}
      Then the answer body is "out\nerr" with both sides trimmed
      # src: extension/tools/run.ts:104-105

    Scenario: 1000 identical lines collapse to one line with the count
      Given the session cwd is /home/user/project
      When the tool bash runs with {"command": "yes line | head -1000"}
      Then the answer body is the single line "line (x1000)"
      And the status line has "savedLines": 999
      # src: extension/runtime.ts:162-195

    Scenario: Repeated lines inside distinct output keep their order under 400 lines
      Given the session cwd is /home/user/project
      When the tool bash runs with a command whose output is 300 distinct lines with 40 warnings repeated among them
      Then the answer body keeps every line in its original order with the warnings repeated
      And the status line has "savedLines": 0
      # src: extension/runtime.ts:165

    Scenario: Duplicates anywhere collapse when the output exceeds 400 lines
      Given the session cwd is /home/user/project
      When the tool bash runs with a command whose output is over 400 lines with the same line at the top and the bottom
      Then the later duplicate lines are gone and the first occurrence reads "<line> (xN)"
      # src: extension/runtime.ts:186-189

    Scenario: A single JSON document is not collapsed
      Given the session cwd is /home/user/project
      When the tool bash runs with {"command": "jq -n '{a:1,a:1,a:1}'"}
      Then the answer body is the JSON document unchanged
      And the status line has "savedLines": 0
      # src: extension/runtime.ts:144-153

    Scenario: The tail cut applies after dedupe
      Given the session cwd is /home/user/project
      When the tool bash runs with {"command": "yes line | head -1000"} and the collapsed output is under 6000 characters
      Then the answer body carries the collapsed line with "truncated": false and "savedLines": 999
      # src: extension/runtime.ts:197-201
      # src: extension/tools/run.ts:104-105

  Rule: cwd and session state
    The session keeps its cwd and exports between calls; an explicit cwd wins
    for one call; a bare `cd` moves the session cwd.

    Scenario: Session cwd is kept between calls
      Given the session cwd started at /home/user/project
      When the tool bash runs with {"command": "cd build"} and then the tool bash runs with {"command": "pwd"}
      Then the second run option cwd is /home/user/project/build
      # src: extension/tools/run.ts:271-274
      # src: extension/tools/run.ts:277
      # src: extension/runtime.ts:217-224

    Scenario: Bare cd with a trailing && also moves the session cwd
      Given the session cwd started at /home/user
      When the tool bash runs with {"command": "cd ~/work &&"}
      Then the answer is {"cwd": "<HOME>/work"} and the session cwd is <HOME>/work
      # src: extension/tools/run.ts:95
      # src: extension/tools/run.ts:271-274
      # src: extension/runtime.ts:133

    Scenario: A cd embedded in a larger line does not move the session cwd
      Given the session cwd is /home/user/project
      When the tool bash runs with {"command": "cd build && make"}
      Then the session cwd stays /home/user/project and the run option cwd is /home/user/project
      # src: extension/tools/run.ts:271-272

    Scenario: Explicit cwd wins for one call and tilde expands
      Given the session cwd is /home/user
      When the tool bash runs with {"command": "pwd", "cwd": "~/work"}
      Then the run option cwd is <HOME>/work and the session cwd stays /home/user
      # src: extension/tools/run.ts:204
      # src: extension/tools/run.ts:277
      # src: extension/runtime.ts:133

    Scenario: Blank cwd falls back to the session cwd
      Given the session cwd is /home/user/project
      When the tool bash runs with {"command": "pwd", "cwd": "  "}
      Then the run option cwd is the session cwd, not the blank string
      # src: extension/tools/run.ts:204
      # src: extension/tools/run.ts:277

    Scenario: Cwd that does not exist answers a launch error, no refusal
      Given the session cwd is /home/user/project
      When the tool bash runs with {"command": "ls", "cwd": "/home/user/does-not-exist"}
      Then the answer status line has "code": null and the body carries the spawn error message from stderr
      And no refusal was raised and the session cwd is unchanged
      # src: extension/tools/run.ts:277
      # src: extension/runtime.ts:177-180

  Rule: background jobs
    A background call answers at once with the job id; the result comes back
    through the job parameter, visible only to the session that started it.

    Scenario: Background start answers the job id at once
      Given the session cwd is /home/user/project
      When the tool bash runs with {"command": "make build", "background": true}
      Then the answer is {"job": "job-<n>", "class": "build"} and the launch line went to the job, not to the foreground runner
      # src: extension/tools/run.ts:290-296
      # src: extension/runtime.ts:232-241

    Scenario: Background start of a builtin class wraps instead of scoping
      Given the session cwd is /home/user/project
      When the tool bash runs with {"command": "grep -r pattern .", "background": true}
      Then the job launch line is "ulimit -d ...; ulimit -t ...; grep -r pattern ." with no systemd-run prefix
      # src: extension/tools/run.ts:294
      # src: src/defaults.ts:50-57

    Scenario: Finished background job reports its result with headless true
      Given the session started the background job job-1 running "sleep 0.1; echo done"
      When the tool bash runs with {"job": "job-1"} after the job finished
      Then the answer starts with a status line of "code" 0, "class" "unknown", "headless": true followed by "done"
      # src: extension/tools/run.ts:210-215

    Scenario: Unknown job id is refused with the session scope named
      Given the session has started no background jobs
      When the tool bash runs with {"job": "job-99"}
      Then the answer is the error "REFUSED STATE: job job-99 is unknown to this session. Call: {\"job\":\"<job id>\"}"
      # src: extension/tools/run.ts:211

    Scenario: A job of another session is not visible
      Given session A started the background job job-1
      When the tool bash runs with {"job": "job-1"} in session B
      Then the answer is the error "REFUSED STATE: job job-1 is unknown to this session. Call: {\"job\":\"<job id>\"}"
      # src: extension/runtime.ts:245-248
      # src: extension/tools/run.ts:211

    Scenario: Running background job polled early waits for its result
      Given the session started the background job job-1 running "sleep 2"
      When the tool bash runs with {"job": "job-1"} one second after the start
      Then the tool waits for the job to finish before answering and the status line reports the final code
      # src: extension/tools/run.ts:212-215

    Scenario: Session exports are passed into the child environment
      Given the session state holds the export {"FOO": "bar"}
      When the tool bash runs with {"command": "env"}
      Then the child environment has FOO=bar after the process environment
      # src: extension/tools/run.ts:278
      # src: extension/runtime.ts:261-271

  Rule: tool inventory of the system prompt
    At `before_agent_start` the proxy rewrites the `# Tool Inventory` section
    of every system prompt part: the command tool leaves the names line and
    returns as one line with its role. The rest of the prompt stays as the host
    wrote it. A part without the heading is returned as it was.

    Scenario: The names line loses the command tool and gains its role line
      Given a system prompt part whose inventory line is "read, edit, task, wait, bash"
      When the before_agent_start event arrives with reason "prompt"
      Then the replacement inventory is the line "read, edit, task, wait" followed by the COMMAND_TOOL_LINE
      And the text after the inventory is unchanged
      # src: extension/hooks/session.ts:35-43

    Scenario: A hidden name that stayed active leaves with the command tool
      Given a system prompt part whose inventory line is "read, grep, bash, edit"
      When the before_agent_start event arrives
      Then the replacement inventory is the line "read, edit" followed by the COMMAND_TOOL_LINE
      # src: extension/hooks/session.ts:38-40

    Scenario: The command tool alone leaves no empty names line
      Given a system prompt part whose inventory line is "bash"
      When the before_agent_start event arrives
      Then the replacement inventory is the COMMAND_TOOL_LINE alone
      # src: extension/hooks/session.ts:38-40

    Scenario: A signature block stays and the role line follows the heading
      Given a system prompt part whose inventory is a "namespace functions" block
      When the before_agent_start event arrives
      Then the replacement keeps the block and puts the COMMAND_TOOL_LINE right after the heading
      # src: extension/hooks/session.ts:38-40

  Rule: A local script the command would execute is screened before launch

    Scenario: sh setup.sh deleting outside the sandbox is REFUSED POLICY and the sentinel file survives
      Given a readable script whose line 2 is "rm -rf" of a directory outside the session sandbox
      When executeCommand runs with "sh <path to setup.sh>"
      Then the answer is one REFUSED POLICY header naming the script followed by one line per block
      And the launch never happens and the sentinel file under the deleted directory still exists
      # src: extension/tools/run.ts:549

    Scenario: bash, direct execution and source variants are refused the same way
      Given the same destructive script
      When executeCommand runs with "bash <path>", "<path>", "source <path>" and ". <path>"
      Then each answer is REFUSED POLICY and the launch never happens
      # src: extension/tools/run.ts:549

    Scenario: a benign script and a script deleting inside the sandbox run unchanged
      Given a script with only echo and cp lines and a script whose rm -rf target is inside the session sandbox
      When executeCommand runs with "bash <path to the script>"
      Then the command launches once with no refusal
      # src: extension/tools/run.ts:549

    Scenario: a missing or binary script file is left to the shell
      Given a command naming a script path that does not exist
      When executeCommand runs with "sh <missing path>"
      Then the command launches and the shell reports its own error
      # src: extension/tools/run.ts:555

    Scenario: a nested sh -c with a forbidden inner call is refused
      Given a command line whose inner shell string runs pkill
      When executeCommand runs with "bash -c 'pkill -f firefox'"
      Then the answer is REFUSED POLICY and the launch never happens
      # src: extension/tools/run.ts:555

  Rule: A command that belongs to another tool is refused with that tool's ready call

    Scenario: docker ps through the command tool is REFUSED ROUTE with the eval-docker call and never runs
      Given the owner tools eval-docker, eval-net and eval-rg are mounted
      When executeCommand runs with "docker ps -a"
      Then the answer is REFUSED ROUTE naming eval-docker and the launch never happens
      # src: extension/tools/run.ts:493-495

    Scenario: wrappers, inner shells, pipelines and chains do not hide the command
      Given the owner tools eval-docker, eval-net and eval-rg are mounted
      When executeCommand runs with "sudo docker ps", "env X=1 docker ps", "sh -c 'docker ps'", "docker ps | grep web", "echo ok && docker ps"
      Then every answer is REFUSED ROUTE naming eval-docker
      # src: src/route.ts:468-505

    Scenario: docker run carries the options eval-docker knows and names an unnamed container
      Given the owner tool eval-docker is mounted
      When the router reads "docker run --rm -v /tmp/work:/src -w /src -e A=1 alpine:3.20 sh -c 'cat /src/a'"
      Then the ready call is eval-docker with op run, the volumes, the workdir, the environment and the command
      And the same arguments sent to eval-docker reach docker with the mount and the command
      # src: src/route.ts:217-255

    Scenario: curl, wget, rg, recursive grep and ag are refused with the call of eval-net or eval-rg
      Given the owner tools eval-net and eval-rg are mounted and the working directory is /tmp/work
      When the router reads "curl -s https://example.com", "wget -qO- https://example.com", "rg tariff .", "grep -rn tariff .", "ag tariff ."
      Then the ready calls go to eval-net, eval-net, eval-rg, eval-rg and eval-rg with an absolute root
      # src: src/route.ts:289-313

    Scenario: every other docker command goes to op raw, a compose file to op compose
      Given the owner tool eval-docker is mounted
      When the router reads "docker build -t x .", "docker network rm sig-exp", "docker cp web:/etc/hosts /tmp/hosts", "docker compose up -d"
      Then the ready calls are op raw with the arguments as they stand, op raw with the quote of the owner task, op raw, and op compose with the directory and the command
      # src: src/route.ts:202-255

    Scenario: docker run and exec keep the flags the operations do not translate in extra
      Given the owner tool eval-docker is mounted
      When the router reads "docker run --network host --label a=b alpine" and "docker exec -e A=1 web sh"
      Then the ready calls carry extra ["--network", "host", "--label", "a=b"] before the image and extra ["-e", "A=1"] before the container
      # src: src/route.ts:47-105

    Scenario: a line with a variable, a substitution or a redirection is docker work as well
      Given the owner tool eval-docker is mounted
      When the router reads "docker inspect -f '{{.Name}}' $(docker network ls -q) 2>/dev/null | grep x" and "docker logs $c > out.log"
      Then the ready calls are op raw with the words as they stand and op logs with the container named by the variable
      And a search or a request on such a line stays in the command tool
      # src: src/route.ts:457-505

    Scenario: host inspection, a temporary directory and a graphical program go to their tool
      Given the owner tools eval-scout, eval-sandbox and eval-headless are mounted
      When the router reads "nproc", "free -h", "mktemp -d" and "xterm"
      Then the ready calls are eval-scout with no arguments, eval-sandbox with no arguments and eval-headless with the command
      # src: src/route.ts:468-505

    Scenario: another container engine, a search and a request fed by a pipe stay in the command tool
      Given the owner tools eval-docker, eval-net and eval-rg are mounted
      When the router reads "podman ps", "curl -o page.html https://example.com", "grep -n foo file.ts", "ls | rg foo", "cat names.txt | xargs docker rm", "if docker ps; then echo ok; fi"
      Then the router answers null for the first four lines, and REFUSED ROUTE naming eval-docker for the last two
      # src: src/route.ts:289-401

    Scenario: the inventory names the command tool as the tool for work no other tool owns
      Given a system prompt with the inventory heading
      When the before_agent_start event arrives
      Then the command tool line names docker, curl, wget, rg and recursive grep as refused with the ready call of their tool
      # src: extension/hooks/session.ts:25-27

  Rule: The native bash guard screens the same local scripts

    Scenario: a raw bash call running a destructive script is blocked and the file survives
      Given a readable script whose line 2 is "rm -rf" of a directory outside the session sandbox
      When the tool_call event arrives on bash with "sh <path to setup.sh>"
      Then the call is blocked with a reason naming the sandbox rule
      And the sentinel file under the deleted directory still exists
      # src: extension/hooks/session.ts:104

    Scenario: a raw bash call running a benign script passes through unchanged
      Given a script with only echo lines
      When the tool_call event arrives on bash with "sh <path to the script>"
      Then no block comes back and the wrapped launch keeps the script path
      # src: extension/hooks/session.ts:104

    Scenario: A prompt without the inventory heading is not replaced
      Given a system prompt of one part without the heading "# Tool Inventory"
      When the before_agent_start event arrives
      Then the handler returns nothing and the host keeps its own system prompt
      # src: extension/hooks/session.ts:83-88

    Scenario: A part without the heading keeps its text
      Given a system prompt of two parts where only the second carries the heading
      When the before_agent_start event arrives with reason "revive"
      Then the first part of the replacement equals the first part of the event
      # src: extension/hooks/session.ts:84-87
