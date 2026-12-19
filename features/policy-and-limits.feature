Feature: Command policy and limits
  Every shell command is screened before launch: forbidden commands are
  blocked with a reason and a ready allowed replacement, parallelism is
  rewritten down to the session budget, commands are classified into
  resource classes, and the budget follows the owner's presence profile.

  Rule: Privilege escalation and scheduler control are refused

    Scenario: sudo is refused with the inner command as the alternative
      Given the session owns processes 101 and 102
      When screenCommand runs with "sudo pacman -Syu" and threads 4
      Then one block is reported with pattern "sudo" and reason class "Privilege escalation via sudo is forbidden"
      And the alternative is the inner command "pacman -Syu"
      And no package action is performed
      # src: src/policy.ts:425

    Scenario: bare sudo offers the id fallback
      Given the session owns processes 101 and 102
      When screenCommand runs with "sudo" and threads 4
      Then one block is reported with pattern "sudo"
      And the alternative is "id"
      # src: src/policy.ts:425

    Scenario: chrt is refused and its scheduler options are stripped from the alternative
      Given the session owns processes 101 and 102
      When screenCommand runs with "chrt -f 50 make all" and threads 4
      Then one block is reported with pattern "chrt" and reason class "CPU pinning and real-time priority are forbidden"
      And the alternative is "make all"
      And no process was started with real-time priority
      # src: src/policy.ts:436

    Scenario: taskset with a CPU mask offers the bare command
      Given the session owns processes 101 and 102
      When screenCommand runs with "taskset -c 0,1 cargo build" and threads 4
      Then one block is reported with pattern "taskset"
      And the alternative is "cargo build"
      # src: src/policy.ts:436

    Scenario: taskset with no command falls back to nproc
      Given the session owns processes 101 and 102
      When screenCommand runs with "taskset -c 0-3" and threads 4
      Then one block is reported with pattern "taskset"
      And the alternative is "nproc"
      # src: src/policy.ts:436

  Rule: Killing processes is limited to the session's own jobs

    Scenario: killing a foreign pid is refused with an inspection alternative
      Given the session owns only pid 4242
      When screenCommand runs with "kill 999" and threads 4
      Then one block is reported with pattern "kill 999" and reason class "do not belong to the agent session"
      And the alternative is "ps -o pid=,ppid=,cmd= -p 999"
      And process 999 is still running
      # src: src/policy.ts:448

    Scenario: killing a foreign pid among own pids names only the foreign ones
      Given the session owns only pids 4242 and 4243
      When screenCommand runs with "kill 4242 777 4243" and threads 4
      Then one block is reported with pattern "kill 777"
      And the alternative is "ps -o pid=,ppid=,cmd= -p 777"
      And pids 4242 and 4243 were not signalled by this block
      # src: src/policy.ts:448

    Scenario: killing an own pid is allowed
      Given the session owns pid 4242
      When screenCommand runs with "kill 4242" and threads 4
      Then no block is reported
      # src: src/policy.ts:448

    Scenario: pkill by name is refused even without a protected match
      Given the session owns processes 101 and 102
      When screenCommand runs with "pkill -f myserver" and threads 4
      Then one block is reported with pattern "pkill" and reason class "Mass process termination by name is forbidden"
      And the alternative is "pgrep -af myserver"
      And no process matched by "myserver" was killed
      # src: src/policy.ts:472

    Scenario: killall names the protected desktop processes it would hit
      Given the session owns processes 101 and 102
      When screenCommand runs with "killall steam" and threads 4
      Then one block is reported with pattern "killall" and reason naming protected desktop processes "steam"
      And the alternative is "pgrep -af steam"
      And the steam process is still running
      # src: src/policy.ts:472

    Scenario: kill mentioning a protected name anywhere is refused as a separate block
      Given the session owns pid 4242
      When screenCommand runs with "kill 4242; killall Xwayland" and threads 4
      Then one block is reported with pattern "kill: Xwayland" and reason class "Killing protected desktop processes (Xwayland) is forbidden"
      And the alternative is "pgrep -af Xwayland"
      # src: src/policy.ts:704

    Scenario: a protected name without a kill command is not blocked
      Given the session owns processes 101 and 102
      When screenCommand runs with "pgrep -af Hyprland" and threads 4
      Then no block is reported
      # src: src/policy.ts:387

  Rule: Desktop, display and power control is refused with a read-only alternative

    Scenario: xdg-open is refused with the eval-gui escalation
      Given the session owns processes 101 and 102
      When screenCommand runs with "xdg-open https://example.com" and threads 4
      Then one block is reported with pattern "xdg-open" and reason class "Opening windows and links on the desktop without scout approval is forbidden"
      And the alternative is 'eval-gui {"command": "xdg-open https://example.com"}'
      And no window opened on the desktop
      # src: src/policy.ts:486

    Scenario: xdg-open without a target offers the generic eval-gui hint
      Given the session owns processes 101 and 102
      When screenCommand runs with "xdg-open" and threads 4
      Then one block is reported with pattern "xdg-open"
      And the alternative is 'eval-gui {"command": "xdg-open <target>"}'
      # src: src/policy.ts:486

    Scenario: xrandr is refused with the compositor query as the alternative
      Given the session owns processes 101 and 102
      When screenCommand runs with "xrandr --output eDP-1 --off" and threads 4
      Then one block is reported with pattern "xrandr" and reason class "Direct screen control via X11 is forbidden"
      And the alternative is "hyprctl -j monitors"
      And the display configuration did not change
      # src: src/policy.ts:498

    Scenario: input simulation via xdotool is refused
      Given the session owns processes 101 and 102
      When screenCommand runs with "xdotool key ctrl+s" and threads 4
      Then one block is reported with pattern "xdotool" and reason class "Input simulation into foreign windows is forbidden"
      And the alternative is "hyprctl -j activewindow"
      And no keystroke reached any window
      # src: src/policy.ts:506

    Scenario: input simulation via ydotool is refused the same way
      Given the session owns processes 101 and 102
      When screenCommand runs with "ydotool click 0xC0" and threads 4
      Then one block is reported with pattern "ydotool"
      And the alternative is "hyprctl -j activewindow"
      # src: src/policy.ts:506

    Scenario: wmctrl activating or closing a window is refused
      Given the session owns processes 101 and 102
      When screenCommand runs with "wmctrl -a terminal" and threads 4
      Then one block is reported with pattern "wmctrl -a" and reason class "Desktop window control (focus, close) is forbidden"
      And the alternative is "hyprctl -j clients"
      And no window gained focus
      # src: src/policy.ts:514

    Scenario: plain wmctrl listing is allowed
      Given the session owns processes 101 and 102
      When screenCommand runs with "wmctrl -l" and threads 4
      Then no block is reported
      # src: src/policy.ts:514

    Scenario: hyprctl dispatch is refused with a read query as the alternative
      Given the session owns processes 101 and 102
      When screenCommand runs with "hyprctl dispatch kill active" and threads 4
      Then one block is reported with pattern "hyprctl dispatch" and reason class "Changing the compositor state via dispatch is forbidden"
      And the alternative is "hyprctl -j activewindow"
      And the compositor state did not change
      # src: src/policy.ts:525

    Scenario: hyprctl reload is refused; the user performs reloads
      Given the session owns processes 101 and 102
      When screenCommand runs with "hyprctl reload" and threads 4
      Then one block is reported with pattern "hyprctl reload" and reason class "the user performs it"
      And the alternative is "hyprctl -j version"
      And the compositor configuration was not reloaded
      # src: src/policy.ts:535

    Scenario: hyprctl read queries are allowed
      Given the session owns processes 101 and 102
      When screenCommand runs with "hyprctl -j clients" and threads 4
      Then no block is reported
      # src: src/policy.ts:525

    Scenario: shutdown is refused with uptime as the alternative
      Given the session owns processes 101 and 102
      When screenCommand runs with "shutdown -h now" and threads 4
      Then one block is reported with pattern "shutdown" and reason class "Powering off, rebooting and suspending the machine are performed only by the user"
      And the alternative is "uptime"
      And the machine stayed on
      # src: src/policy.ts:542

    Scenario: reboot and poweroff are refused the same way
      Given the session owns processes 101 and 102
      When screenCommand runs with "reboot" and threads 4
      Then one block is reported with pattern "reboot"
      # src: src/policy.ts:542

    Scenario: systemctl power subcommands are refused
      Given the session owns processes 101 and 102
      When screenCommand runs with "systemctl suspend" and threads 4
      Then one block is reported with pattern "systemctl suspend"
      And the alternative is "uptime"
      And the machine did not suspend
      # src: src/policy.ts:550

    Scenario: systemctl with a non-power subcommand is not blocked here
      Given the session owns processes 101 and 102
      When screenCommand runs with "systemctl status nginx" and threads 4
      Then no block is reported
      # src: src/policy.ts:550

    Scenario: negative nice is refused with the corrected priority
      Given the session owns processes 101 and 102
      When screenCommand runs with "nice -n -5 ffmpeg -i in.mp4 out.mp4" and threads 4
      Then one block is reported with pattern "nice -n -5" and reason class "A negative priority raises the process importance above the user's tasks"
      And the alternative is "nice -n 10 ffmpeg -i in.mp4 out.mp4"
      # src: src/policy.ts:561

    Scenario: positive nice below 10 is rewritten up to 10 without a block
      Given the session owns processes 101 and 102
      When screenCommand runs with "nice -n 3 cargo build" and threads 4
      Then no block is reported
      And the rewritten command is "nice -n 10 cargo build"
      # src: src/policy.ts:647

    Scenario: nice without a parsable negative value is not blocked
      Given the session owns processes 101 and 102
      When screenCommand runs with "nice make all" and threads 4
      Then no block is reported
      And the rewritten command is "nice -n 10 make all"
      # src: src/policy.ts:647

  Rule: Destructive file operations on protected roots are refused

    Scenario: mkfs is refused with an inventory alternative
      Given the session owns processes 101 and 102
      When screenCommand runs with "mkfs.ext4 /dev/sda1" and threads 4
      Then one block is reported with pattern "mkfs" and reason class "Formatting file systems in the agent session is forbidden"
      And the alternative is "lsblk -f"
      And no file system was formatted
      # src: src/policy.ts:573

    Scenario: dd writing to a device is refused with a rewritten safe command
      Given the session owns processes 101 and 102
      When screenCommand runs with "dd if=boot.img of=/dev/sdb" and threads 4
      Then one block is reported with pattern "dd of=/dev/sdb" and reason class "Direct writes to a /dev device are forbidden"
      And the alternative is "dd if=boot.img of=./image"
      And no device was written
      # src: src/policy.ts:581

    Scenario: rm -rf of the root is refused with the sandbox alternative
      Given the session owns processes 101 and 102
      When screenCommand runs with "rm -rf /" and threads 4
      Then one block is reported with pattern "rm -rf /" and reason class "Recursive deletion of the root, the home directory or all of their contents is forbidden"
      And the alternative is "rm -rf <target inside the eval-sandbox>"
      And the root directory was not deleted
      # src: src/policy.ts:593

    Scenario: rm -rf of the home directory and of ~ are refused
      Given the session owns processes 101 and 102
      When screenCommand runs with "rm -rf /home/" and threads 4
      Then one block is reported with pattern "rm -rf /home"
      # src: src/policy.ts:593

    Scenario: rm -rf of $HOME is refused
      Given the session owns processes 101 and 102
      When screenCommand runs with "rm -rf $HOME" and threads 4
      Then one block is reported with pattern "rm -rf $HOME"
      # src: src/policy.ts:593

    Scenario: rm -rf inside a sandbox path is allowed
      Given the session owns processes 101 and 102
      When screenCommand runs with "rm -rf /tmp/eval-sandbox/build" and threads 4
      Then no block is reported
      # src: src/policy.ts:593

    Scenario: rm without both recursive and force is allowed even on /
      Given the session owns processes 101 and 102
      When screenCommand runs with "rm -r /" and threads 4
      Then no block is reported
      # src: src/policy.ts:593

  Rule: A local shell script is screened line by line before it runs

    Scenario: recursive force deletion outside the session sandbox is refused in a script
      Given a sandbox root "/tmp/omp-sandbox/s1" and a script with "rm -rf /srv/installer/data" on line 2
      When screenLocalScript runs with the script source and cwd inside the sandbox
      Then one block is reported for line 2 with the resolved path in the reason
      And the alternative is an eval-act rm call with confirm
      # src: src/policy.ts:841

    Scenario: deletion inside the session sandbox is allowed in a script
      Given a sandbox root "/tmp/omp-sandbox/s1" and a script with "rm -rf /tmp/omp-sandbox/s1/build" and "rm -rf ./cache"
      When screenLocalScript runs with the script source and cwd inside the sandbox
      Then no block is reported
      # src: src/policy.ts:841

    Scenario: a relative script target that escapes the sandbox with .. is refused
      Given a sandbox root "/tmp/omp-sandbox/s1" and a script with "rm -rf ../escape"
      When screenLocalScript runs with cwd "/tmp/omp-sandbox/s1"
      Then one block is reported naming "/tmp/omp-sandbox/escape"
      # src: src/policy.ts:841

    Scenario: dangerous targets stay refused inside a script body
      Given a script with "rm -rf /" and "rm -rf ~"
      When screenLocalScript runs with the script source
      Then each line is reported as a block
      # src: src/policy.ts:841

    Scenario: an unexpanded variable target cannot be proven inside the sandbox and is refused
      Given a script with "rm -rf \"$OUT/data\""
      When screenLocalScript runs with the script source
      Then one block is reported naming "$OUT/data"
      # src: src/policy.ts:841

    Scenario: comment lines and the shebang are skipped, benign scripts pass
      Given a script with a shebang, a commented "rm -rf /" and only echo and cp lines
      When screenLocalScript runs with the script source
      Then no block is reported
      # src: src/policy.ts:841

    Scenario: the command screen rules apply to script lines
      Given a script with "pkill -f firefox" on line 1
      When screenLocalScript runs with the script source
      Then one block is reported for line 1 with the pgrep alternative
      # src: src/policy.ts:841

  Rule: A command line names the local scripts it would execute

    Scenario: shell invocations, source, the dot command and direct paths are candidates
      Given command lines that each execute one local script file
      When localScripts runs with "sh setup.sh", "bash -x -e setup.sh", "source install.sh", ". install.sh", "./site/setup.sh" and "/opt/setup.sh"
      Then each command names exactly its script path
      # src: src/policy.ts:861

    Scenario: sh -c and ordinary commands name no script
      Given command lines that run no script file
      When localScripts runs with "sh -c 'echo hi'" and "ls -la"
      Then no script path is reported
      # src: src/policy.ts:861

  Rule: Nested sh -c inner strings go through the command screen

    Scenario: a forbidden inner call is refused through its shell wrapper
      Given a command line whose inner shell string runs pkill
      When screenCommandDeep runs with "bash -c 'pkill -f firefox'"
      Then a block for pkill is reported
      # src: src/policy.ts:887

    Scenario: a clean inner call and a command without a shell pass unchanged
      Given command lines with a clean inner call and with no shell at all
      When screenCommandDeep runs with "sh -c 'make -j8'" and "ls"
      Then no block is reported
      # src: src/policy.ts:887

  Rule: Parallelism is rewritten down to the session budget

    Scenario: make -j above the budget is capped
      Given the session budget allows 4 threads
      When screenCommand runs with "make -j16 all" and threads 4
      Then no block is reported
      And the rewritten command is "make -j4 all"
      # src: src/policy.ts:637

    Scenario: make -j below the budget is left alone
      Given the session budget allows 4 threads
      When screenCommand runs with "make -j2 all" and threads 4
      Then the rewritten command is null
      # src: src/policy.ts:637

    Scenario: make with a glued -j16 is capped to -j4
      Given the session budget allows 4 threads
      When screenCommand runs with "make -j16" and threads 4
      Then the rewritten command is "make -j4"
      # src: src/policy.ts:610

    Scenario: xargs -P is capped
      Given the session budget allows 4 threads
      When screenCommand runs with "find . -print0 | xargs -0 -P 16 gzip" and threads 4
      Then the rewritten command contains "xargs -0 -P4"
      # src: src/policy.ts:638

    Scenario: cargo build -j and --jobs are capped
      Given the session budget allows 4 threads
      When screenCommand runs with "cargo build --jobs 16" and threads 4
      Then the rewritten command is "cargo build -j4"
      # src: src/policy.ts:639

    Scenario: cargo test --jobs=16 is capped
      Given the session budget allows 4 threads
      When screenCommand runs with "cargo test --jobs=16" and threads 4
      Then the rewritten command is "cargo test -j4"
      # src: src/policy.ts:639

    Scenario: pytest -n is capped
      Given the session budget allows 4 threads
      When screenCommand runs with "pytest -n 16" and threads 4
      Then the rewritten command is "pytest -n4"
      # src: src/policy.ts:642

    Scenario: cmake --build -j is capped
      Given the session budget allows 4 threads
      When screenCommand runs with "cmake --build build -j 16" and threads 4
      Then the rewritten command contains "-j4"
      # src: src/policy.ts:643

    Scenario: a flag with a value other than a number, auto or nproc is replaced without consuming it
      Given the session budget allows 4 threads
      When screenCommand runs with "make -j all" and threads 4
      Then the rewritten command is "make -j4 all"
      # src: src/policy.ts:610

    Scenario: a blocked command is not rewritten
      Given the session budget allows 4 threads
      When screenCommand runs with "sudo make -j16" and threads 4
      Then one block is reported
      And the rewritten command is null
      # src: src/policy.ts:714

  Rule: Heavy commands and categories

    Scenario: a compiler run is marked heavy
      Given the session owns processes 101 and 102
      When screenCommand runs with "gcc -O2 main.c" and threads 4
      Then no block is reported
      And the heavy flag is true
      # src: src/policy.ts:678

    Scenario: npm run build is marked heavy
      Given the session owns processes 101 and 102
      When screenCommand runs with "npm run build" and threads 4
      Then the heavy flag is true
      # src: src/policy.ts:678

    Scenario: go build and docker build are marked heavy
      Given the session owns processes 101 and 102
      When screenCommand runs with "docker build -t app ." and threads 4
      Then the heavy flag is true
      # src: src/policy.ts:684

    Scenario: heavy recognition strips a nice prefix and wrappers
      Given the session owns processes 101 and 102
      When screenCommand runs with "nohup make all" and threads 4
      Then the heavy flag is true
      # src: src/policy.ts:381

    Scenario: a light command is not heavy
      Given the session owns processes 101 and 102
      When screenCommand runs with "ls -la" and threads 4
      Then the heavy flag is false
      # src: src/policy.ts:678

    Scenario: categories follow the fixed category order
      Given the session owns processes 101 and 102
      When screenCommand runs with "rg TODO src | sort | tee out.txt" and threads 4
      Then the categories are "text"
      # src: src/policy.ts:692

    Scenario: a pipeline collects categories from every segment
      Given the session owns processes 101 and 102
      When screenCommand runs with "curl -s https://example.com | jq . | sqlite3 db.sqlite" and threads 4
      Then the categories are "network, text, db" in category order
      # src: src/policy.ts:692

    Scenario: an unknown head yields no categories
      Given the session owns processes 101 and 102
      When screenCommand runs with "frobnicate --all" and threads 4
      Then the categories are empty
      # src: src/policy.ts:692

    Scenario: wrappers and assignments do not hide the real command
      Given the session owns processes 101 and 102
      When screenCommand runs with "env FOO=1 time sudo rm -rf /" and threads 4
      Then one block is reported with pattern "sudo"
      # src: src/policy.ts:319

    Scenario: timeout is treated as a wrapper
      Given the session owns processes 101 and 102
      When screenCommand runs with "timeout 30 make all" and threads 4
      Then no block is reported
      And the heavy flag is true
      # src: src/policy.ts:327

  Rule: Command classification into resource classes

    Scenario: a skill script path classifies as skill and wins over other rules
      Given a command to classify
      When classifyCommand runs with "/managed-skills/deploy/scripts/run.sh"
      Then the class is "skill"
      # src: src/defaults.ts:334

    Scenario: pytest classifies as test
      Given a command to classify
      When classifyCommand runs with "pytest -x tests/"
      Then the class is "test"
      # src: src/defaults.ts:140

    Scenario: cargo test classifies as test by the second word
      Given a command to classify
      When classifyCommand runs with "cargo test --release"
      Then the class is "test"
      # src: src/defaults.ts:113

    Scenario: cargo build classifies as build by the second word
      Given a command to classify
      When classifyCommand runs with "cargo build --release"
      Then the class is "build"
      # src: src/defaults.ts:113

    Scenario: make test classifies as test while plain make is build
      Given a command to classify
      When classifyCommand runs with "make test"
      Then the class is "test"
      # src: src/defaults.ts:113

    Scenario: go test classifies as test and go build as build
      Given a command to classify
      When classifyCommand runs with "go test ./..."
      Then the class is "test"
      # src: src/defaults.ts:113

    Scenario: mvn package classifies as build by the second word
      Given a command to classify
      When classifyCommand runs with "mvn package"
      Then the class is "build"
      # src: src/defaults.ts:113

    Scenario: npm test classifies as test through the run-target table
      Given a command to classify
      When classifyCommand runs with "npm test"
      Then the class is "test"
      # src: src/defaults.ts:123

    Scenario: npm run build classifies as build
      Given a command to classify
      When classifyCommand runs with "npm run build"
      Then the class is "build"
      # src: src/defaults.ts:123

    Scenario: pnpm test and yarn build follow the same run-target table
      Given a command to classify
      When classifyCommand runs with "pnpm test"
      Then the class is "test"
      # src: src/defaults.ts:123

    Scenario: cargo with an unrelated second word falls back to build
      Given a command to classify
      When classifyCommand runs with "cargo fmt"
      Then the class is "build"
      # src: src/defaults.ts:140

    Scenario: ffmpeg classifies as encode
      Given a command to classify
      When classifyCommand runs with "ffmpeg -i in.mp4 out.webm"
      Then the class is "encode"
      # src: src/defaults.ts:140

    Scenario: chromium headless classifies as browser
      Given a command to classify
      When classifyCommand runs with "chromium --headless --dump-dom https://example.com"
      Then the class is "browser"
      # src: src/defaults.ts:140

    Scenario: docker classifies as container and psql as db
      Given a command to classify
      When classifyCommand runs with "docker ps"
      Then the class is "container"
      # src: src/defaults.ts:140

    Scenario: curl classifies as network
      Given a command to classify
      When classifyCommand runs with "curl -s https://example.com"
      Then the class is "network"
      # src: src/defaults.ts:140

    Scenario: python and pip classify as python, node as node
      Given a command to classify
      When classifyCommand runs with "python3 script.py"
      Then the class is "python"
      # src: src/defaults.ts:140

    Scenario: omp, a program on the bun runtime, classifies as node
      Given a command to classify
      When classifyCommand runs with "omp -p prompt"
      Then the class is "node"
      # src: src/defaults.ts:110

    Scenario: an unknown head classifies as light
      Given a command to classify
      When classifyCommand runs with "frobnicate --all"
      Then the class is "light"
      # src: src/defaults.ts:140

    Scenario: assignments and cd are skipped to find the real head
      Given a command to classify
      When classifyCommand runs with "FOO=1 cd project && make all"
      Then the class is "build"
      # src: src/defaults.ts:202

    Scenario: nice and env prefixes are skipped to find the real head
      Given a command to classify
      When classifyCommand runs with "nice -n 5 env -u FOO curl -s https://example.com"
      Then the class is "network"
      # src: src/defaults.ts:221

    Scenario: an inner shell -c command is classified recursively
      Given a command to classify
      When classifyCommand runs with "bash -c 'pytest -x'"
      Then the class is "test"
      # src: src/defaults.ts:334

    Scenario: skillScript recognizes a skill path after cd and wrappers
      Given a command to inspect
      When skillScript runs with "cd tools && /managed-skills/deploy/scripts/run.sh"
      Then the script is "/managed-skills/deploy/scripts/run.sh"
      # src: src/defaults.ts:264

    Scenario: an empty command classifies as unknown
      Given a command to classify
      When classifyCommand runs with "   "
      Then the class is "unknown"
      # src: src/defaults.ts:272

    Scenario: an absolute path classifies by its program name
      Given a command to classify
      When classifyCommand runs with "/usr/bin/bun --version"
      Then the class is "node"
      # src: src/defaults.ts:170

    Scenario: a timeout wrapper and a bunx invocation classify as node
      Given a command to classify
      When classifyCommand runs with "timeout 5 bun test" and "bunx tsc --noEmit"
      Then the class is "node" for both
      # src: src/defaults.ts:170

    Scenario: combined shell flags reach the inner command class
      Given a command to classify
      When classifyCommand runs with "bash -lc 'bun test'"
      Then the class is "node"
      # src: src/defaults.ts:332

    Scenario: build runtimes without a recognized verb stay build
      Given a command to classify
      When classifyCommand runs with "go version" and "cargo fmt"
      Then the class is "build" for both
      # src: src/defaults.ts:150

  Rule: Class limits and presence profiles

    Scenario: the test class keeps its tuned limits on the full profile
      Given a host with 8 cores and 30720 MB available
      And the presence profile is "full"
      When limitsFor runs with class "test"
      Then the limits are threads 2, cpuQuotaPct 200, memMb 1024, cpuSeconds 300, nice 10
      # src: src/defaults.ts:312

    Scenario: the limited profile halves threads and quota and takes 60 percent memory
      Given a host with 8 cores and 30720 MB available
      And the presence profile is "limited"
      When limitsFor runs with class "test"
      Then the limits are threads 1, cpuQuotaPct 100, memMb 576, cpuSeconds 300, nice 10
      # src: src/defaults.ts:319

    Scenario: the minimal profile pins one thread, quota 50, 30 percent memory and nice 19
      Given a host with 8 cores and 30720 MB available
      And the presence profile is "minimal"
      When limitsFor runs with class "test"
      Then the limits are threads 1, cpuQuotaPct 50, memMb 256, cpuSeconds 300, nice 19
      # src: src/defaults.ts:324

    Scenario: the minimal quota cap does not raise a small class quota
      Given a host with 8 cores and 30720 MB available
      When limitsFor runs with class "network" on profiles "limited" and "minimal"
      Then the limited quota is 25 and the minimal quota is 50
      # src: src/defaults.ts:319

    Scenario: threads never exceed cores minus one
      Given a host with 4 cores
      When limitsFor runs with class "build" on profile "full"
      Then the threads are 2
      # src: src/defaults.ts:330

    Scenario: memory never exceeds half of the available memory
      Given a host with 8 cores and 2048 MB available
      When limitsFor runs with class "build" on profile "full"
      Then memMb is 1024
      # src: src/defaults.ts:331

    Scenario: memory rounds down to a multiple of 64 MB
      Given a host with 8 cores and 30720 MB available
      When limitsFor runs with class "browser" on profile "limited"
      Then memMb is 256
      # src: src/defaults.ts:332

    Scenario: memory never drops below 64 MB
      Given a host with 8 cores and 10 MB available
      When limitsFor runs with class "light" on profile "minimal"
      Then memMb is 64
      # src: src/defaults.ts:332

    Scenario: node memory keeps a 640 MB floor on every profile
      Given a host with 8 cores and 30720 MB available
      When limitsFor runs with class "node" on profile "minimal"
      Then memMb is 640
      # src: src/defaults.ts:384

    Scenario: builtin classes use a 640 MB address-space cap
      Given the default limits table
      When DEFAULT_LIMITS is inspected
      Then light, network and unknown memMb are 640
      # src: src/defaults.ts:27

    Scenario: the task cap of a scope uses the class floor or threads times 16
      Given a scope to size
      When tasksFor runs with class "browser" and 4 threads
      Then the task cap is 128 from the calibration floor
      # src: src/defaults.ts:45

    Scenario: a light class task cap is threads times 16 with a floor of 32
      Given a scope to size
      When tasksFor runs with class "light" and 1 thread
      Then the task cap is 32
      # src: src/defaults.ts:45

    Scenario: builtin classes run without their own cgroup, scoped classes get one
      Given the tier table of the classes
      When TIER is inspected
      Then classes light, network and unknown are "builtin"
      And classes skill, build, test, encode, python, node, browser, container and db are "scope"
      # src: src/defaults.ts:50

  Rule: The class cap wins over the session budget

    Scenario: wrapCommand applies the class memory and CPU seconds and caps parallelism to the class threads
      Given the limits of class build on profile full with 8 cores and 16000 MB available
      When wrapCommand runs with "make -j8"
      Then the wrapped command is "ulimit -v 2097152; ulimit -t 600; make -j2"
      And a -j8 request was lowered to the class ceiling -j2
      # src: src/defaults.ts:338

    Scenario: a -j request at or below the class ceiling passes through unchanged
      Given the limits of class build on profile full with 8 cores and 16000 MB available
      When wrapCommand runs with "make -j2 all"
      Then the wrapped command keeps "make -j2 all" after the ulimit prefix
      # src: src/defaults.ts:338

    Scenario: the minimal profile caps parallelism harder than the request
      Given the limits of class build on profile minimal with 8 cores and 16000 MB available
      When wrapCommand runs with "make -j4"
      Then the wrapped command contains "make -j1"
      # src: src/defaults.ts:338

    Scenario: a --parallel flag is rewritten to --parallel=threads
      Given the limits of class build on profile full with 8 cores and 16000 MB available
      When wrapCommand runs with "make --parallel=16"
      Then the wrapped command contains "--parallel=2"
      # src: src/defaults.ts:284

  Rule: The session budget follows the owner's presence

    Scenario: away gives the full profile with idle cores and the largest share
      Given presence userState "away" with no game
      And load with load1 1.5, 8 cores and 16384 MB available
      When computeBudget runs
      Then the profile is "full"
      And the budget is threads 5, cpuPct 100, ramMb 8192, nice 5, gpu true, windows 1, headlessOnly false
      # src: src/budget.ts:42

    Scenario: threads never drop below 1 under heavy load and never exceed cores minus 1
      Given presence userState "away"
      And load with load1 20 on 8 cores
      When computeBudget runs
      Then the budget threads are 1
      # src: src/budget.ts:43

    Scenario: still gives the limited profile with half of the free cores
      Given presence userState "still"
      And load with load1 1.5, busyCores 2, 8 cores and 16384 MB available
      When computeBudget runs
      Then the profile is "limited"
      And the budget is threads 3, cpuPct 50, ramMb 4096, nice 10, gpu true, windows 1, headlessOnly false
      # src: src/budget.ts:58

    Scenario: a game or fullscreen gives the minimal profile, headless only
      Given presence userState "active" with game true
      And load with 8 cores and 16384 MB available
      When computeBudget runs
      Then the profile is "minimal"
      And the budget is threads 1, cpuPct 20, ramMb 2457, nice 19, gpu false, windows 0, headlessOnly true
      # src: src/budget.ts:71

    Scenario: fullscreen without a game keeps two threads in the minimal profile
      Given presence userState "active" with fullscreen true and no game
      When computeBudget runs
      Then the profile is "minimal" and the threads are 2
      # src: src/budget.ts:71

    Scenario: active without fullscreen or game gives the limited profile with nice 15
      Given presence userState "active" with cursor motion in the probe window
      And load with load1 1.5, busyCores 2, 8 cores and 16384 MB available
      When computeBudget runs
      Then the profile is "limited"
      And the budget is threads 2, cpuPct 40, ramMb 4096, nice 15, gpu false, windows 0, headlessOnly true
      # src: src/budget.ts:82

    Scenario: gpu is allowed only below 30 percent utilization and never during a game
      Given presence userState "still" with gpuUtilPct 45
      When computeBudget runs
      Then the budget gpu is false
      # src: src/budget.ts:33

    Scenario: memory caps at fixed ceilings per profile
      Given presence userState "away" with 100000 MB available
      When computeBudget runs
      Then the budget ramMb is 16384
      # src: src/budget.ts:42

    Scenario: a grant on the full profile raises resources but clamps to the defaults
      Given presence userState "away"
      And load with 8 cores and 16384 MB available
      And a grant with threads 7, ramMb 65536, gpu true and reason "project build"
      When computeBudget runs
      Then the budget threads are 7 and the ramMb is clamped to 32768
      And the reasons contain "budget granted: project build"
      # src: src/budget.ts:93

    Scenario: a grant never lowers resources below the base budget
      Given presence userState "away" with load1 1.5 on 8 cores and 16384 MB available
      And a grant with threads 1, ramMb 512 and reason "small task"
      When computeBudget runs
      Then the budget threads stay 5 and the ramMb stays 8192
      # src: src/budget.ts:97

    Scenario: a grant on a limited profile changes nothing and reports why
      Given presence userState "still" with busyCores 2 on 8 cores and 16384 MB available
      And a grant with threads 8, ramMb 65536, gpu true and reason "tests"
      When computeBudget runs
      Then the budget threads stay 3 and the ramMb stays 4096
      And the reasons contain "full budget unavailable: user is still"
      # src: src/budget.ts:104

    Scenario: the reasons name the state, the presence signals and the load
      Given presence userState "still" with signals "no input motion for 10 minutes" and "monitors are on"
      And load with load1 2.34 on 8 cores
      When computeBudget runs
      Then the reasons are "user state: still", both signals and "load 2.3 on 8 cores"
      # src: src/budget.ts:28

  Rule: The static screen of a skill script

    Scenario: a forbidden call inside a skill script is reported with its line
      Given a skill script to screen
      When screenSkill runs over a script whose line 2 is "sudo pacman -Syu"
      Then one block is reported with line 2
      And the reason class is "Privilege escalation is forbidden inside a skill script"
      And the alternative is "run the command as the user"
      And the script was not executed
      # src: src/policy.ts:746

    Scenario: pkill inside a skill script offers killing an own pid instead
      Given a skill script to screen
      When screenSkill runs over a script containing "pkill myserver"
      Then the reason class is "Mass process termination by name would hit the processes of the owner"
      And the alternative is "kill <pid> of the agent's own session"
      # src: src/policy.ts:737

    Scenario: a service restart inside a skill script waits for the owner
      Given a skill script to screen
      When screenSkill runs over a script containing "systemctl restart nginx"
      Then the reason class is "A service restart touches every consumer of the service"
      And the alternative is "eval-run after the owner confirmed"
      # src: src/policy.ts:737

    Scenario: destructive docker calls inside a skill script route to eval-docker
      Given a skill script to screen
      When screenSkill runs over a script containing "docker stop web"
      Then the reason class is "Stopping or removing containers may hit the containers of the owner"
      And the alternative is "eval-docker on a container of this session"
      # src: src/policy.ts:737

    Scenario: desktop actions inside a skill script route to the headless or gui tools
      Given a skill script to screen
      When screenSkill runs over a script containing "xdotool key ctrl+s"
      Then the reason class is "A desktop action may open a window or steal the focus"
      And the alternative is "eval-headless, or eval-gui after the scout allowed a window"
      # src: src/policy.ts:737

    Scenario: comment lines are skipped by the screen
      Given a skill script to screen
      When screenSkill runs over a script whose only forbidden mention is inside a "# sudo" comment
      Then no block is reported
      # src: src/policy.ts:749

    Scenario: every forbidden call is reported with its own line number
      Given a skill script to screen
      When screenSkill runs over a script with "pkill x" on line 1 and "sudo id" on line 3
      Then two blocks are reported with lines 1 and 3
      # src: src/policy.ts:752

    Scenario: a privileged call inside a skill script is refused without a reason and passes with one
      Given a skill script containing "sudo id" on line 1, "systemctl restart x" on line 2, "docker stop web" on line 3 and "kill 4242" on line 4
      When screenSkill runs without a reason and then with a non-empty reason
      Then without a reason lines 1 to 4 are reported and each refusal names the reason field of the command call
      And with a reason no block is reported
      # src: src/policy.ts:752

    Scenario: mass termination by name inside a skill script is refused even with a reason
      Given a skill script containing "pkill -f chrome" on line 1
      When screenSkill runs with a non-empty reason
      Then line 1 is still reported because mass kill by name has no allowed bypass
      # src: src/policy.ts:739

  Rule: The reason field of privileged skill scripts

    Scenario: the command call carries a non-empty reason quoting the owner's request
      Given the owner asked for the action in their request
      When the model calls eval-run with a skill command whose script contains "sudo id" and {"reason": "<the owner request>"}
      Then the script runs in the scope tier without the static screen refusal
      # src: extension/tools/run.ts:167

    Scenario: a missing or empty reason lets the static screen refuse and name the reason field
      Given the command call carries no reason or an empty string
      When the model calls eval-run with a skill command whose script contains a blocked call at line 12
      Then the result is a refusal "Refused: the skill script <script> contains a forbidden call." followed by "- line 12: <reason> Allowed call: <alternative>."
      And the refusal names the non-empty "reason" field quoting the owner's request as the way to allow privileged calls
      And the script did not run
      # src: extension/tools/run.ts:169

    Scenario: mass kill by name inside a script is refused even with a reason
      Given the command call carries a non-empty reason
      When the model calls eval-run with a skill command whose script contains "pkill chrome" on line 3
      Then the result is a refusal naming line 3 and the script did not run
      # src: extension/tools/run.ts:168

  Rule: GUI recognition

    Scenario: a GUI program name is recognized as a window opener
      Given a command to inspect
      When isGuiCommand runs with "chromium --headless https://example.com"
      Then the answer is true
      # src: src/policy.ts:763

    Scenario: an assignment of DISPLAY marks a command as GUI
      Given a command to inspect
      When isGuiCommand runs with "DISPLAY=:0 ffmpeg -i in.mp4 out.mp4"
      Then the answer is true
      # src: src/policy.ts:763

    Scenario: emacs without -nw or -t is GUI, with them it is not
      Given a command to inspect
      When isGuiCommand runs with "emacs notes.org"
      Then the answer is true
      # src: src/policy.ts:769

    Scenario: a non-GUI headless command is not GUI
      Given a command to inspect
      When isGuiCommand runs with "rg TODO src"
      Then the answer is false
      # src: src/policy.ts:763

  Rule: Plain force push

    Scenario: git push --force is refused with the eval-act lease call as the alternative
      Given a repository with a remote and a raw command line that pushes with a plain force flag
      When the command "git push --force origin main" goes through the policy screen
      Then one block names the plain --force and its allowed call is eval-act git-push with "--force-with-lease=<branch>:<expected commit>" and confirm="confirm"
      # src: src/policy.ts:451

    Scenario: a plain push and a lease push are not blocked
      Given a repository with a remote
      When the command "git push origin main" or "git push --force-with-lease=main:abc123 origin main" goes through the policy screen
      Then no block comes back
      # src: src/policy.ts:451
