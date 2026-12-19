Feature: Answer renderer
  eval-out turns JSON output documents (parameter docs) into ready owner-facing text
  and refuses with a violation list when the content breaks the output format.

  Rule: kind answer renders lead, facts, risks, table, checklist, tree and question
    Scenario: Answer with all fields renders in the fixed order
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "answer", "lead": "Done.", "facts": ["Build passes."], "risks": ["Slow tests."], "question": "Retry?"}
      Then the result text is "Done.\n- Build passes.\n- Риск: Slow tests.\n- Вопрос: Retry?"
      And the result is not a refusal
      # src: src/format.ts:115

    Scenario: Answer with a table renders aligned columns with a separator row
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "answer", "lead": "Results.", "table": {"columns": ["name", "size"], "rows": [["a", "1"]]}}
      Then the result text contains the line "| name | size |"
      And the result text contains the line "| --- | --- |"
      And the result text contains the line "| a | 1 |"
      # src: src/format.ts:118

    Scenario: Answer with a short table row pads missing cells with empty strings
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "answer", "lead": "R.", "table": {"columns": ["a", "b"], "rows": [["x"]]}}
      Then the result text contains the line "| x |  |"
      # src: src/format.ts:64

    Scenario: Answer with a checklist renders checkbox items
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "answer", "lead": "Next.", "checklist": ["run tests"]}
      Then the result text contains the line "☐ run tests"
      # src: src/format.ts:121

    Scenario: Answer with a tree field wraps the tree in a fenced text block
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "answer", "lead": "Tree.", "tree": "src/\n  a.ts"}
      Then the result text contains the fenced block "```text\nsrc/\n  a.ts\n```"
      # src: src/format.ts:123

    Scenario: Empty optional fields are dropped and empty list items are filtered
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "answer", "lead": "Only lead.", "facts": ["", "  "]}
      Then the result text is "Only lead."
      # src: src/format.ts:44

    Scenario: Answer with a question only after an empty lead still renders the question
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "answer", "lead": " ", "question": "Go on?"}
      Then the result text is "- Вопрос: Go on?"
      # src: src/format.ts:50

  Rule: kind brief renders lead, risks, assumptions, mvp, check, question
    Scenario: Brief with lead and risks renders labeled lines
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "brief", "lead": "Plan ready.", "risks": ["Overwrite."]}
      Then the result text is "Plan ready.\n- Риск: Overwrite."
      # src: src/format.ts:88

    Scenario: Brief with assumptions, mvp, check and question renders each labeled line
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "brief", "lead": "Plan.", "assumptions": ["x86"], "mvp": "core", "check": "make test", "question": "OK?"}
      Then the result text contains the line "- Допущение: x86"
      And the result text contains the line "- MVP: core"
      And the result text contains the line "- Проверка: make test"
      And the result text contains the line "- Вопрос: OK?"
      # src: src/format.ts:90

  Rule: kind report renders lead, changed, confirmed, left
    Scenario: Report renders changed, confirmed and left items in order
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "report", "lead": "Finished.", "changed": ["a.ts"], "confirmed": ["tests pass"], "left": ["docs"]}
      Then the result text contains the line "- Изменено: a.ts"
      And the result text contains the line "- Подтверждено: tests pass"
      And the result text contains the line "- Осталось: docs"
      # src: src/format.ts:97

  Rule: kind progress renders lead and at most four facts
    Scenario: Progress renders lead and each fact
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "progress", "lead": "Working.", "facts": ["one", "two"]}
      Then the result text is "Working.\n- one\n- two"
      # src: src/format.ts:104

    Scenario: Progress keeps only the first four facts
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "progress", "lead": "Working.", "facts": ["one", "two", "three", "four", "five"]}
      Then the result text is "Working.\n- one\n- two\n- three\n- four"
      And the result text does not contain "- five"
      # src: src/format.ts:105

  Rule: kind refusal renders reason, facts and an allowed command
    Scenario: Refusal renders reason, facts and the allowed command in a code span
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "refusal", "reason": "budget is zero", "facts": ["no windows left"], "command": "eval-headless"}
      Then the result text is "- Причина: budget is zero\n- Факт: no windows left\n- Допустимая команда: `eval-headless`"
      # src: src/format.ts:109

  Rule: parameter docs shape
    Scenario: A single document object is accepted
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "progress", "lead": "Ok."}
      Then the result text is "Ok."
      # src: extension/tools/out.ts:33

    Scenario: An array of documents joins rendered texts with a blank line
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs [{"kind": "progress", "lead": "One."}, {"kind": "progress", "lead": "Two."}]
      Then the result text is "One.\n\nTwo."
      # src: extension/tools/out.ts:33

    Scenario: An empty array of documents yields empty text
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs []
      Then the result text is ""
      # src: extension/tools/out.ts:34

    Scenario: docs that is not an object is refused
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs "answer"
      Then the tool refuses with "Parameter docs must be an object or an array of objects."
      # src: extension/tools/out.ts:30

    Scenario: docs null is refused
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs null
      Then the tool refuses with "Parameter docs must be an object or an array of objects."
      # src: extension/tools/out.ts:30

    Scenario: A non-object array item adds a violation but other documents still render
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs [{"kind": "progress", "lead": "One."}, "junk"]
      Then the tool refuses with "Each docs item must be a document object."
      # src: extension/tools/out.ts:38

  Rule: validation of the kind field
    Scenario: A missing kind is refused with the allowed kinds list
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"lead": "No kind."}
      Then the tool refuses with "Field kind is missing or unknown: use one of: brief, report, progress, refusal, answer."
      # src: extension/tools/out.ts:13

    Scenario: An unknown kind is refused with the allowed kinds list
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "summary", "lead": "X."}
      Then the tool refuses with "Field kind is missing or unknown: use one of: brief, report, progress, refusal, answer."
      # src: extension/tools/out.ts:13

  Rule: format violations come back as one refusal with a per-item list
    Scenario: A line over 100 characters is a violation naming the limit
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "answer", "lead": "A very long sentence stretched far beyond one hundred characters of plain prose in the final answer text."}
      Then the tool refuses with "Строка длиннее 100 символов: сократите формулировку."
      And the refusal starts with "Output format violations:"
      # src: src/format.ts:164

    Scenario: A line of exactly 100 characters passes; one character more is a violation
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "answer", "lead": "<100-character line>"}
      Then the result is not a refusal
      # src: src/format.ts:163

    Scenario: A sentence over 15 words is a violation naming the limit
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "answer", "lead": "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen"}
      Then the tool refuses with "Предложение длиннее 15 слов: разбейте его на несколько."
      # src: src/format.ts:172

    Scenario: A sentence of 15 words passes the word limit
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "answer", "lead": "one two three four five six seven eight nine ten eleven twelve thirteen fourteen done"}
      Then the result is not a refusal
      # src: src/format.ts:170

    Scenario: A relative path token is a violation naming the path
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "answer", "lead": "See src/main.ts for details."}
      Then the tool refuses with "Путь src/main.ts указан без префикса: начните его с / или укажите схему."
      # src: src/format.ts:183

    Scenario: Absolute paths and URLs pass the path check
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "answer", "lead": "See /etc/hosts or https://example.com/a."}
      Then the result is not a refusal
      # src: src/format.ts:178

    Scenario: Metatext about the working process is a violation
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "answer", "lead": "Я проверил сборку локально."}
      Then the tool refuses with "Обнаружен метатекст: описывайте результат, а не процесс работы."
      # src: src/format.ts:189

    Scenario: A progress doc over 15 lines is a violation naming the limit
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "progress", "lead": "Working hard on the task today.", "facts": ["f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12", "f13", "f14", "f15"]}
      Then the tool refuses with "Число строк превышает допустимые 15: сократите ответ."
      # src: src/format.ts:194

    Scenario: A heading line is a violation while the doc is short enough
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "answer", "lead": "Result.", "facts": ["# Summary"]}
      Then the tool refuses with "Заголовки с решёткой не используются: начните строку с текста."
      # src: src/format.ts:201

    Scenario: Multiple violations from one doc are all listed in one refusal
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "answer", "lead": "Я запустил тесты, see src/x.ts.", "facts": ["this single sentence runs well past fifteen words because it keeps going on and on and on"]}
      Then the tool refuses with "- " prefixed lines each holding a distinct violation
      # src: extension/tools/out.ts:48

    Scenario: A line inside a fenced block is not checked for length or paths
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "answer", "lead": "Config:", "tree": "a/very/long/relative/path/that/would/fail/the/relative/path/check/if/checked"}
      Then the result is not a refusal
      # src: src/format.ts:157

    Scenario: Table lines starting with a pipe are not checked for length
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "answer", "lead": "T.", "table": {"columns": ["x"], "rows": [["a very long cell that together with the pipe prefix exceeds one hundred characters in length overall"]]}}
      Then the result is not a refusal
      # src: src/format.ts:155

  Rule: unicode profile of the rendered text
    Scenario: The ru profile converts straight quotes into paired guillemets
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "progress", "lead": "Готово \"всё\"."}
      Then the result text contains "всё"
      # src: src/unicode.ts:179

    Scenario: The ru profile puts a non-breaking space after one-word prepositions
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "progress", "lead": "Готово в срок."}
      Then the result text contains "в\u00a0срок"
      # src: src/unicode.ts:97

    Scenario: The ru profile turns a standalone hyphen between letters into an em dash
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "progress", "lead": "вход - выход"}
      Then the result text contains "вход - выход"
      # src: src/unicode.ts:81

    Scenario: The ru profile turns "->" between non-space characters into an arrow
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "progress", "lead": "a->b"}
      Then the result text contains "a->b"
      # src: src/unicode.ts:124

    Scenario: The ru profile leaves code spans and fenced blocks untouched
      Given the output format checker runs with its default limits
      When the model calls eval-out with docs {"kind": "progress", "lead": "Run \"make\" - see tree:", "facts": ["`a - b`"], "tree": "x -> y"}
      Then the result text keeps "`a - b`" unchanged
      And the result text keeps "x -> y" unchanged inside the fenced block
      # src: src/unicode.ts:141

    Scenario: The ascii profile of the host replaces arrows and dashes with ascii forms
      Given a text with typographic characters and a profile to apply
      When the host normalizes text "a->b - c" with the profile "ascii"
      Then the result is "a->b -- c"
      # src: src/unicode.ts:48

    Scenario: The d2 profile shares the ascii replacement map
      Given a text with typographic characters and a profile to apply
      When the host normalizes text "a->b => c!=d" with the profile "d2"
      Then the result is "a->b => c!=d"
      # src: src/unicode.ts:179

    Scenario: The ascii profile drops zero-width characters
      Given a text with typographic characters and a profile to apply
      When the host normalizes text "a\u200bb\u00a0c\u2026" with the profile "ascii"
      Then the result is "abc c..."
      # src: src/unicode.ts:48
