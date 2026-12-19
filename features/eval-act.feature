Feature: Privileged actions
  The eval-act tool performs guarded mutating actions: git-push, chezmoi-apply,
  pacman and rm. Every action previews first; real changes need the explicit
  confirm word "confirm". Each refusal names the reason and a ready alternative
  command. Privileged calls inside skill scripts additionally require the command call
  to carry a non-empty reason quoting the owner's request.

  Rule: git push

    Scenario: Normal path previews the push without confirm
      Given a git repository at cwd with HEAD at commit abc123def and a configured remote
      When the model calls eval-act with {"action": "git-push", "args": ["origin", "main"]}
      Then the result starts with "Preview.", names the rollback path "git reset --hard abc123def (history: git reflog)", shows the command and asks to repeat the call with confirm="confirm", and nothing was pushed
      # src: extension/tools/act.ts:145-150

    Scenario: Confirmed push after a successful trial push
      Given a git repository where "git push --dry-run" succeeds
      When the model calls eval-act with {"action": "git-push", "args": ["origin", "main"], "confirm": "confirm"}
      Then the trial push ran first, then the real push runs with a 60 second timeout and the result is "Push finished." followed by trimmed push output
      # src: extension/tools/act.ts:151-157

    Scenario: Plain force push is refused with a lease alternative
      Given a git repository at cwd
      When the model calls eval-act with {"action": "git-push", "args": ["origin", "main", "--force"]}
      Then the result is a refusal 'REFUSED POLICY: plain --force is forbidden: it overwrites foreign commits' naming the ready call with "--force-with-lease=<branch>:<expected commit>" and confirm="confirm", and nothing was pushed
      # src: extension/tools/act.ts:107-113

    Scenario: Bare --force-with-lease without an expectation is refused
      Given a git repository at cwd
      When the model calls eval-act with {"action": "git-push", "args": ["origin", "main", "--force-with-lease"]}
      Then the result is a refusal 'REFUSED POLICY: <option> without an expected value does not check the remote branch' naming the ready call "--force-with-lease=<branch>:<expected commit>" as the allowed call, and nothing was pushed
      # src: extension/tools/act.ts:115-121

    Scenario: A lease with the expected value is not plain force
      Given a git repository at cwd with HEAD at commit abc123def
      When the model calls eval-act with {"action": "git-push", "args": ["origin", "main", "--force-with-lease=main:abc123"]}
      Then the push proceeds to the HEAD check instead of the force refusal, and the preview mentions the lease as "overwrite protection"
      # src: extension/tools/act.ts:134-141

    Scenario: Failed trial push is refused with its error
      Given "git push --dry-run" fails with stderr "rejected non-fast-forward"
      When the model calls eval-act with {"action": "git-push", "args": ["origin", "main"]}
      Then the result is a refusal 'REFUSED HOST: the trial push failed: rejected non-fast-forward. Call: eval-act {"action": "git-push", ... , "confirm": "confirm"}', and nothing was pushed
      # src: extension/tools/act.ts:136-142

    Scenario: The current commit cannot be determined
      Given the working directory is not a git repository
      When the model calls eval-act with {"action": "git-push", "args": ["origin", "main"]}
      Then the result is a refusal 'REFUSED HOST: the current commit could not be determined in "<working directory>". Call: eval-act {"action": "git-push", "args": ["origin", "main"], "cwd": "<absolute path of the repository>", "confirm": "confirm"}', and nothing was pushed
      # src: extension/tools/act.ts:124

    Scenario: A repository outside the working directory is named by cwd
      Given the session works in /tmp and the repository is /work/repo
      When the model calls eval-act with {"action": "git-push", "args": "origin main", "cwd": "/work/repo", "confirm": "confirm"}
      Then git runs in /work/repo: rev-parse HEAD, the trial push, then the push
      # src: extension/tools/act.ts:295

    Scenario: Arguments handed over as one JSON array string are split into words
      Given the host hands the nested array of a call over as one string
      When the model calls eval-act with {"action": "git-push", "args": "[\"origin\",\"main\"]", "confirm": "confirm"}
      Then the trial push receives the words origin and main separately
      # src: extension/tools/act.ts:45

    Scenario: Confirmed push fails on the remote
      Given the trial push succeeds but the confirmed push fails with stderr "connection refused"
      When the model calls eval-act with {"action": "git-push", "args": ["origin", "main"], "confirm": "confirm"}
      Then the result is a refusal 'REFUSED HOST: the push failed: connection refused. Call: eval-act {"action": "git-push", ... , "confirm": "confirm"}', and the remote was not changed
      # src: extension/tools/act.ts:151-157

  Rule: chezmoi apply

    Scenario: Normal path previews the changes without confirm
      Given chezmoi with pending changes to the home directory
      When the model calls eval-act with {"action": "chezmoi-apply"}
      Then the result starts with "Preview." and includes the trimmed "chezmoi diff" output, the rollback path "chezmoi apply --reverse <target>", and the instruction to repeat with confirm="confirm", and no home file changed
      # src: extension/tools/act.ts:176-182

    Scenario: Confirmed apply writes the changes
      Given "chezmoi diff" and "chezmoi apply --dry-run --verbose" both succeed
      When the model calls eval-act with {"action": "chezmoi-apply", "confirm": "confirm"}
      Then "chezmoi apply --verbose" runs with a 60 second timeout and the result is "Changes applied." followed by trimmed output
      # src: extension/tools/act.ts:183-190

    Scenario: chezmoi diff fails
      Given "chezmoi diff" exits non-zero with stderr "source state error"
      When the model calls eval-act with {"action": "chezmoi-apply"}
      Then the result is a refusal 'REFUSED HOST: chezmoi diff failed: source state error. Call: eval-act {"action": "chezmoi-apply", "args": [], "confirm": "confirm"}', and no home file changed
      # src: extension/tools/act.ts:162-175

    Scenario: The trial apply fails
      Given "chezmoi diff" succeeds but "chezmoi apply --dry-run --verbose" exits non-zero
      When the model calls eval-act with {"action": "chezmoi-apply"}
      Then the result is a refusal 'REFUSED HOST: the trial apply failed: ...' with the ready call carrying confirm="confirm", and no home file changed
      # src: extension/tools/act.ts:169-175

    Scenario: Confirmed apply fails
      Given both preview steps succeed but "chezmoi apply --verbose" exits non-zero
      When the model calls eval-act with {"action": "chezmoi-apply", "confirm": "confirm"}
      Then the result is a refusal 'REFUSED HOST: the apply failed: ...' with the ready call carrying confirm="confirm"
      # src: extension/tools/act.ts:184-190

  Rule: pacman

    Scenario: Without confirm the pacman call is refused and no pacman command runs
      Given an omp session and the package "ripgrep" named in the call
      When the model calls eval-act with {"action": "pacman", "args": ["-S", "ripgrep"]}
      Then the result is a refusal 'REFUSED STATE: the owner's consent through ask is missing' whose ready call carries the original args and confirm="confirm", and no pacman command ran
      # src: extension/tools/act.ts:203-208

    Scenario: With confirm the pacman command runs
      Given the owner consented to installing ripgrep
      When the model calls eval-act with {"action": "pacman", "args": ["-S", "ripgrep"], "confirm": "confirm"}
      Then the original pacman command runs with a 120 second timeout and the result is "pacman finished." followed by trimmed output
      # src: extension/tools/act.ts:210-217

    Scenario: Pacman failure after confirm is refused with the command repeated
      Given the owner consented but the pacman command exits non-zero with stderr "failed to synchronize databases"
      When the model calls eval-act with {"action": "pacman", "args": ["-S", "ripgrep"], "confirm": "confirm"}
      Then the result is a refusal 'REFUSED HOST: pacman failed: failed to synchronize databases. Call: eval-act {"action": "pacman", ... , "confirm": "confirm"}', and the package is not installed
      # src: extension/tools/act.ts:214-219

    Scenario: Pacman without a package name is refused
      Given pacman is installed on the machine
      When the model calls eval-act with {"action": "pacman", "args": ["-Syu"]}
      Then the result is a refusal 'REFUSED ARGS: no pacman package is named. Call: eval-act {"action": "pacman", "args": ["-S", "<package>"], "confirm": "confirm"}', and no pacman command ran
      # src: extension/tools/act.ts:199-201

  Rule: rm

    Scenario: Without confirm paths move into the session sandbox instead of being deleted
      Given a file "notes.txt" at an absolute path outside the sandbox
      When the model calls eval-act with {"action": "rm", "args": ["<absolute path>/notes.txt"]}
      Then the file is gone from its old path but not deleted: it sits at <sandbox root>/removed/notes.txt, and no rm command ran
      And the result says the files were not removed but moved into the session sandbox, lists {"moved": [{"from": "<old path>", "to": "<new path>"}], names the rollback path "mv <new path> <old path>" and the way to repeat irreversibly with confirm="confirm"
      # src: extension/tools/act.ts:240-260

    Scenario: With confirm the rm command runs
      Given the owner confirmed the removal
      When the model calls eval-act with {"action": "rm", "args": ["/tmp/a.txt"], "confirm": "confirm"}
      Then "rm -rf /tmp/a.txt" runs at cwd with a 30 second timeout and the result is "Removed: /tmp/a.txt."
      # src: extension/tools/act.ts:232-238

    Scenario: Empty args are refused with a ready call
      Given no path to remove is given
      When the model calls eval-act with {"action": "rm", "args": []}
      Then the result is a refusal 'REFUSED ARGS: no paths to remove are given' whose ready call is "rm" with the argument "<absolute path to a file>" and confirm="confirm", and no command ran
      # src: extension/tools/act.ts:229-231

  Rule: reason field for privileged skill scripts

    Scenario: A non-empty reason lets privileged calls inside the script run
      Given the owner asked for the action in their request
      When the model calls eval-run with a skill command whose script contains "sudo id" and {"reason": "<the owner request>"}
      Then the command proceeds without the "Refused: the skill script ... contains a forbidden call" refusal
      # src: extension/tools/run.ts:167

    Scenario: Without a reason the static screen refuses and names the reason field
      Given the command call carries no reason or an empty string
      When the model calls eval-run with a skill command whose script contains a blocked call at line 12
      Then the result is a refusal "Refused: the skill script <script> contains a forbidden call." followed by "- line 12: <reason> Allowed call: <alternative>."
      And the refusal names the non-empty "reason" field quoting the owner's request as the way to allow privileged calls
      And the script did not run
      # src: extension/tools/run.ts:169

    Scenario: Mass kill by name inside a script is refused even with a reason
      Given the command call carries a non-empty reason
      When the model calls eval-run with a skill command whose script contains "pkill chrome" on line 3
      Then the result is a refusal naming line 3 and the script did not run
      # src: extension/tools/run.ts:168

  Rule: dispatch and infrastructure errors

    Scenario: Unknown action is refused with the action list
      Given no mutating action has started yet
      When the model calls eval-act with {"action": "reboot"}
      Then the result is a refusal 'REFUSED ARGS: unknown action "reboot"; allowed: git-push, chezmoi-apply, pacman, rm' whose ready call carries confirm="confirm" and no command ran
      # src: extension/tools/act.ts:288-297

    Scenario: An internal error is reported as a refusal
      Given the action handler throws an unexpected exception
      When the model calls eval-act with {"action": "git-push", "args": ["origin", "main"]}
      Then the result is a refusal 'REFUSED INTERNAL: the action failed with an internal error: <message>. Call: eval-act {"action": "git-push", "args": []}' and no state changed
      # src: extension/tools/act.ts:307-309
