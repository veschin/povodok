Feature: Network requests
  eval-net makes one HTTP request through curl with bounded timeouts,
  optional retries, an optional secret from pass delivered through a private
  curl config, and an economical output: a status/ms meta line plus a trimmed
  body. It also offers a web search mode through an injected provider.

  Rule: URL validation
    Every request needs an absolute http(s) URL; anything else is refused
    before curl is ever started and no request leaves the machine.

    Scenario: GET with a plain URL succeeds
      Given a reachable endpoint at https://example.com/api
      When eval-net is called with {"url": "https://example.com/api"}
      Then curl runs with program "curl" and arguments --silent --show-error --location --connect-timeout 5 --max-time 30 --retry 2 --retry-delay 1 --write-out "\n%{http_code}" --request GET https://example.com/api
      And the first output line is JSON {"status": 200, "ms": <elapsed>, "bytes": <n>, "truncated": false, "tokens_saved": 0} followed by the body
      # src: extension/tools/net.ts:78

    Scenario: Empty URL is refused before any request
      Given the eval-net tool is registered with an injected runner
      When eval-net is called with no url and no search
      Then the answer is an error "REFUSED ARGS: the url is empty; provide http:// or https://. Call: eval-net -j '{\"url\":\"https://example.com\"}'"
      And no curl process was started
      # src: extension/tools/net.ts:58

    Scenario: URL without a scheme is refused
      Given the eval-net tool is registered with an injected runner
      When eval-net is called with {"url": "example.com"}
      Then the answer is an error "REFUSED ARGS: the url must start with http:// or https://, got \"example.com\". Call: eval-net -j '{\"url\":\"https://example.com\"}'"
      And no curl process was started and the target host was not contacted
      # src: extension/tools/net.ts:59

    Scenario: A URL with whitespace is trimmed before the scheme check
      Given the eval-net tool is registered with an injected runner
      When eval-net is called with {"url": "  https://example.com/api  "}
      Then curl receives the trimmed URL https://example.com/api as its last argument
      # src: extension/tools/net.ts:57

  Rule: Timeouts, retries and the wrapper deadline
    connect_s clamps to 1..60, read_s clamps to 1..600, retries round and
    clamp to 0..5. The runner deadline is connect + read + 5 seconds, so the
    tool always outlives curl's own limits.

    Scenario: Defaults are connect 5, read 30, retries 2
      Given the eval-net tool is registered with an injected runner
      When eval-net is called with only a valid url
      Then curl receives --connect-timeout 5, --max-time 30, --retry 2, --retry-delay 1
      # src: extension/tools/net.ts:60

    Scenario: Custom timeouts and zero retries are passed through
      Given the eval-net tool is registered with an injected runner
      When eval-net is called with {"url": "https://example.com", "connect_s": 3, "read_s": 10, "retries": 0}
      Then curl receives --connect-timeout 3, --max-time 10, --retry 0
      # src: extension/tools/net.ts:60

    Scenario: connect_s above the cap is clamped to 60
      Given the eval-net tool is registered with an injected runner
      When eval-net is called with {"url": "https://example.com", "connect_s": 120}
      Then curl receives --connect-timeout 60, not 120
      # src: extension/tools/net.ts:60

    Scenario: connect_s at the exact lower boundary is kept
      Given the eval-net tool is registered with an injected runner
      When eval-net is called with {"url": "https://example.com", "connect_s": 1}
      Then curl receives --connect-timeout 1
      # src: extension/tools/net.ts:60

    Scenario: read_s above the cap is clamped to 600
      Given the eval-net tool is registered with an injected runner
      When eval-net is called with {"url": "https://example.com", "read_s": 3600}
      Then curl receives --max-time 600
      # src: extension/tools/net.ts:60

    Scenario: retries above the cap are clamped to 5
      Given the eval-net tool is registered with an injected runner
      When eval-net is called with {"url": "https://example.com", "retries": 50}
      Then curl receives --retry 5
      # src: extension/tools/net.ts:62

    Scenario: A fractional retries value is rounded before clamping
      Given the eval-net tool is registered with an injected runner
      When eval-net is called with {"url": "https://example.com", "retries": 2.7}
      Then curl receives --retry 3
      # src: extension/tools/net.ts:62

    Scenario: The runner deadline covers connect plus read plus slack
      Given the eval-net tool is registered with an injected runner
      When eval-net is called with {"url": "https://example.com", "connect_s": 3, "read_s": 10}
      Then the child process options carry timeoutMs 18000
      # src: extension/tools/net.ts:79

    Scenario: Method is upper-cased and defaults to GET
      Given the eval-net tool is registered with an injected runner
      When eval-net is called with {"url": "https://example.com", "method": "post"}
      Then curl receives --request POST
      # src: extension/tools/net.ts:63

  Rule: Headers and JSON body
    json adds Content-Type and --data before any explicit headers; headers
    arrive as one newline-separated string or an array; blank header lines
    are dropped.

    Scenario: JSON body adds the content type and data before explicit headers
      Given the eval-net tool is registered with an injected runner
      When eval-net is called with {"url": "https://example.com", "method": "POST", "json": "{\"a\":1}", "header": "X-Test: 1"}
      Then curl receives --header "Content-Type: application/json", --data '{"a":1}', then --header "X-Test: 1", then the URL
      # src: extension/tools/net.ts:73

    Scenario: An array of headers becomes one --header per entry
      Given the eval-net tool is registered with an injected runner
      When eval-net is called with {"url": "https://example.com", "header": ["A: 1", "B: 2"]}
      Then curl receives --header "A: 1" and --header "B: 2"
      # src: extension/tools/net.ts:74

    Scenario: A newline-separated header string is split into separate headers
      Given the eval-net tool is registered with an injected runner
      When eval-net is called with {"url": "https://example.com", "header": "A: 1\nB: 2"}
      Then curl receives --header "A: 1" and --header "B: 2"
      # src: extension/tools/net.ts:74

    Scenario: Blank header lines are dropped
      Given the eval-net tool is registered with an injected runner
      When eval-net is called with {"url": "https://example.com", "header": "\n  \nA: 1"}
      Then curl receives exactly one --header "A: 1"
      # src: extension/tools/net.ts:76

  Rule: Secret from pass through a private curl config
    pass_name fetches the secret with pass show, writes it as an
    Authorization bearer header into a 0600 config file inside the session
    sandbox, hands the file to curl via --config, and deletes it after the
    request. The secret never appears in the tool output.

    Scenario: The secret reaches curl only through the config file
      Given pass show svc/token returns "s3cret"
      When eval-net is called with {"url": "https://example.com", "pass_name": "svc/token"}
      Then the first child process is pass with args ["show", "svc/token"] and a 5000 ms timeout
      And curl receives --config <sandbox>/net-<timestamp>.conf
      And the config file contains header = "Authorization: Bearer s3cret" with mode 0600
      And after the request completes the config file no longer exists
      And the tool output contains no "s3cret"
      # src: extension/tools/net.ts:69

    Scenario: A missing or empty secret is refused with a ready command
      Given pass show nope exits nonzero with stderr "invalid"
      When eval-net is called with {"url": "https://example.com", "pass_name": "nope"}
      Then the answer is an error "REFUSED STATE: secret nope is unavailable in pass. Call: eval-net -j '{\"url\":\"https://example.com\"}'"
      And curl was never started
      # src: extension/tools/net.ts:68

    Scenario: A pass call that throws surfaces the failure without leaking
      Given the pass runner rejects with an exception
      When eval-net is called with {"url": "https://example.com", "pass_name": "svc/token"}
      Then the answer is a HOST refusal "REFUSED HOST: the request could not be started: <message>. Call: ..." and no config file is written
      # src: extension/tools/net.ts:232

  Rule: jq filtering
    With jq, curl runs first and jq receives the body on stdin: curl keeps its own
    exit code, and the write-out trailer never reaches the filter.

    Scenario: jq filters the body on stdin after curl
      Given the eval-net tool is registered with an injected runner
      When eval-net is called with {"url": "https://example.com", "jq": ".a"}
      Then the first call is curl with the full argv, the second call is jq [".a"] with the body on stdin, and the answer carries the filtered body
      # src: extension/tools/net.ts:275-280

    Scenario: A jq filter containing quotes is one argument of jq
      Given the eval-net tool is registered with an injected runner
      When eval-net is called with {"url": "https://example.com", "jq": ".a['b']"}
      Then the second call is jq [".a['b']"] with the body on stdin
      # src: extension/tools/net.ts:275-280

    Scenario: A failing jq is a NET refusal with the ready call without jq
      Given the eval-net tool is registered with an injected runner whose jq exits with code 5
      When eval-net is called with {"url": "https://example.com", "jq": ".a"}
      Then the result is the error "REFUSED NET: jq failed: <first line of the jq stderr>. Call: eval-net -j '{\"url\":\"https://example.com\"}'"
      # src: extension/tools/net.ts:277-278

  Rule: Output shape: status, ms, trimming
    The status code is popped from the last stdout line; the body is trimmed
    to max_bytes (default 4000, clamp 1..60000) keeping the head of the body.

    Scenario: Status and milliseconds form the meta line with the body after it
      Given curl prints "body\n201"
      When eval-net is called with {"url": "https://example.com"}
      Then the output is {"status": 201, "ms": <elapsed>, "bytes": 4, "truncated": false} then "body"
      # src: extension/tools/net.ts:168

    Scenario: Empty stdout yields status 0 and no body
      Given curl exits 0 with empty stdout
      When eval-net is called with {"url": "https://example.com"}
      Then the meta line is {"status": 0, "ms": <elapsed>} with no body line
      # src: extension/tools/net.ts:215

    Scenario: max_bytes trims the body and marks it truncated
      Given curl prints "abcdefghij\n200"
      When eval-net is called with {"url": "https://example.com", "max_bytes": 4}
      Then the meta line says bytes 4 and truncated true and the body is "abcd"
      And the meta line reports tokens_saved for the six omitted characters, estimateTokens of the cut text
      # src: extension/tools/net.ts:156

    Scenario: An untrimmed body saves nothing
      Given curl prints "abcdefgh\n200" fully inside max_bytes
      When eval-net is called with {"url": "https://example.com", "max_bytes": 100}
      Then the meta line reports tokens_saved 0
      # src: extension/tools/net.ts:156

    Scenario: The JSON summary reports the whole raw body as tokens_saved
      Given curl prints a 5000-byte JSON object
      When eval-net is called with {"url": "https://example.com/api"}
      Then the meta line reports tokens_saved equal to estimateTokens of the raw body the model never read
      # src: extension/tools/net.ts:168

    Scenario: max_bytes outside 1..60000 is clamped
      Given a body larger than 60000 bytes
      When eval-net is called with {"url": "https://example.com", "max_bytes": 1000000}
      Then the body is trimmed to at most 60000 bytes
      # src: extension/tools/net.ts:154

  Rule: curl error classes
    A nonzero curl exit maps to a named NET refusal whose reason is the error
    class; unknown codes fall back to "curl exited with code N". No request
    state changed and the ready call repeats the original request.

    Scenario: Proxy refused
      Given curl exits with code 5
      When eval-net is called with {"url": "https://example.com"}
      Then the answer is an error starting "REFUSED NET: proxy not allowed. Call: eval-net -j '{\"url\":\"https://example.com\"}'"
      # src: extension/tools/net.ts:28

    Scenario: DNS failure
      Given curl exits with code 6
      When eval-net is called with {"url": "https://example.com"}
      Then the refusal reads "REFUSED NET: DNS does not resolve the hostname. Call: ..."
      # src: extension/tools/net.ts:29

    Scenario: Connection refused
      Given curl exits with code 7
      When eval-net is called with {"url": "https://example.com"}
      Then the refusal reads "REFUSED NET: connection refused or port closed. Call: ..."
      # src: extension/tools/net.ts:30

    Scenario: HTTP error status
      Given curl exits with code 22
      When eval-net is called with {"url": "https://example.com"}
      Then the refusal reads "REFUSED NET: HTTP error: response status is an error. Call: ..."
      # src: extension/tools/net.ts:31

    Scenario: Timeout exceeded
      Given curl exits with code 28
      When eval-net is called with {"url": "https://example.com"}
      Then the refusal reads "REFUSED NET: timeout exceeded. Call: ..."
      # src: extension/tools/net.ts:32

    Scenario: TLS error
      Given curl exits with code 35
      When eval-net is called with {"url": "https://example.com"}
      Then the refusal reads "REFUSED NET: TLS error. Call: ..."
      # src: extension/tools/net.ts:33

    Scenario: Connection reset mid-transfer
      Given curl exits with code 56
      When eval-net is called with {"url": "https://example.com"}
      Then the refusal reads "REFUSED NET: connection reset during transfer. Call: ..."
      # src: extension/tools/net.ts:34

    Scenario: Certificate verification failed
      Given curl exits with code 60
      When eval-net is called with {"url": "https://example.com"}
      Then the refusal reads "REFUSED NET: certificate verification failed. Call: ..."
      # src: extension/tools/net.ts:35

    Scenario: Unknown curl exit code falls back to the code itself
      Given curl exits with code 99
      When eval-net is called with {"url": "https://example.com"}
      Then the refusal reads "REFUSED NET: curl exited with code 99. Call: ..."
      # src: extension/tools/net.ts:218

    Scenario: Stderr detail is dropped from the single-line refusal
      Given curl exits 7 with 1000 bytes of stderr
      When eval-net is called with {"url": "https://example.com"}
      Then the answer is one line, the NET refusal, carrying the class but no stderr detail
      # src: extension/tools/net.ts:218

    Scenario: An exception from the runner does not escape the tool
      Given the runner rejects with Error "boom"
      When eval-net is called with {"url": "https://example.com"}
      Then the answer is an error "REFUSED HOST: the request could not be started: boom. Call: eval-net -j '{\"url\":\"https://example.com\"}'" and the tool call completes normally
      # src: extension/tools/net.ts:232

  Rule: GET response cache
    Successful GET responses are cached per session for 300 s, keyed by the
    method, the URL and the headers. A cache hit adds "cache": "hit" to the
    meta line; no_cache: true bypasses the cache; non-GET requests are never
    cached.

    Scenario: A repeated GET within 300 s is served from the cache
      Given curl returned "first\n200" for https://example.com/api
      When eval-net is called again with {"url": "https://example.com/api"} inside 300 s
      Then curl runs only once and the meta line contains "cache": "hit" with status 200 and the cached body
      # src: extension/tools/net.ts:227

    Scenario: A cache entry expires after 300 s
      Given the previous GET happened more than 300 s ago
      When eval-net is called with {"url": "https://example.com/api"}
      Then curl runs again and the meta line has no "cache" key
      # src: extension/tools/net.ts:208

    Scenario: no_cache bypasses the cache
      Given a cached GET response for https://example.com/api
      When eval-net is called with {"url": "https://example.com/api", "no_cache": true}
      Then curl runs again even though a fresh entry exists
      # src: extension/tools/net.ts:205

    Scenario: Different headers are different cache keys
      Given a cached GET response for https://example.com/api with header "A: 1"
      When eval-net is called with {"url": "https://example.com/api", "header": "A: 2"}
      Then curl runs again because the header is part of the cache key
      # src: extension/tools/net.ts:204

    Scenario: POST responses are never cached
      Given the session cache is empty
      When eval-net is called twice with {"url": "https://example.com/api", "method": "POST"}
      Then curl runs twice and no cache entry exists for the request
      # src: extension/tools/net.ts:205

  Rule: Search mode through the local SearXNG instance
    Without an injected provider, search queries the local SearXNG instance
    at http://127.0.0.1:8080 over curl with a 5 s connect timeout and a
    15 s total timeout. On failure the refusal names the instance. Hits are
    mapped to {title, url, snippet}, at most limit (default 5).

    Scenario: The default provider queries SearXNG and maps the hits
      Given no search provider is injected and SearXNG answers with a JSON results list
      When eval-net is called with {"search": "povodok contract"}
      Then curl runs with --connect-timeout 5 --max-time 15 against http://127.0.0.1:8080/search?q=<query>&format=json
      And the output is one JSON line of hits shaped {title, url, snippet}
      # src: extension/tools/net.ts:88

    Scenario: An unreachable SearXNG instance is a refusal naming the instance
      Given no search provider is injected and curl exits with code 7
      When eval-net is called with {"search": "q"}
      Then the answer is an error "REFUSED HOST: the local SearXNG instance at http://127.0.0.1:8080 is not reachable. Call: eval-net -j '{\"search\":\"q\"}'"
      # src: extension/tools/net.ts:91

    Scenario: SearXNG returning non-JSON names the instance too
      Given no search provider is injected and SearXNG answers with an HTML error page
      When eval-net is called with {"search": "q"}
      Then the answer is an error "REFUSED HOST: the local SearXNG instance at http://127.0.0.1:8080 returned no valid JSON. Call: eval-net -j '{\"search\":\"q\"}'"
      # src: extension/tools/net.ts:97

  Rule: Large JSON bodies are summarised
    A response body that parses as a JSON object or array and is larger than
    4096 bytes is summarised by default: one line per top-level key with its
    type and length, or the scalar value for scalars, at most 30 keys
    followed by a "… and N more keys" line. full: true returns the body
    instead.

    Scenario: A large JSON object is summarised with type and length per key
      Given curl prints a 5000-byte JSON object with string, object, array and null values
      When eval-net is called with {"url": "https://example.com/api"}
      Then the meta line carries json_summary true and json_keys <total> followed by one line per key
      # src: extension/tools/net.ts:126

    Scenario: More than 30 top-level keys are capped
      Given a JSON object with 35 top-level keys
      When eval-net is called with {"url": "https://example.com/api"}
      Then exactly 30 key lines appear followed by "… and 5 more keys"
      # src: extension/tools/net.ts:119

    Scenario: full: true returns the body without a summary
      Given a large JSON body
      When eval-net is called with {"url": "https://example.com/api", "full": true}
      Then the meta line has no json_summary key and the body is the raw JSON
      # src: extension/tools/net.ts:159

    Scenario: A large non-JSON body is returned as before
      Given curl prints 5000 bytes that do not parse as JSON
      When eval-net is called with {"url": "https://example.com/api"}
      Then the answer is the usual meta line with bytes and truncated plus the trimmed body
      # src: extension/tools/net.ts:166

  Rule: Search mode
    search routes the query to the injected provider instead of curl.
    search and url are mutually exclusive; the query must be non-empty and at
    most 200 characters; limit clamps to 1..20 with default 5.

    Scenario: A search returns one JSON line of results
      Given a search provider is injected
      When eval-net is called with {"search": "povodok contract"}
      Then the provider is called with the query and limit 5
      And the output is one JSON line {"results": [...], "shown": <n>}
      # src: extension/tools/net.ts:143

    Scenario: A custom limit routes to the provider and bounds shown
      Given a search provider that returns 4 hits
      When eval-net is called with {"search": "q", "limit": 2}
      Then the provider is called with limit 2 and "shown" is 2
      # src: extension/tools/net.ts:141

    Scenario: search and url together are refused
      Given a search provider is injected
      When eval-net is called with {"search": "q", "url": "https://example.com"}
      Then the answer is an error "REFUSED ARGS: search and url are mutually exclusive; pass only one. Call: eval-net -j '{\"search\":\"q\"}'"
      And no curl process was started
      # src: extension/tools/net.ts:137

    Scenario: A blank search is refused
      Given a search provider is injected
      When eval-net is called with {"search": "   "}
      Then the answer is an error "REFUSED ARGS: search must be a non-empty query. Call: ..."
      # src: extension/tools/net.ts:138

    Scenario: A search longer than 200 characters is refused
      Given a search provider is injected
      When eval-net is called with {"search": "<201 characters>"}
      Then the answer is an error "REFUSED ARGS: search must be at most 200 characters. Call: ..."
      And exactly 200 characters is accepted
      # src: extension/tools/net.ts:139

    Scenario: Search without an injected provider is refused
      Given no search provider is available
      When eval-net is called with {"search": "q"}
      Then the answer is an error "REFUSED ARGS: the search provider is unavailable. Call: ..."
      # src: extension/tools/net.ts:140

  Rule: json_path resolves the parsed body in-process
    json_path takes a string or an array of simple paths ("a.b",
    "items[0].id", "items[*].id", "total") resolved on the parsed body
    without jq. The body itself is never shown: the answer is one meta line
    plus {"path", "value"} per path; a path that resolves to nothing yields
    null. jq and json_path are mutually exclusive.

    Scenario: Every path becomes one value line and the body stays hidden
      Given curl returns {"items":[{"id":1},{"id":2}],"total":2}
      When eval-net is called with {"url": "...", "json_path": ["items[*].id", "total"]}
      Then the output is the meta line with tokens_saved, then {"path": "items[*].id", "value": [1, 2]} and {"path": "total", "value": 2} with no body line
      # src: extension/tools/net.ts:282

    Scenario: A path that resolves to nothing yields null
      Given curl returns {"items":[{"id":1}]}
      When eval-net is called with {"url": "...", "json_path": ["missing.deep", "items[5].id"]}
      Then both value lines carry "value": null
      # src: extension/tools/net.ts:219

    Scenario: jq together with json_path is refused
      Given the eval-net tool is registered with an injected runner
      When eval-net is called with {"url": "...", "jq": ".a", "json_path": "b"}
      Then the answer is an error "REFUSED ARGS: jq already shapes the body; json_path and text resolve the raw body in-process. Call: ..."
      And no curl process was started
      # src: extension/tools/net.ts:435

  Rule: paginate walks list endpoints
    paginate is "link_header" (follows the rel=next URL of the Link header)
    or "offset" (page_param default "page", page_size default 100, max_pages
    default 10). Items are collected per json_path; the answer is one line
    {"pages": N, "items": M, "next": <url-or-null>, "tokens_saved": T} plus
    the collected values. Being cut short by max_pages leaves a usable next.

    Scenario: link_header follows rel=next until the header has no next link
      Given two pages where only the first carries Link: <...?page=2>; rel="next"
      When eval-net is called with {"url": "...", "paginate": "link_header", "json_path": "items[*]"}
      Then the meta line is {"pages": 2, "items": 3, "next": null, "tokens_saved": <t>} followed by [1, 2, 3]
      # src: extension/tools/net.ts:313

    Scenario: max_pages cuts the walk short but names the next URL
      Given one page whose Link header offers a rel=next URL
      When eval-net is called with {"url": "...", "paginate": "link_header", "json_path": "items[*]", "max_pages": 1}
      Then the meta line has pages 1 and next set to that rel=next URL
      # src: extension/tools/net.ts:349

    Scenario: offset walks pages until one is empty
      Given pages 1 and 2 with items and an empty page 3
      When eval-net is called with {"url": "...", "paginate": "offset", "json_path": "items[*]", "page_size": 2}
      Then the meta line is {"pages": 3, "items": 3, "next": null} and each call used ?page=N&page_size=2
      # src: extension/tools/net.ts:313

    Scenario: An unknown paginate mode or a missing json_path is refused
      Given the eval-net tool is registered with an injected runner
      When eval-net is called with {"url": "...", "paginate": "cursor"} or without json_path
      Then the answer is an ARGS refusal and no curl process was started
      # src: extension/tools/net.ts:315

  Rule: retry_after waits out rate limits
    On 429 or 503 eval-net reads the Retry-After header and retries up to
    three times with that delay (2 s default, capped at 30 s). The behaviour
    is on for GET by default; retry_after: false disables it. The meta line
    carries the number of retries performed.

    Scenario: A 429 with Retry-After: 5 waits five seconds and retries
      Given the first response is 429 with Retry-After: 5 and the second is 200
      When eval-net is called with {"url": "https://example.com/api"}
      Then the meta line is {"status": 200, "retries": 1, ...} and exactly one 5000 ms wait happened
      # src: extension/tools/net.ts:254

    Scenario: The delay is capped at 30 s and retries stop at three
      Given every response is 503 with Retry-After: 120
      When eval-net is called with {"url": "https://example.com/api"}
      Then three 30000 ms waits happened, four calls ran, and the meta line has retries 3
      # src: extension/tools/net.ts:196

    Scenario: A 429 without Retry-After falls back to the default 2000 ms
      Given the first response is 429 with no Retry-After header and the second is 200
      When eval-net is called with {"url": "https://example.com/api"}
      Then one 2000 ms wait happened and the meta line has retries 1
      # src: extension/tools/net.ts:196

    Scenario: retry_after: false disables the wait entirely
      Given the only response is 429
      When eval-net is called with {"url": "https://example.com/api", "retry_after": false}
      Then curl ran once, no wait happened, and the meta line reports status 429 with no retries key
      # src: extension/tools/net.ts:62

  Rule: probe reports metadata without a body
    probe: true sends a HEAD request and answers one line with size_bytes,
    content_type, last_modified and retries; the body is never fetched or
    shown. A missing file is not an error: the line reports its status.

    Scenario: probe reports size, type and last-modified for a HEAD request
      Given the target answers 200 with Content-Length 1234, Content-Type application/pdf and a Last-Modified header
      When eval-net is called with {"url": "...", "probe": true}
      Then curl received --head and the answer is one line {"status": 200, "size_bytes": 1234, "content_type": "application/pdf", "last_modified": "<date>", "retries": 0, "tokens_saved": 0}
      # src: extension/tools/net.ts:427

    Scenario: probe of a missing file reports the status with zero size
      Given the target answers 404
      When eval-net is called with {"url": "...", "probe": true}
      Then the line reports status 404, size_bytes 0 and content_type null
      # src: extension/tools/net.ts:427

  Rule: health answers one line
    health: true answers exactly one line {"up": <2xx-3xx>, "status": <code>,
    "ms": <elapsed>, "retries": <n>, "tokens_saved": 0}. A 503 reports up
    false after exhausting the Retry-After retries.

    Scenario: health of a healthy endpoint is one up line
      Given the endpoint answers 200
      When eval-net is called with {"url": "...", "health": true}
      Then the answer is one line {"up": true, "status": 200, "ms": <elapsed>, "tokens_saved": 0}
      # src: extension/tools/net.ts:427

    Scenario: health of a 503 reports up false
      Given the endpoint answers 503 every time
      When eval-net is called with {"url": "...", "health": true}
      Then the answer is one line with up false, status 503 and retries 3
      # src: extension/tools/net.ts:427

  Rule: text strips HTML in-process
    text: true removes script and style blocks, drops tags, decodes the
    common entities, collapses whitespace and returns the first 4000 bytes
    of the result after the meta line.

    Scenario: HTML is stripped to plain text
      Given an HTML page with a style block, a script block, tags and entities
      When eval-net is called with {"url": "...", "text": true}
      Then the body line is the collapsed text "Hello world & friends" with no tags or script content
      # src: extension/tools/net.ts:249

    Scenario: The stripped text is cut to 4000 bytes and marked truncated
      Given an HTML page whose text exceeds 4000 bytes
      When eval-net is called with {"url": "...", "text": true}
      Then the meta line has bytes 4000 and truncated true and the text carries exactly the first 4000 bytes
      # src: extension/tools/net.ts:296
