Feature: Bounded search
  eval-rg runs ripgrep over one absolute project root with hard argument
  limits: paged output, a per-file size cap, a depth cap, a timeout and a
  bounded output buffer. Refusals always name a ready valid command.

  Rule: Request validation
    The pattern must be non-empty and the root must be an absolute,
    existing project directory that is not the filesystem root or the home
    directory. Every refusal names a valid example command.

    Scenario: A normal search over a project directory succeeds
      Given the root /home/user/project/src exists
      When eval-rg is called with {"pattern": "export", "root": "/home/user/project/src"}
      Then the answer is a summary line {"matches": <n>, "shown": <n>, "skipped": 0, "more": <bool>, "code": 0, "ms": <elapsed>} followed by the matched lines
      # src: extension/tools/rg.ts:158

    Scenario: An empty pattern is refused with a valid command
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "  ", "root": "/home/user/project/src"}
      Then the answer is an error "REFUSED ARGS: the search pattern is empty. Call: eval-rg -j '{\"pattern\": \"export\", \"root\": \"/home/user/project/src\"}'"
      And rg was never started
      # src: extension/tools/rg.ts:37

    Scenario: An empty pattern with an empty root uses the fixed example
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "", "root": ""}
      Then the refusal quotes the built-in example root /home/user/project/src
      # src: extension/tools/rg.ts:36

    Scenario: A relative root is refused
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "x", "root": "src"}
      Then the answer is an error "REFUSED ARGS: the search root must be an absolute path, got \"src\". Call: eval-rg -j '{\"pattern\": \"x\", \"root\": \"/home/user/project/src\"}'"
      And rg was never started
      # src: extension/tools/rg.ts:45

    Scenario: The filesystem root is refused as too broad
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "x", "root": "/"}
      Then the answer is an error "REFUSED ARGS: the root \"/\" is too broad; name a project directory. Call: eval-rg -j '{\"pattern\": \"x\", \"root\": \"/home/user/project/src\"}'"
      And rg was never started
      # src: extension/tools/rg.ts:43

    Scenario: The home directory is refused as too broad
      Given the user's home is /home/user
      When eval-rg is called with {"pattern": "x", "root": "/home/user"}
      Then the answer is an error saying the root is "too broad" and naming a project directory instead
      And rg was never started
      # src: extension/tools/rg.ts:43

    Scenario: A root that does not exist is refused
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "x", "root": "/nonexistent/povodok-xyz"}
      Then the answer is an error "REFUSED ARGS: the root \"/nonexistent/povodok-xyz\" does not exist. Call: eval-rg -j '{\"pattern\": \"x\", \"root\": \"/nonexistent/povodok-xyz\"}'"
      And rg was never started
      # src: extension/tools/rg.ts:46

  Rule: rg arguments
    Every invocation pins the output format and the resource caps; the
    pattern is always passed with --regexp, never as a free positional.

    Scenario: Base argument order with fixed strings and smart case by default
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "export", "root": "/home/user/project/src"}
      Then rg runs with --line-number --no-heading --color never --max-filesize 2M --smart-case --fixed-strings --max-count 20 --max-depth 12 --regexp export /home/user/project/src
      # src: extension/tools/rg.ts:79

    Scenario: case true forces case-sensitive matching
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "Export", "root": "/home/user/project/src", "case": true}
      Then rg runs without --smart-case so only exact-case matches are returned
      # src: extension/tools/rg.ts:79

    Scenario: fixed false enables regex mode
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "a.b", "root": "/home/user/project/src", "fixed": false}
      Then rg runs without --fixed-strings so metacharacters in the pattern are interpreted
      # src: extension/tools/rg.ts:81

    Scenario: A pattern with regex metacharacters is safe in fixed mode
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "a.b(c)*", "root": "/home/user/project/src"}
      Then rg receives the pattern verbatim after --fixed-strings --regexp, so the dots and stars match literally
      # src: extension/tools/rg.ts:81

    Scenario: patterns runs several patterns in one scan
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "unused", "root": "/home/user/project/src", "patterns": ["a.b(c)*", "export"]}
      Then rg runs once with --regexp "a.b(c)*" --regexp export and the root
      # src: extension/tools/rg.ts:89

    Scenario: files mode lists files instead of matching lines
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "files": true}
      Then rg runs with --files and the root, and without --regexp
      # src: extension/tools/rg.ts:85

    Scenario: The per-file size cap is 2M and the depth cap is 12
      Given a root containing a 10 MB log and nesting deeper than 12 levels
      When eval-rg is called with {"pattern": "x", "root": "<that root>"}
      Then rg runs with --max-filesize 2M and --max-depth 12 so oversized and deeply buried files are skipped without error
      # src: extension/tools/rg.ts:77

    Scenario: around adds context lines with absolute line numbers
      Given rg produces one match at line 10 of f.ts with one line before and after
      When eval-rg is called with {"pattern": "hit", "root": "/home/user/project/src", "around": 1}
      Then rg runs with --context 1 and the body shows "f.ts:9- before", "f.ts:10: hit" and "f.ts:11- after" while matches counts only 1
      # src: extension/tools/rg.ts:81

    Scenario: around 0 adds no context flag
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "around": 0}
      Then rg runs without --context
      # src: extension/tools/rg.ts:81

    Scenario: A negative around is clamped to 0
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "around": -4}
      Then rg runs without --context
      # src: extension/tools/rg.ts:146

    Scenario: glob is passed to rg together with count_only
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "count_only": true, "glob": "!tests/**"}
      Then rg runs with --count and --glob "!tests/**" and without --max-count
      # src: extension/tools/rg.ts:83

    Scenario: count_only passes --count and drops --max-count
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "count_only": true}
      Then rg runs with --count and without --max-count so counts are never capped
      # src: extension/tools/rg.ts:83

  Rule: Per-file cap
    per_file caps how many matches rg collects per file via --max-count
    (default 20, clamp 1..500) and the summary ranks files by match count.

    Scenario: Default per_file of 20
      Given eval-rg is registered with an injected runner
      When eval-rg is called without per_file
      Then rg runs with --max-count 20
      # src: extension/tools/rg.ts:147

    Scenario: per_file caps matches per file
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "per_file": 7}
      Then rg runs with --max-count 7 and the summary ranks files by match count
      # src: extension/tools/rg.ts:147

    Scenario: per_file 1 still returns the first match of every file
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "per_file": 1}
      Then rg runs with --max-count 1
      # src: extension/tools/rg.ts:148

    Scenario: per_file is clamped to 1..500
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "per_file": 9999}
      Then rg runs with --max-count 500
      # src: extension/tools/rg.ts:149

  Rule: Paging and limits
    Output is paged: limit is how many lines are shown (default 20, clamp
    1..500), skip shifts the window, and "more" says whether another page
    exists.

    Scenario: skip shifts the page and sets more
      Given rg would produce 8 matching lines
      When eval-rg is called with {"pattern": "line", "root": "/home/user/project/src", "limit": 3, "skip": 2}
      Then the summary is {"matches": 8, "shown": 3, "skipped": 2, "more": true, "code": 0}
      And the body starts at the third matching line
      # src: extension/tools/rg.ts:188

    Scenario: no more beyond the last page
      Given rg produces 2 matching lines
      When eval-rg is called with {"pattern": ".", "root": "/home/user/project/src", "limit": 20}
      Then the summary says more false
      # src: extension/tools/rg.ts:190

    Scenario: A limit above 500 is clamped to 500
      Given rg would produce 600 matching lines
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "limit": 10000}
      Then the summary reports shown 500 with next_page 500
      # src: extension/tools/rg.ts:140

    Scenario: A limit below 1 is clamped to 1
      Given rg would produce 8 matching lines
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "limit": 0}
      Then the summary reports shown 1
      # src: extension/tools/rg.ts:140

    Scenario: A negative skip is clamped to 0
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "skip": -5}
      Then the summary reports skipped 0 and the page starts at the first line
      # src: extension/tools/rg.ts:141

    Scenario: Cut matches carry next_page, next and tokens_saved
      Given rg would produce 8 matching lines
      When eval-rg is called with {"pattern": "line", "root": "/home/user/project/src", "limit": 3}
      Then the summary carries next_page 3, next naming eval-rg with page 3, and tokens_saved equal to estimateTokens of the five hidden lines
      # src: extension/tools/rg.ts:232

    Scenario: An uncut result names the first file at its first match in next
      Given rg produces matches in two files with no page cut
      When eval-rg is called with {"pattern": "hit", "root": "/home/user/project/src", "limit": 20}
      Then the summary carries next "read a.ts:1" opening the first file at its first match
      # src: extension/tools/rg.ts:239

    Scenario: No matches leaves next absent
      Given rg produces no matches
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src"}
      Then the summary has no next field
      # src: extension/tools/rg.ts:237

    Scenario: page continues from the next_page cursor
      Given rg would produce 8 matching lines
      When eval-rg is called with {"pattern": "line", "root": "/home/user/project/src", "limit": 3, "page": 3}
      Then the summary reports skipped 3 and shown 3 with next_page 6, and the body starts at the fourth matching line
      # src: extension/tools/rg.ts:117

    Scenario: Nothing is cut leaves next_page absent and tokens_saved 0
      Given rg produces 2 matching lines
      When eval-rg is called with {"pattern": ".", "root": "/home/user/project/src", "limit": 20}
      Then the summary has no next_page field and reports tokens_saved 0
      # src: extension/tools/rg.ts:160

  Rule: Per-file summary
    Before the matches the answer carries a per-file summary: one
    "file: count" line per file with matches, sorted by count descending,
    at most 20 files followed by "and N more files". summary_only: true
    returns only the meta line and the summary.

    Scenario: The summary lists file counts before the matches
      Given rg produces matches in two files
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src"}
      Then the answer starts with the meta line reporting the total file count, followed by "file: count" lines sorted by count descending, followed by the matched lines
      # src: extension/tools/rg.ts:147

    Scenario: More than 20 files are capped with an "and N more files" line
      Given rg matches in 25 files
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src"}
      Then the summary lists exactly 20 "file: count" lines and then "and 5 more files"
      # src: extension/tools/rg.ts:151

    Scenario: summary_only returns only the summary
      Given rg produces matches in two files
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "summary_only": true}
      Then the answer is the meta line followed by the "file: count" lines and no matched lines
      # src: extension/tools/rg.ts:164

    Scenario: files mode has no per-file summary
      Given the root /home/user/project/src has files with matches
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "files": true}
      Then the meta line reports files 0 and the body is the plain file list
      # src: extension/tools/rg.ts:144

  Rule: Patterns in one scan
    patterns: ["a", "b"] searches several patterns in a single rg scan via
    repeated --regexp flags; the meta line reports hit counts per pattern.

    Scenario: The meta line reports counts per pattern
      Given rg produces match lines containing alpha and beta
      When eval-rg is called with {"pattern": "unused", "root": "/home/user/project/src", "patterns": ["alpha", "beta"]}
      Then the meta line carries patterns {"alpha": 2, "beta": 2} counting every match line each pattern hits
      # src: extension/tools/rg.ts:228

    Scenario: Pattern counts respect regex mode
      Given rg produces one line matching the regex foo\\d+ and one that does not
      When eval-rg is called with {"pattern": "unused", "root": "/home/user/project/src", "patterns": ["foo\\d+"], "fixed": false}
      Then the meta line carries patterns {"foo\\d+": 1}
      # src: extension/tools/rg.ts:225

    Scenario: Metacharacters in patterns count literally in fixed mode
      Given rg produces one literal "a.b(c)*" line and one "abc" line
      When eval-rg is called with {"pattern": "unused", "root": "/home/user/project/src", "patterns": ["a.b(c)*"]}
      Then the meta line carries patterns {"a.b(c)*": 1}
      # src: extension/tools/rg.ts:223

    Scenario: An empty pattern among patterns is refused
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "patterns": ["a", "  "]}
      Then the answer is an error "REFUSED ARGS: every entry in patterns must be a non-empty string. Call: eval-rg -j '{\"pattern\": \"a\", \"root\": \"/home/user/project/src\"}'"
      # src: extension/tools/rg.ts:128

    Scenario: An empty patterns array is refused
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "patterns": []}
      Then the answer is an error "REFUSED ARGS: every entry in patterns must be a non-empty string. Call: eval-rg -j '{\"pattern\": \"export\", \"root\": \"/home/user/project/src\"}'"
      # src: extension/tools/rg.ts:128

  Rule: Relative paths
    Every printed file path is relative to root: match lines, context
    lines, count output, the files list and the per-file ranking. Text
    that is not a path is left untouched; the absolute root stays only in
    the arguments and in ready-call refusals.

    Scenario: Match lines are printed relative to root
      Given rg produces matches under /home/user/project/src
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src"}
      Then the body lines look like "src/x.ts:12:..." and no line starts with the absolute root
      # src: extension/tools/rg.ts:188

    Scenario: Context lines are printed relative to root
      Given rg produces one match with one line of context around it
      When eval-rg is called with {"pattern": "hit", "root": "/home/user/project/src", "around": 1}
      Then the body lines look like "src/f.ts:9- before", "src/f.ts:10: hit" and "src/f.ts:11- after"
      # src: extension/tools/rg.ts:188

    Scenario: Count output, the files list and the ranking are relative to root
      Given rg reports counts and files under the root
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "count_only": true}
      Then the "file: count" lines are relative to root and the next field names a relative path
      # src: extension/tools/rg.ts:167

    Scenario: Match content that mentions the root path is not altered
      Given rg produces a match line whose text contains the absolute root
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src"}
      Then only the leading path prefix is stripped and the content keeps the root verbatim
      # src: extension/tools/rg.ts:65

  Rule: Glob filters
    glob is a string or an array of strings; every entry is passed to rg as
    its own --glob flag, so include and exclude globs compose.

    Scenario: A glob string passes one --glob
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "glob": "!tests/**"}
      Then rg runs with --glob "!tests/**"
      # src: extension/tools/rg.ts:90

    Scenario: A glob array passes one --glob per entry in order
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "glob": ["!tests/**", "!vendor/**", "!docs/**"]}
      Then rg runs with --glob "!tests/**" --glob "!vendor/**" --glob "!docs/**" before the root
      # src: extension/tools/rg.ts:90

    Scenario: Glob exclusions narrow a real search to project sources
      Given the root contains tests, vendor and docs directories with matching text
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "glob": ["!tests/**", "!vendor/**", "!docs/**"]}
      Then no reported path starts with tests/, vendor/ or docs/
      # src: extension/tools/rg.ts:90

  Rule: Unknown parameters
    Unknown top-level parameters are refused with the list of valid keys,
    naming a ready valid command.

    Scenario: An unknown parameter is refused with valid keys listed
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "bogus": 1}
      Then the answer is an error starting "REFUSED ARGS: unknown parameter \"bogus\"" and naming all valid parameters
      And rg was never started
      # src: extension/tools/rg.ts:140

  Rule: Count-only mode
    count_only: true returns per-file match counts ranked by count plus the
    total in the meta line, with no match lines.

    Scenario: count_only reports per-file counts and the total
      Given rg --count reports a.ts with 3 matches and b.ts with 1
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "count_only": true}
      Then the meta line is {"matches": 4, "shown": 0, "more": false, "files": 2, "tokens_saved": 0} followed by "a.ts: 3" and "b.ts: 1" and no match lines
      # src: extension/tools/rg.ts:167

    Scenario: count_only names the top file in next
      Given rg --count reports a.ts with 9 matches and b.ts with 5
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "count_only": true}
      Then the summary carries next "read a.ts"
      # src: extension/tools/rg.ts:182

    Scenario: count_only with more than 20 files caps the list and counts tokens_saved
      Given rg --count reports 25 files with 2 matches each
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "count_only": true}
      Then the body lists exactly 20 "file: count" lines, then "and 5 more files", and the meta line's tokens_saved equals estimateTokens of the five hidden lines
      # src: extension/tools/rg.ts:177

  Rule: Timeout and failures
    The search runs under a timeout (default 10000 ms) inside a bounded
    output buffer; a failed start is a refusal naming the retry, while a
    nonzero rg exit (for example no matches) is still a normal summary.

    Scenario: Default timeout is 10000 ms
      Given eval-rg is registered with an injected runner
      When eval-rg is called without timeout_s
      Then the runner options carry timeoutMs 10000 and cwd is the session cwd
      # src: extension/tools/rg.ts:124

    Scenario: timeout_s is passed to the runner in milliseconds
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "timeout_s": 2}
      Then the runner options carry timeoutMs 2000
      # src: extension/tools/rg.ts:124

    Scenario: A non-positive or non-finite timeout_s falls back to 10000 ms
      Given eval-rg is registered with an injected runner
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "timeout_s": 0}
      Then the runner options carry timeoutMs 10000
      # src: extension/tools/rg.ts:124

    Scenario: rg exceeding the timeout yields the bounded output that exists
      Given rg is killed by the runner at the timeout
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src", "timeout_s": 1}
      Then the tool returns the summary with whatever lines arrived before the deadline and ms reflects the elapsed time
      # src: extension/tools/rg.ts:137

    Scenario: rg could not be started is a HOST refusal naming a ready call
      Given the rg runner rejects with an exception "boom"
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src"}
      Then the answer is an error "REFUSED HOST: rg could not be started: boom. Call: eval-rg -j '{\"pattern\": \"x\", \"root\": \"/home/user/project/src\"}'"
      # src: extension/tools/rg.ts:131

    Scenario: A nonzero rg exit code is not an error
      Given rg exits with code 1 because nothing matched
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src"}
      Then the answer is a normal summary {"matches": 0, "shown": 0, "more": false, "code": 1} with no error flag
      # src: extension/tools/rg.ts:158

  Rule: Output economy
    Empty lines are dropped from the count, the page itself is bounded by
    the runtime output budget, and truncation is announced in the body.

    Scenario: Empty stdout yields a summary with no body
      Given rg produces no output
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src"}
      Then the answer is exactly two lines: the summary and an empty body
      # src: extension/tools/rg.ts:136

    Scenario: A page larger than the output budget is truncated with a marker
      Given a page whose joined body exceeds the 6000 byte runtime output budget
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src"}
      Then the body ends with "[output truncated]" and the summary still reports the true shown count
      # src: extension/tools/rg.ts:155

    Scenario: Blank lines never count as matches
      Given rg's stdout contains empty separator lines
      When eval-rg is called with {"pattern": "x", "root": "/home/user/project/src"}
      Then the matches count only non-empty lines
      # src: extension/tools/rg.ts:136

  Rule: Root choice and the sandbox
    The root may be any existing absolute directory, including one inside
    the session sandbox; rg runs with the session cwd, not the root.

    Scenario: A root inside the session sandbox is searched
      Given the session sandbox root /tmp/omp-sandbox/sess-1 exists
      When eval-rg is called with {"pattern": "x", "root": "/tmp/omp-sandbox/sess-1"}
      Then rg runs with cwd set to the session cwd and the sandbox path as the root
      # src: extension/tools/rg.ts:130
