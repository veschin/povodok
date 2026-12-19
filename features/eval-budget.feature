Feature: Budget grant
  eval-budget stores a justified resource grant for the session and returns the recomputed verdict.

  Rule: Justification
    Scenario: A request without a reason is refused
      Given an omp session with no grant stored yet
      When the model calls eval-budget with {"ram_gb": "8", "reason": ""}
      Then the result is a refusal 'REFUSED POLICY: no justification given. Call: eval-budget {"reason": "<why the project needs more resources>"}'
      And no grant is stored for the session
      # src: extension/tools/budget.ts:47-54

    Scenario: A whitespace-only reason is refused like a missing one
      Given an omp session with no grant stored yet
      When the model calls eval-budget with {"reason": "   "}
      Then the result is the no-justification error and no grant is stored
      # src: extension/tools/budget.ts:47

    Scenario: A missing reason reaches the tool instead of the host schema
      Given the tool is registered through the proxy entry, where no argument is required by the schema
      When the model calls eval-budget with {}
      Then the call reaches the tool and the answer is the REFUSED POLICY line with the ready call
      # src: extension/index.ts:38

    Scenario: A justified request is accepted
      Given an omp session with no grant stored yet
      When the model calls eval-budget with {"ram_gb": "8", "reason": "linking the kernel needs more memory"}
      Then the grant with that reason is stored for the session
      And the answer is a JSON object with profile, budget and reasons
      # src: extension/tools/budget.ts:60

  Rule: Parsing the request
    Scenario: A non-numeric ram_gb is dropped silently
      Given an omp session with a default budget
      When the model calls eval-budget with {"ram_gb": "eight", "reason": "build"}
      Then the stored grant has no ramMb field but keeps the reason
      # src: extension/tools/budget.ts:24

    Scenario: A non-positive thread count is dropped
      Given an omp session with a default budget
      When the model calls eval-budget with {"threads": "0", "reason": "build"}
      Then the stored grant has no threads field
      # src: extension/tools/budget.ts:24

    Scenario: ram_gb is converted to megabytes
      Given an omp session with a default budget
      When the model calls eval-budget with {"ram_gb": "8", "reason": "build"}
      Then the stored grant has ramMb 8192
      # src: extension/tools/budget.ts:58

    Scenario: The gpu flag accepts boolean strings
      Given an omp session with a default budget
      When the model calls eval-budget with {"gpu": "true", "reason": "training"}
      Then the stored grant has gpu true
      # src: extension/tools/budget.ts:61

    Scenario: An unparseable gpu value is dropped
      Given an omp session with a default budget
      When the model calls eval-budget with {"gpu": "yes", "reason": "training"}
      Then the stored grant has no gpu field
      # src: extension/tools/budget.ts:59

  Rule: Grant clamping in the full profile
    Scenario: The granted ram is clamped to 32768 MB
      Given the user is away so the profile is full
      When the model calls eval-budget with {"ram_gb": "64", "reason": "huge dataset"}
      Then budget.ramMb is 32768, not 65536
      # src: src/budget.ts:108

    Scenario: The granted ram never drops below the profile budget
      Given the user is away with 16384 MB available so the profile budget is 8192 MB
      When the model calls eval-budget with {"ram_gb": "2", "reason": "small build"}
      Then budget.ramMb stays at 8192
      # src: src/budget.ts:108

    Scenario: The granted threads are clamped to one core less than the host has
      Given the user is away on an 8-core host
      When the model calls eval-budget with {"threads": "16", "reason": "parallel tests"}
      Then budget.threads is 7, not 16
      # src: src/budget.ts:105

    Scenario: The grant can enable the GPU in the full profile
      Given the user is away and budget.gpu is false
      When the model calls eval-budget with {"gpu": true, "reason": "cuda build"}
      Then budget.gpu becomes true
      # src: src/budget.ts:115

  Rule: Grant limited by presence
    Scenario: The grant is refused while the user is still
      Given the user has been idle beyond the active window so the profile is limited
      When the model calls eval-budget with {"ram_gb": "16", "reason": "big build"}
      Then budget.ramMb stays at the limited value
      And reasons contain "full budget unavailable: user is still"
      # src: src/budget.ts:115

    Scenario: The grant is applied while the user is away
      Given the monitors are off so the profile is full
      When the model calls eval-budget with {"ram_gb": "16", "reason": "big build"}
      Then budget.ramMb is 16384 and reasons contain "budget granted: big build"
      # src: src/budget.ts:114

    Scenario: A grant never lifts the minimal profile
      Given a game is running so the profile is minimal
      When the model calls eval-budget with {"ram_gb": "16", "reason": "build"}
      Then budget.ramMb stays at the minimal value and reasons contain "full budget unavailable: user is active"
      # src: src/budget.ts:115

  Rule: Grant persistence and reuse
    Scenario: The grant persists in the verdict store for the session
      Given an omp session identified by its session id
      When the model calls eval-budget with {"ram_gb": "16", "reason": "build"}
      Then setGrant is called with the session id and the grant
      And the verdict cache for the session is invalidated
      # src: src/verdict.ts:64

    Scenario: A later tool call sees the granted budget
      Given eval-budget stored a 16 GB grant for the session
      When the command tool or the session policy reads the verdict for that session
      Then the verdict carries budget.ramMb 16384 with reason "budget granted: build"
      # src: src/verdict.ts:60

    Scenario: A repeated grant replaces the previous one
      Given eval-budget stored a 16 GB grant with reason "build" for the session
      When the model calls eval-budget with {"ram_gb": "8", "reason": "smaller is enough"}
      Then the session grant has ramMb 8192 and the old grant is gone
      # src: src/verdict.ts:64

  Rule: Grant expiry
    Scenario: A stored grant carries an expiry 600 s after it was issued
      Given an omp session with no grant stored yet
      When the model calls eval-budget at time 1000000 with {"reason": "build"}
      Then the stored grant has expires_at 1600000
      # src: extension/tools/budget.ts:56

    Scenario: A grant applies one millisecond before its expiry
      Given the user is away so the profile is full
      When the budget is computed at 599999 ms for a grant with expires_at 600000
      Then budget carries the granted values and reasons contain "budget granted"
      # src: src/budget.ts:102

    Scenario: A grant does not apply at its expiry timestamp
      Given the user is away so the profile is full
      When the budget is computed at 600000 ms for a grant with expires_at 600000
      Then budget keeps the profile defaults and reasons contain "grant expired"
      # src: src/budget.ts:119

    Scenario: A repeated request refreshes the expiry
      Given eval-budget stored a grant issued at time 1000000 for the session
      When the model calls eval-budget again at time 1500000
      Then the stored grant has expires_at 2100000 and the new reason
      # src: extension/tools/budget.ts:54
