Feature: Session sandbox
  eval-sandbox manages the session workspace: small files in tmpfs, large ones on disk behind a symlink.

  Rule: Path
    Scenario: The path action returns the tmpfs root, disk dir and big symlink
      Given a session with id "abcdef1234567890"
      When the model calls eval-sandbox with {"action": "path"}
      Then the answer lists root /tmp/omp-sandbox/abcdef1234567890, disk ~/.cache/omp-sandbox/abcdef1234567890 and big root/big
      And both directories exist with the big symlink pointing at the disk dir
      # src: src/sandbox.ts:30

    Scenario: An unknown action falls back to path
      Given an omp session with its sandbox id
      When the model calls eval-sandbox with {"action": "explode"}
      Then the answer is the same three-line path report, not an error
      # src: extension/tools/sandbox.ts:74

    Scenario: Omitting the action defaults to path
      Given an omp session with its sandbox id
      When the model calls eval-sandbox with {}
      Then the answer is the path report
      # src: extension/tools/sandbox.ts:73

    Scenario: A second session gets another sandbox path
      Given session A with id "abcdef1234567890" already has a sandbox
      When the model calls eval-sandbox with {"action": "path"} from session "1234567890abcdef"
      Then the returned root is /tmp/omp-sandbox/1234567890abcdef, different from session A's
      # src: src/sandbox.ts:26

    Scenario: Two sessions sharing the first eight characters get different paths
      Given session A with id "abcdef1234567890" has a sandbox
      When session B with id "abcdef12ffffffff" requests its path
      Then it receives the root /tmp/omp-sandbox/abcdef12ffffffff and the disk dir ~/.cache/omp-sandbox/abcdef12ffffffff, different from session A's
      And session A's workspace is untouched
      # src: src/sandbox.ts:26

  Rule: Status
    Scenario: Status reports tmpfs and disk usage against the budget
      Given the session sandbox holds 10 MB in tmpfs and 5 MB on disk
      And the verdict budget is 8192 MB ram
      When the model calls eval-sandbox with {"action": "status"}
      Then the answer lists root, ramBytes, diskBytes, budgetBytes 8589934592 and overBudget no
      # src: src/sandbox.ts:68

    Scenario: Status flags over-budget tmpfs use
      Given the verdict budget is 4096 MB ram and tmpfs holds more than that
      When the model calls eval-sandbox with {"action": "status"}
      Then the answer reports overBudget yes
      # src: src/sandbox.ts:68

    Scenario: Exactly at the budget is not over budget
      Given tmpfs usage equals budgetBytes exactly
      When the model calls eval-sandbox with {"action": "status"}
      Then the answer reports overBudget no
      # src: src/sandbox.ts:68

    Scenario: Status creates the sandbox if it does not exist yet
      Given the session has no sandbox yet
      When the model calls eval-sandbox with {"action": "status"}
      Then the tmpfs root and disk dir are created and reported with zero bytes
      # src: src/sandbox.ts:30

  Rule: Spill
    Scenario: A directory heavier than 64 MB moves to disk behind a symlink
      Given the sandbox contains directory "build" of 70 MB in tmpfs
      When the model calls eval-sandbox with {"action": "spill"}
      Then the answer is "Moved to big: big/build"
      And build now lives in the disk dir with a symlink at its old tmpfs path
      # src: extension/tools/sandbox.ts:29

    Scenario: A directory exactly 64 MB is spilled
      Given the sandbox contains directory "build" of exactly 67108864 bytes
      When the model calls eval-sandbox with {"action": "spill"}
      Then build is moved because the threshold test is strict less-than
      # src: extension/tools/sandbox.ts:40-59

    Scenario: A directory one byte under the threshold stays in tmpfs
      Given the sandbox contains directory "build" of 67108863 bytes
      When the model calls eval-sandbox with {"action": "spill"}
      Then the answer is "No heavy directories, nothing to move" and build stays in tmpfs
      # src: extension/tools/sandbox.ts:48-49

    Scenario: Small directories and files stay in tmpfs
      Given the sandbox contains a 1 MB directory and a 100 MB file at the top level
      When the model calls eval-sandbox with {"action": "spill"}
      Then the answer is "No heavy directories, nothing to move" because only directories spill
      # src: extension/tools/sandbox.ts:45-47

    Scenario: The big symlink itself is never spilled
      Given the sandbox root already has the big symlink
      When the model calls eval-sandbox with {"action": "spill"}
      Then the entry "big" is skipped and the symlink is untouched
      # src: extension/tools/sandbox.ts:37

    Scenario: An already-spilled directory is skipped
      Given directory "build" in the sandbox is a symlink to the disk dir
      When the model calls eval-sandbox with {"action": "spill"}
      Then the answer is "No heavy directories, nothing to move" and no double move happens
      # src: extension/tools/sandbox.ts:40

    Scenario: A cross-device move falls back to copy then remove
      Given /tmp/omp-sandbox and ~/.cache/omp-sandbox are different filesystems
      When the model calls eval-sandbox with {"action": "spill"} on a heavy directory
      Then the rename failing with EXDEV leads to a recursive copy and the tmpfs source is removed
      # src: extension/tools/sandbox.ts:20

    Scenario: Spill targets on disk replace stale leftovers
      Given the disk dir already holds an old "build" directory
      When the model calls eval-sandbox with {"action": "spill"} on a heavy "build"
      Then the stale disk copy is removed before the new one is moved in
      # src: extension/tools/sandbox.ts:43

    Scenario: Directory size walking ignores vanished entries and caps entries
      Given a directory whose entries vanish between listing and stat
      When the model calls eval-sandbox with {"action": "spill"}
      Then the walk skips the vanished entry instead of failing
      # src: src/sandbox.ts:41

    Scenario: Symlinks inside a measured directory are not followed
      Given directory "build" contains a symlink to an 80 MB tree outside it
      When the model calls eval-sandbox with {"action": "spill"}
      Then only real bytes count, so "build" is not spilled for the linked tree
      # src: src/sandbox.ts:56

  Rule: Clean
    Scenario: Clean removes the tmpfs root and the disk dir
      Given the session sandbox exists in tmpfs and on disk
      When the model calls eval-sandbox with {"action": "clean"}
      Then the answer is "Workspace removed"
      And /tmp/omp-sandbox/abcdef1234567890 and ~/.cache/omp-sandbox/abcdef1234567890 are gone
      # src: src/sandbox.ts:75

    Scenario: Clean of a missing sandbox succeeds silently
      Given the session has no sandbox
      When the model calls eval-sandbox with {"action": "clean"}
      Then the answer is "Workspace removed" with no error
      # src: src/sandbox.ts:75

    Scenario: Clean of a sandbox with running jobs is refused
      Given a background job of this session still writes into the sandbox
      When the model calls eval-sandbox with {"action": "clean"}
      Then the answer is a refusal 'REFUSED STATE: background jobs still run: <job ids>. Call: eval-sandbox {"action": "clean"}' naming the job id, and the tmpfs root and disk dir still exist
      # src: extension/tools/sandbox.ts:87-95

    Scenario: Clean proceeds after the jobs are done
      Given the session has no running background jobs
      When the model calls eval-sandbox with {"action": "clean"}
      Then the answer is "Workspace removed" and both workspace directories are gone
      # src: extension/tools/sandbox.ts:96-99
