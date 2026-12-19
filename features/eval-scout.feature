Feature: Host scout
  eval-scout reads the host before acting and returns one JSON line with presence profile, budget, load, rivals and overlaps.

  Rule: Report shape
    Scenario: Scout without a path reads the session working directory
      Given an omp session with working directory /srv/build
      When the model calls eval-scout with no parameters
      Then the verdict is queried with path /srv/build
      And the answer is a single JSON line with keys profile, budget, overlaps, rivals, grant_s, reasons, and neither presence, load nor tokens_saved
      # src: extension/tools/scout.ts:39-46

    Scenario: Verbose adds presence, load and the tokens_saved of the omitted slim fields
      Given a rival omp session working in /srv/build
      When the model calls eval-scout with no parameters
      Then the JSON line has "overlaps": [] even though the working directory has a rival, and the verbose report adds presence, load and "tokens_saved" counting the presence and load block of the slim report
      # src: extension/tools/scout.ts:47-61

    Scenario: Verdict failure returns a HOST refusal naming the retry
      Given the verdict source raises "sampler crashed"
      When the model calls eval-scout with {"path": "/srv/build"}
      Then the result is a refusal 'REFUSED HOST: the verdict failed: sampler crashed. Call: eval-scout {}'
      # src: extension/tools/scout.ts:63-65

    Scenario: The verdict is cached per session for five seconds
      Given eval-scout was called for path /srv/build less than five seconds ago
      When the model calls eval-scout again with {"path": "/srv/build"}
      Then the cached verdict is returned without re-reading /proc or the sampler
      # src: src/verdict.ts:41

    Scenario: fresh true bypasses the verdict cache
      Given eval-scout was called for path /srv/build less than five seconds ago
      When the model calls eval-scout with {"path": "/srv/build", "fresh": true}
      Then the verdict is recomputed from /proc and the sampler despite the cached copy
      # src: extension/tools/scout.ts:44

    Scenario: A grant change takes effect within five seconds
      Given eval-scout was called less than five seconds ago
      When eval-budget sets a grant for the session
      And the model calls eval-scout again with {"path": "/srv/build"}
      Then the new verdict reflects the grant because setGrant clears the cache
      # src: src/verdict.ts:64

    Scenario: A different path bypasses the verdict cache
      Given eval-scout was called for path /srv/build moments ago
      When the model calls eval-scout with {"path": "/srv/other"}
      Then a fresh verdict is computed for /srv/other
      # src: src/verdict.ts:39

    Scenario: The rival list is refreshed at most every five seconds
      Given rivals were read five seconds ago
      When the model calls eval-scout
      Then a new rival snapshot is read from /proc
      # src: src/verdict.ts:13

  Rule: Presence profiles
    Scenario: Cursor motion within the idle window makes the user active
      Given Hyprland reports cursor motion 1 second ago
      And the host has 8 cores, load1 1.5, busyCores 2 and 16384 MB available
      When the model calls eval-scout
      Then the profile is "limited" with threads 2, cpuPct 40, ramMb 4096, nice 15, gpu false, windows 0, headlessOnly true
      And reasons contain "user state: active" and "cursor motion 1s ago"
      # src: src/host.ts:185

    Scenario: No cursor motion for longer than the idle window keeps the user still
      Given Hyprland last reported cursor motion 10 seconds ago
      And no window is fullscreen and no game runs
      When the model calls eval-scout
      Then the profile is "limited" with threads 3, cpuPct 50, ramMb 4096, nice 10
      And reasons contain "no cursor motion for 10s"
      # src: src/host.ts:192

    Scenario: Monitors off while Hyprland is live marks the user away
      Given Hyprland reports every monitor with dpmsStatus false
      When the model calls eval-scout
      Then the user state is "away" with signal "monitors are off"
      # src: src/host.ts:182

    Scenario: Away unlocks the full profile
      Given the user state is "away"
      And the host has 8 cores, load1 1.5, busyCores 2 and 16384 MB available
      When the model calls eval-scout
      Then the profile is "full" with threads 5, cpuPct 100, ramMb 8192, nice 5, windows 1, headlessOnly false
      # src: src/budget.ts:42

    Scenario: A fullscreen window forces the minimal profile
      Given Hyprland reports the active window with fullscreen greater than 0
      When the model calls eval-scout
      Then the profile is "minimal" with threads 2, cpuPct 20, ramMb 2457, nice 19, windows 0, headlessOnly true
      # src: src/budget.ts:69

    Scenario: A game window class forces the minimal profile with one thread
      Given Hyprland reports the active window class "steam_appid_1234"
      When the model calls eval-scout
      Then the profile is "minimal" with threads 1 and gpu false
      And reasons contain "a game is running"
      # src: src/host.ts:10

    Scenario: A window focus change is reported as the active window signal
      Given Hyprland reports the active window class "foot"
      When the model calls eval-scout
      Then presence.window is "foot" and reasons contain "active window foot"
      # src: src/host.ts:197

    Scenario: A game running while the monitors are off still yields the full profile
      Given Hyprland reports a game window and all monitors with dpmsStatus false
      When the model calls eval-scout
      Then the profile is "full" because away is decided before the game branch
      # src: src/budget.ts:42

    Scenario: Sound playing does not change the presence profile
      Given an audio stream is playing on the host
      When the model calls eval-scout
      Then the presence report carries no audio field and the profile depends only on motion, fullscreen, game and monitors
      # src: src/host.ts:178

  Rule: Sensors missing
    Scenario: Without Hyprland the user is still by default
      Given no Hyprland socket exists in XDG_RUNTIME_DIR
      When the model calls eval-scout
      Then the user state is "still" and reasons contain "Hyprland unavailable"
      # src: src/host.ts:195

    Scenario: Monitors-off is ignored when Hyprland is unavailable
      Given no Hyprland socket exists
      When the model calls eval-scout
      Then the user state is "still", not "away", even though monitorsOn defaults unchanged
      # src: src/host.ts:182

    Scenario: An unreadable /proc/meminfo reports zero memory
      Given /proc/meminfo cannot be read
      When the model calls eval-scout
      Then load.memAvailMb and load.memTotalMb are 0 and the budget is computed from them
      # src: src/host.ts:75

    Scenario: An unknown GPU utilization is treated as an idle GPU
      Given no GPU sampler has reported a utilization
      And the user state is "away" and no game runs
      When the model calls eval-scout
      Then budget.gpu is true because null utilization counts as below 30 percent
      # src: src/budget.ts:18

    Scenario: A busy GPU denies the grant of GPU access
      Given the GPU sampler reports 50 percent utilization
      And the user state is "away"
      When the model calls eval-scout
      Then budget.gpu is false because utilization is not below 30 percent
      # src: src/budget.ts:18

  Rule: Load and memory
    Scenario: The report carries the load snapshot
      Given the host has 8 cores, load1 1.5, busyCores 2 and 16384 MB available
      When the model calls eval-scout
      Then the JSON line has load {"cores": 8, "load1": 1.5, "busyCores": 2, "memAvailMb": 16384}
      # src: extension/tools/scout.ts:56-60

    Scenario: Busy cores come from the CPU-time delta between calls
      Given a previous load sample less than five seconds old
      When the model calls eval-scout
      Then busyCores is derived from the idle-time delta since that sample
      # src: src/host.ts:100

    Scenario: The first load sample falls back to loadavg
      Given no previous CPU sample exists in this process
      When the model calls eval-scout
      Then busyCores is derived from load1 against the core count
      # src: src/host.ts:105

  Rule: Rivals and overlaps
    Scenario: A rival in the same folder is reported with its session id
      Given a rival omp session with id "abcdef1234567890" works in /srv/build
      When the model calls eval-scout with {"path": "/srv/build"}
      Then overlaps contains "session abcd1234 works in /srv/build"
      # src: src/verdict.ts:20

    Scenario: A rival in a subfolder of the target overlaps
      Given a rival omp process works in /srv/build/pkg
      When the model calls eval-scout with {"path": "/srv/build"}
      Then overlaps contains an entry for that rival
      # src: src/verdict.ts:20

    Scenario: A rival whose folder contains the target overlaps
      Given a rival omp process works in /srv
      When the model calls eval-scout with {"path": "/srv/build"}
      Then overlaps contains an entry for that rival
      # src: src/verdict.ts:20

    Scenario: A rival working in the home directory is never an overlap
      Given a rival omp process works in /home/user
      When the model calls eval-scout with {"path": "/home/user"}
      Then overlaps is empty
      # src: src/verdict.ts:20

    Scenario: A rival without a readable working directory is skipped
      Given a rival omp process whose /proc cwd cannot be read
      When the model calls eval-scout with {"path": "/srv/build"}
      Then that rival produces no overlap entry
      # src: src/verdict.ts:20

    Scenario: A rival without a session lock is reported by pid
      Given an omp process with pid 102 holds no session-owner lock
      When the model calls eval-scout with {"path": "/srv/build"}
      Then overlaps contains "process 102 works in <cwd>"
      # src: src/verdict.ts:20

    Scenario: Non-omp processes are not rivals
      Given a heavy build runs as pid 500 with comm "cc1plus"
      When the model calls eval-scout
      Then rivals counts only omp processes and pid 500 is not among them
      # src: src/host.ts:257

    Scenario: The scout's own process is never a rival
      Given the scout runs inside omp pid 400
      When the model calls eval-scout
      Then rivals excludes pid 400
      # src: src/host.ts:257

    Scenario: Rival sessions are identified through the lock registry
      Given /home/user/.omp/run/session-owners holds lock files for live omp processes
      When the model calls eval-scout
      Then each locked rival carries its session id read via /proc/locks
      # src: src/host.ts:217

    Scenario: Rivals in containers or on other displays are not reported
      Given another omp session runs inside a container on a different display
      When the model calls eval-scout with {"path": "/srv/build"}
      Then no overlap is reported because rivals are discovered only through local /proc
      # src: src/host.ts:256

  Rule: Budget and grant in the report
    Scenario: The report reflects an active grant in the full profile
      Given the session holds a grant of 16384 MB ram
      And the user state is "away" with 16384 MB available
      When the model calls eval-scout
      Then budget.ramMb is 16384 and reasons contain "budget granted: <reason>"
      # src: src/budget.ts:104

    Scenario: A grant cannot lift a limited profile
      Given the session holds a grant of 16384 MB ram
      And the user state is "still"
      When the model calls eval-scout
      Then budget.ramMb stays at the limited value and reasons contain "full budget unavailable: user is still"
      # src: src/budget.ts:107
