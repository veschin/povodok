Feature: Symbol-level code reading
  eval-code reads code in-process with node:fs, no shell and no language
  server: a bounded project map, the declaration outline of one file, and
  the declaration and call sites of one symbol. Sources rank before tests
  in every listing. Refusals always name a ready valid command.

  Rule: Request validation
    The op must be map, outline, def or callers. outline needs an
    absolute existing file path; the other ops need an absolute existing
    project root that is not the filesystem root or the home directory.

    Scenario: A map over a project directory succeeds
      Given a fixture project with ts sources under src and tests
      When eval-code is called with {"op": "map", "root": "<fixture root>"}
      Then the answer starts with a meta line carrying tokens_saved and lists the files grouped by extension
      # src: extension/tools/code.ts:112

    Scenario: An unknown op is refused
      Given eval-code is registered
      When eval-code is called with {"op": "grep", "root": "<fixture root>"}
      Then the answer is an error "REFUSED ARGS: unknown op \"grep\"; use map, outline, def or callers. Call: eval-code -j '{\"op\": \"map\", \"root\": \"/home/user/project/src\"}'"
      # src: extension/tools/code.ts:45

    Scenario: The filesystem root is refused as too broad
      Given eval-code is registered
      When eval-code is called with {"op": "map", "root": "/"}
      Then the answer is an error saying 'REFUSED ARGS: the root "/" is too broad; name a project directory' and naming a ready eval-code command
      # src: extension/tools/code.ts:54

    Scenario: The home directory is refused as too broad
      Given the user's home is /home/user
      When eval-code is called with {"op": "map", "root": "/home/user"}
      Then the answer is an error saying the root is "too broad" and naming a project directory instead
      # src: extension/tools/code.ts:54

    Scenario: A relative root is refused
      Given eval-code is registered
      When eval-code is called with {"op": "map", "root": "src"}
      Then the answer is an error 'the root must be an absolute path, got "src"' with a ready command
      # src: extension/tools/code.ts:53

    Scenario: A missing root is refused
      Given eval-code is registered
      When eval-code is called with {"op": "map", "root": "/nonexistent/eval-code-xyz"}
      Then the answer is an error saying the root does not exist with a ready command
      # src: extension/tools/code.ts:55

    Scenario: outline needs an existing absolute path
      Given eval-code is registered
      When eval-code is called with {"op": "outline", "path": "relative.ts"} and then with {"op": "outline", "path": "/nonexistent/a.ts"}
      Then the first call refuses the relative path and the second refuses the missing file, both with a ready command
      # src: extension/tools/code.ts:48

  Rule: Project map
    op map walks the root and groups code files by extension with line
    counts and up to three top-level symbols each. node_modules, .git,
    dist, target and build are never descended into. At most 40 files are
    listed, then "and N more files", and the body stays within 300 tokens.

    Scenario: The map groups files by extension with line counts and symbols
      Given the fixture root has src/util.ts with 11 lines declaring helper, Cfg and limit
      When eval-code is called with {"op": "map", "root": "<fixture root>"}
      Then the body contains a "ts:" group line and the entry "src/util.ts: 11 - helper, Cfg, limit"
      # src: extension/tools/code.ts:112

    Scenario: Vendored and build directories are skipped
      Given the fixture root contains node_modules/dep/index.js and dist/out.js
      When eval-code is called with {"op": "map", "root": "<fixture root>"}
      Then the body mentions neither node_modules nor dist
      # src: extension/tools/code.ts:82

    Scenario: More than 40 files are capped
      Given a fixture root with 45 one-line ts files
      When eval-code is called with {"op": "map", "root": "<fixture root>"}
      Then the meta line says 40 files and the body ends with "and 5 more files"
      # src: extension/tools/code.ts:113

    Scenario: The map body stays within the 300 token cap
      Given a fixture root with 30 files of two long declaration lines each
      When eval-code is called with {"op": "map", "root": "<fixture root>"}
      Then the body tokens are at most estimateTokens capped at 300
      # src: extension/tools/code.ts:136

  Rule: Outline
    op outline lists every declaration line of one absolute file as
    "line: text" with a 1-based line number and nothing else.

    Scenario: Outline lists declarations with line numbers
      Given the fixture file src/util.ts declares helper on line 1 and Cfg on line 5
      When eval-code is called with {"op": "outline", "path": "<that file>"}
      Then the body contains "1: export function helper(x: number): number {" and "5: export class Cfg {" and no body lines
      # src: extension/tools/code.ts:145

  Rule: Def and callers
    op def returns the lines where the symbol is declared and op callers
    the lines where it is called outside its own declaration, both as
    "path:line: text", sources before tests. An unknown symbol returns
    {"matches":0}.

    Scenario: def finds declaration lines only
      Given the fixture declares helper in src/util.ts line 1
      When eval-code is called with {"op": "def", "root": "<fixture root>", "symbol": "helper"}
      Then the body contains "src/util.ts:1: export function helper(x: number): number {" and no test file
      # src: extension/tools/code.ts:168

    Scenario: Callers rank source files before tests
      Given src/app.ts calls helper on line 4 and tests/app.test.ts on line 4
      When eval-code is called with {"op": "callers", "root": "<fixture root>", "symbol": "helper"}
      Then the body lists "src/app.ts:4: const a = helper(1);" before "tests/app.test.ts:4"
      # src: extension/tools/code.ts:184

    Scenario: The declaration line is not its own caller
      Given the fixture declares helper in src/util.ts
      When eval-code is called with {"op": "callers", "root": "<fixture root>", "symbol": "helper"}
      Then the body has no src/util.ts:1 entry
      # src: extension/tools/code.ts:179

    Scenario: An unknown symbol returns zero matches
      Given eval-code is registered
      When eval-code is called with {"op": "callers", "root": "<fixture root>", "symbol": "nonexistent"}
      Then the answer contains {"matches":0} with tokens_saved 0
      # src: extension/tools/code.ts:198
