Feature: Docker with session ownership
  The eval-docker tool runs docker and compose stacks on behalf of the session.
  Containers started by the session are labeled with povodok.session=<sessionId>;
  stop, rm, prune and compose-down act freely on session containers. Any other
  container may be acted on only when the call carries "task" quoting the
  owner's request that requires it. Every refusal is one line of the form
  "REFUSED <CODE>: <reason>. Call: <ready call>".

  Rule: listing containers (op ps)

    Scenario: Normal path lists all containers with ownership flags
      Given the docker daemon is reachable and holds a session container "abcd1234-demo" labeled povodok.session=sess-full-id and an owner container "other-server" without a session label
      When the model calls eval-docker with {"op": "ps"}
      Then the result shows a JSON array where the session container has "session": "sess-full-id" and "user": false, the owner container has "session": null and "user": true, and the last line is "total=2"
      # src: extension/tools/docker.ts:165-197

    Scenario: Docker daemon unreachable makes the container list unavailable
      Given the docker daemon is not running
      When the model calls eval-docker with {"op": "ps"}
      Then the result is a refusal 'REFUSED HOST: the container list is unavailable: <docker error>. Call: eval-docker {"op": "ps"}', and the docker state did not change
      # src: extension/tools/docker.ts:168-171

  Rule: running a container (op run)

    Scenario: Normal path starts a container with the session label and default limits
      Given the docker daemon is reachable
      When the model calls eval-docker with {"op": "run", "args": {"name": "demo", "image": "alpine", "cmd": ["sleep", "300"], "detach": true}}
      Then docker receives "docker run --detach --name abcd1234-demo --label povodok.session=<sessionId> --cpus 1 --memory 512M --pids-limit 256 --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 alpine sleep 300", the output starts with "container resources limited: 1 CPU, 512M, 256 processes" and includes the command output
      # src: src/docker.ts:96-130

    Scenario: Run bakes log rotation into the command in a fixed order
      Given the docker daemon is reachable
      When the model calls eval-docker with {"op": "run", "args": {"name": "demo", "image": "alpine"}}
      Then docker receives "--log-driver json-file --log-opt max-size=10m --log-opt max-file=3" right after "--pids-limit 256" and before the image, so json-file logs are capped at three files of ten megabytes
      # src: src/docker.ts:96-109

    Scenario: Explicit resource limits override the defaults
      Given the docker daemon is reachable
      When the model calls eval-docker with {"op": "run", "args": {"name": "demo", "image": "alpine", "cpus": 2, "memoryMb": 1024, "pids": 64}}
      Then docker receives "--cpus 2 --memory 1024M --pids-limit 64" and the note reports "container abcd1234-demo; resources limited: 2 CPU, 1024M, 64 processes"
      # src: src/docker.ts:96-130

    Scenario: Run without an image is refused
      Given the docker daemon is reachable but no container was started yet
      When the model calls eval-docker with {"op": "run", "args": {"name": "demo"}}
      Then the result is a refusal 'REFUSED ARGS: non-empty "name" and "image" are required. Call: eval-docker {"op": "run", "args": {"name": "demo", "image": "alpine"}}' and no container was created
      # src: extension/tools/docker.ts:68-73

    Scenario: An unknown key of run is refused with the valid keys before docker runs
      Given the docker daemon is reachable but no container was started yet
      When the model calls eval-docker with {"op": "run", "args": {"name": "demo", "image": "alpine", "foo": "bar"}}
      Then the result is a refusal 'REFUSED ARGS: unknown key "foo"; valid keys: name, image, cmd, detach, rm, cpus, memoryMb, pids, env, ports, volumes, workdir. Call: eval-docker {"op": "run", "args": {"name": "demo", "image": "alpine"}}' and no container was created
      # src: extension/tools/docker.ts:85-88

    Scenario: command is accepted as the name of cmd and keys next to op as args
      Given the docker daemon is reachable but no container was started yet
      When the model calls eval-docker with {"op": "run", "name": "demo", "image": "alpine", "command": ["sh", "-c", "echo hi"], "detach": true}
      Then docker receives one call ending with the image "alpine" and the command words sh -c "echo hi"
      # src: extension/tools/docker.ts:101,202

    Scenario: Run failure reports the exact docker command line
      Given the docker daemon is reachable but the image "nosuchimage" cannot be pulled
      When the model calls eval-docker with {"op": "run", "args": {"name": "demo", "image": "nosuchimage"}}
      Then the result is a refusal 'REFUSED HOST: the container was not started: <docker stderr>. Call: eval-docker {"op": "run", ...}' and no container exists
      # src: extension/tools/docker.ts:199-210

  Rule: executing a command in a container (op exec)

    Scenario: Normal path runs a command inside a container
      Given the session container "abcd1234-demo" is running
      When the model calls eval-docker with {"op": "exec", "args": {"container": "abcd1234-demo", "cmd": ["ls", "/"]}}
      Then the result shows the captured stdout of "docker exec abcd1234-demo ls /"
      # src: extension/tools/docker.ts:218-219

    Scenario: Exec reports a non-zero exit code as a refusal with the output shown
      Given the session container "abcd1234-demo" is running
      When the model calls eval-docker with {"op": "exec", "args": {"container": "abcd1234-demo", "cmd": ["ls", "/missing"]}}
      Then the result is a refusal 'REFUSED HOST: the command in the container failed: <code and stderr>. Call: eval-docker {"op": "exec", ...}', and the container state did not change
      # src: extension/tools/docker.ts:224

    Scenario: Exec without a command is refused
      Given a running container "c" exists
      When the model calls eval-docker with {"op": "exec", "args": {"container": "c"}}
      Then the result is a refusal 'REFUSED ARGS: "container" and a non-empty "cmd" are required. Call: eval-docker {"op": "exec", "args": {"container": "c", "cmd": ["ls"]}}' and no command ran
      # src: extension/tools/docker.ts:215-217

  Rule: reading logs (op logs)

    Scenario: Normal path returns the tail of the container log
      Given the session container "abcd1234-demo" exists
      When the model calls eval-docker with {"op": "logs", "args": {"container": "abcd1234-demo", "tail": 50}}
      Then the result shows the output of "docker logs --tail 50 abcd1234-demo"
      # src: extension/tools/docker.ts:231-235

    Scenario: A container name without the session prefix is repeated with it
      Given the session container "abcd1234-demo" exists and the model names it "demo"
      When the model calls eval-docker with {"op": "logs", "args": {"container": "demo"}} and docker answers "No such container: demo"
      Then docker receives "logs --tail 100 demo" and then "logs --tail 100 abcd1234-demo", and the result shows the log
      # src: extension/tools/docker.ts:180-189

    Scenario: rm with a short name checks the session container after docker says there is no such container
      Given the session container "abcd1234-demo" exists and the model names it "demo"
      When the model calls eval-docker with {"op": "rm", "args": {"container": "demo"}} and the ownership check of "demo" answers "No such container: demo"
      Then the ownership check repeats with "abcd1234-demo", the container is removed, and the result is not a refusal
      # src: extension/tools/docker.ts:148-151

    Scenario: Logs of an unknown container are refused
      Given no container named "ghost" exists
      When the model calls eval-docker with {"op": "logs", "args": {"container": "ghost"}}
      Then the result is a refusal 'REFUSED HOST: the log is unavailable: <docker error>. Call: eval-docker {"op": "logs", "args": {"container": "ghost"}}' and no log was produced
      # src: extension/tools/docker.ts:237-240

    Scenario: Logs with since returns only the recent part of the log
      Given the session container "abcd1234-demo" exists and has been writing logs for an hour
      When the model calls eval-docker with {"op": "logs", "args": {"container": "abcd1234-demo", "since": "10m"}}
      Then docker receives "docker logs --since 10m abcd1234-demo" and the result shows only the log lines of the last 10 minutes
      # src: src/docker.ts:129-136

    Scenario: Logs without since keeps the default tail behaviour
      Given the session container "abcd1234-demo" exists
      When the model calls eval-docker with {"op": "logs", "args": {"container": "abcd1234-demo"}}
      Then docker receives "docker logs abcd1234-demo" without --since and the result shows the default tail
      # src: src/docker.ts:129-133

    Scenario: Logs without a container or service name are refused
      Given the session has at least one container
      When the model calls eval-docker with {"op": "logs", "args": {}}
      Then the result is a refusal 'REFUSED ARGS: a container or service name is required. Call: eval-docker {"op": "logs", "args": {"container": "c"}}' and no docker call ran
      # src: extension/tools/docker.ts:244-246

    Scenario: Logs of a compose service run through compose with the session project
      Given the session compose stack "povodok-<first 8 of sessionId>-web" is up
      When the model calls eval-docker with {"op": "logs", "args": {"service": "web", "tail": 10}}
      Then docker receives "docker compose -p povodok-<first 8 of sessionId>-web logs --tail 10 web" and the result shows the service log with a code status line
      # src: extension/tools/docker.ts:253-256

    Scenario: Logs with dedupe collapses repeated lines with a count
      Given the session container "abcd1234-demo" has printed the same line four times in a row
      When the model calls eval-docker with {"op": "logs", "args": {"container": "abcd1234-demo", "dedupe": true}}
      Then the result shows "ready (x4)" for four repeated "ready" lines and a final meta line "tokens_saved=<n>" with n above 0
      # src: extension/tools/docker.ts:263-266

  Rule: waiting for a container state (op wait)

    Scenario: Normal path polls inspect until the wanted state is observed
      Given the session container "abcd1234-demo" is starting its healthcheck
      When the model calls eval-docker with {"op": "wait", "args": {"container": "abcd1234-demo", "state": "healthy", "timeout_s": 60}}
      Then docker receives "docker inspect --format {{json .State}} abcd1234-demo" once per second and the result is '{"ok":true,"state":"healthy","ms":4200}' with a "tokens_saved=" meta line
      # src: extension/tools/docker.ts:268-301

    Scenario: Waiting on an unknown container is refused after one inspect
      Given no container named "ghost" exists
      When the model calls eval-docker with {"op": "wait", "args": {"container": "ghost", "state": "running"}}
      Then the result is a refusal 'REFUSED HOST: container ghost not found: <docker error>. Call: eval-docker {"op": "wait", "args": {"container": "ghost", "state": "running"}}' and only one docker call ran
      # src: extension/tools/docker.ts:279-282

    Scenario: A container that never becomes healthy times out with the last log line
      Given the session container "abcd1234-demo" has a healthcheck stuck at "starting"
      When the model calls eval-docker with {"op": "wait", "args": {"container": "abcd1234-demo", "state": "healthy", "timeout_s": 60}}
      Then the result is '{"ok":false,"state":"starting","ms":60000,"last_log":"<last log line>"}' with a "tokens_saved=" meta line
      # src: extension/tools/docker.ts:290-297

    Scenario: An invalid state is refused without polling
      Given the session has at least one container
      When the model calls eval-docker with {"op": "wait", "args": {"container": "c1", "state": "restarting"}}
      Then the result is a refusal 'REFUSED ARGS: "state" must be healthy, running or exited. Call: ...' and no docker call ran
      # src: extension/tools/docker.ts:270-272

  Rule: answering port questions (op port)

    Scenario: A port published by a session container names the container
      Given the session container "abcd1234-web" publishes 127.0.0.1:8080->80/tcp
      When the model calls eval-docker with {"op": "port", "args": {"port": 8080}}
      Then the result is '{"port":8080,"container":"abcd1234-web"}' with a "tokens_saved=" meta line
      # src: extension/tools/docker.ts:325-334

    Scenario: A port nobody publishes answers free
      Given no container publishes port 8080
      When the model calls eval-docker with {"op": "port", "args": {"port": 8080}}
      Then the result is '{"port":8080,"state":"free"}' with a "tokens_saved=" meta line
      # src: extension/tools/docker.ts:326

    Scenario: A port owned by a foreign container is refused
      Given the owner's unlabeled container "other-server" publishes 0.0.0.0:8080->80/tcp
      When the model calls eval-docker with {"op": "port", "args": {"port": 8080}}
      Then the result is a refusal 'REFUSED POLICY: port 8080 is published by other-server, which does not belong to this session. Call: ...' naming "task" and no container was touched
      # src: extension/tools/docker.ts:327-333

    Scenario: Asking for a free port picks an unpublished port between 30000 and 40000
      Given the only published host port is the range 30000-30010
      When the model calls eval-docker with {"op": "port", "args": {"free": true}}
      Then the result is '{"port":30011,"state":"free"}' with a "tokens_saved=" meta line
      # src: extension/tools/docker.ts:318-323

    Scenario: Port without a port number and without free is refused
      Given the docker daemon is reachable
      When the model calls eval-docker with {"op": "port", "args": {}}
      Then the result is a refusal 'REFUSED ARGS: a positive "port" or "free": true is required. Call: ...' and no docker call ran
      # src: extension/tools/docker.ts:301-304

  Rule: disk accounting (op df)

    Scenario: Normal path reports the session container sizes and the sandbox usage
      Given the session has a container "web" using 1.5MB and a container "db" using 0B, and the docker daemon is reachable
      When the model calls eval-docker with {"op": "df"}
      Then docker receives "docker ps -a --filter label=povodok.session=<sessionId> --format {{.Names}}\\t{{.Size}}", and the result is '{"containers":[{"name":"web","size":"1.5MB (virtual 40MB)"},{"name":"db","size":"0B 0B"}],"ramBytes":<sandbox tmpfs bytes>,"diskBytes":<sandbox disk bytes>}' with a "tokens_saved=" meta line
      # src: extension/tools/docker.ts:343-357

    Scenario: The docker call behind df fails
      Given the docker daemon is unreachable
      When the model calls eval-docker with {"op": "df"}
      Then the result is a refusal 'REFUSED HOST: the disk usage is unavailable: <docker error>. Call: eval-docker {"op": "df"}' and no sizes are reported
      # src: extension/tools/docker.ts:344-347

  Rule: cleaning up the session (op cleanup)

    Scenario: Normal path stops, tears down and removes every session container
      Given the session has two containers of the compose project "povodok-<first 8 of sessionId>-stack" and one standalone container
      When the model calls eval-docker with {"op": "cleanup"}
      Then docker receives "docker compose -p povodok-<first 8 of sessionId>-stack down", then "docker rm -f <standalone>", and the result is '{"removed":3}' with a "tokens_saved=" meta line
      # src: extension/tools/docker.ts:340-364

    Scenario: Cleanup with nothing to remove answers removed 0
      Given the session has no containers
      When the model calls eval-docker with {"op": "cleanup"}
      Then the result is '{"removed":0}' with a "tokens_saved=" meta line and no compose or rm call ran
      # src: extension/tools/docker.ts:349-364

    Scenario: Session end tears the session down on its own
      Given the session has a compose stack and one standalone container left, and the session ends
      When the host fires session_shutdown after session_start named this session
      Then the stack is taken down and the standalone container removed with the same calls as op cleanup, a failure is only logged to POVODOK_LOG, nothing is thrown, and no shutdown runs for an unknown or "nosession" session
      # src: extension/tools/docker.ts:540-547

    Scenario: A stack that refuses to go down fails the cleanup
      Given the session has a compose project and the docker daemon rejects "docker compose down"
      When the model calls eval-docker with {"op": "cleanup"}
      Then the result is a refusal 'REFUSED HOST: the stack <project> was not stopped: <docker error>. Call: eval-docker {"op": "cleanup"}' and the containers still exist
      # src: extension/tools/docker.ts:350-355

  Rule: pruning stopped containers (op prune)

    Scenario: Normal path removes only this session's stopped containers
      Given a stopped container of this session and a stopped container of another session exist
      When the model calls eval-docker with {"op": "prune"}
      Then docker receives "docker container prune --force --filter label=povodok.session=<sessionId>", only the session container is removed and the other session's container survives
      # src: src/docker.ts:172-182

    Scenario: Prune with a task quote removes all stopped containers
      Given stopped containers of this session, of another session and of the owner exist, and the owner's request says "clean up all the stopped stands"
      When the model calls eval-docker with {"op": "prune", "args": {"task": "clean up all the stopped stands"}}
      Then docker receives "docker container prune --force" without the label filter, all stopped containers are removed, and the result names the quoted task
      # src: src/docker.ts:172-182

    Scenario: An empty task on prune keeps the session filter
      Given stopped containers of this session and of another session exist
      When the model calls eval-docker with {"op": "prune", "args": {"task": ""}}
      Then docker receives "docker container prune --force --filter label=povodok.session=<sessionId>" and only the session container is removed
      # src: src/docker.ts:173-178

    Scenario: Prune failure is reported
      Given the docker daemon rejects the prune command
      When the model calls eval-docker with {"op": "prune"}
      Then the result is a refusal 'REFUSED HOST: the cleanup failed: <docker error>. Call: eval-docker {"op": "prune"}' and the stopped containers still exist
      # src: extension/tools/docker.ts:246-251

  Rule: stopping a container (op stop)

    Scenario: Normal path stops an own container after the label check
      Given the session container "abcd1234-demo" is running with label povodok.session=<sessionId>
      When the model calls eval-docker with {"op": "stop", "args": {"container": "abcd1234-demo"}}
      Then docker first receives "docker inspect --format {{ index .Config.Labels \"povodok.session\" }} abcd1234-demo", the label matches the session, then "docker stop -t 10 abcd1234-demo" runs and the result shows its output
      # src: extension/tools/docker.ts:127-142

    Scenario: Stopping a container of another session is refused with no action
      Given a container "other-demo" labeled povodok.session=<different session id> is running
      When the model calls eval-docker with {"op": "stop", "args": {"container": "other-demo"}}
      Then the result is a refusal 'REFUSED POLICY: container other-demo does not belong to this session. Call: eval-docker {"op": "stop", "args": {"container": "other-demo", "task": "<quote from the owner's request that requires it>"}}' naming "task", and the container is still running
      # src: extension/tools/docker.ts:135-142

    Scenario: Stopping an owner's unlabeled container without a task is refused with the ready call
      Given a container "manual-nginx" started by the owner with no session label is running
      When the model calls eval-docker with {"op": "stop", "args": {"container": "manual-nginx"}}
      Then the result is a refusal 'REFUSED POLICY: container manual-nginx does not belong to this session' followed by the ready command 'eval-docker {"op": "stop", "args": {"container": "manual-nginx", "task": "<quote from the owner's request that requires it>"}}' and the container is still running
      # src: extension/tools/docker.ts:135-142

    Scenario: Stopping an owner's container with a task quote runs the action
      Given a container "manual-nginx" started by the owner is running and the owner's request says "stop the nginx, I am rebuilding it"
      When the model calls eval-docker with {"op": "stop", "args": {"container": "manual-nginx", "task": "stop the nginx, I am rebuilding it"}}
      Then docker first confirms the label is empty, then "docker stop -t 10 manual-nginx" runs, the result names the quoted task and the container is stopped
      # src: extension/tools/docker.ts:144-157

    Scenario: A failed ownership check cancels the action
      Given the docker daemon cannot inspect the container
      When the model calls eval-docker with {"op": "stop", "args": {"container": "abcd1234-demo"}}
      Then the result is a refusal 'REFUSED HOST: the ownership check failed: <docker error>. Call: eval-docker {"op": "stop", "args": {"container": "abcd1234-demo"}}' and the container is still running
      # src: extension/tools/docker.ts:131-134

    Scenario: Stop without a container name is refused
      Given the session has at least one container
      When the model calls eval-docker with {"op": "stop", "args": {}}
      Then the result is a refusal 'REFUSED ARGS: a non-empty container name is required. Call: eval-docker {"op": "stop", "args": {"container": "c"}}' and no docker call ran
      # src: extension/tools/docker.ts:126-128

  Rule: removing a container (op rm)

    Scenario: Normal path removes an own container after the label check
      Given the session container "abcd1234-demo" exists with label povodok.session=<sessionId>
      When the model calls eval-docker with {"op": "rm", "args": {"container": "abcd1234-demo", "volumes": true}}
      Then docker confirms the session label, then runs "docker rm -v abcd1234-demo" and the result shows its output
      # src: src/docker.ts:181-187

    Scenario: Removing a container of another session without a task is refused with the ready call
      Given a container "other-demo" labeled povodok.session=<different session id> exists
      When the model calls eval-docker with {"op": "rm", "args": {"container": "other-demo"}}
      Then the result is a refusal 'REFUSED POLICY: container other-demo does not belong to this session' followed by the ready command 'eval-docker {"op": "rm", "args": {"container": "other-demo", "task": "<quote from the owner's request that requires it>"}}' and the container still exists
      # src: extension/tools/docker.ts:135-142

    Scenario: Removing a stale container of another session with a task quote runs the action
      Given a container "other-demo" labeled povodok.session=<different session id> exists and the owner's request says "delete the stand the crashed session left behind"
      When the model calls eval-docker with {"op": "rm", "args": {"container": "other-demo", "task": "delete the stand the crashed session left behind"}}
      Then docker first confirms the foreign label, then "docker rm other-demo" runs, the result names the quoted task and the container no longer exists
      # src: extension/tools/docker.ts:144-157

    Scenario: Rm without a container name is refused
      Given the session has at least one container
      When the model calls eval-docker with {"op": "rm", "args": {"force": true}}
      Then the result is a refusal 'REFUSED ARGS: a non-empty container name is required. Call: eval-docker {"op": "rm", "args": {"container": "c"}}' and no container was removed
      # src: extension/tools/docker.ts:126-128

  Rule: bringing up a compose stack (op compose-up)

    Scenario: Normal path generates, validates and starts the stack
      Given a spec file exists at "/tmp/demo/spec.json" and the docker daemon is reachable
      When the model calls eval-docker with {"op": "compose-up", "args": {"name": "demo", "specPath": "/tmp/demo/spec.json", "composePath": "/tmp/demo/docker-compose.yml"}}
      Then the result reports "compose file written: /tmp/demo/docker-compose.yml", the file exists on disk with default limits baked in (1 CPU, 512M, 256 processes, ports bound to 127.0.0.1), the project name is "povodok-<first 8 of sessionId>-demo", and the final part is the output of "docker compose -p povodok-...-demo ps"
      # src: extension/tools/docker.ts:280-314

    Scenario: A script step generates the compose file through python3
      Given a spec file exists at "/tmp/demo/spec.json"
      When the model calls eval-docker with {"op": "compose-up", "args": {"name": "demo", "specPath": "/tmp/demo/spec.json", "composePath": "/tmp/demo/docker-compose.yml"}}
      Then step 1 runs "python3 <compose scripts>/gen_compose.py --spec /tmp/demo/spec.json --stdout" directly without a docker prefix, its stdout is written to composePath, and step 2 runs the validate_compose.py script the same way
      # src: extension/tools/docker.ts:38-49

    Scenario: Missing compose parameters are refused
      Given a spec file exists but the required composePath was not given
      When the model calls eval-docker with {"op": "compose-up", "args": {"name": "demo"}}
      Then the result is a refusal 'REFUSED ARGS: "name", "specPath" and "composePath" are required' with the ready call and nothing was generated
      # src: extension/tools/docker.ts:283-285

    Scenario: Compose file missing or spec invalid fails the step and stops the stack
      Given the spec file "/tmp/demo/spec.json" does not exist
      When the model calls eval-docker with {"op": "compose-up", "args": {"name": "demo", "specPath": "/tmp/demo/spec.json", "composePath": "/tmp/demo/docker-compose.yml"}}
      Then the result is a refusal 'REFUSED HOST: step 1 of 4 failed: <error>. Call: eval-docker {"op": "compose-up", ...}' naming the exact ready call, no compose file was written and no container started
      # src: extension/tools/docker.ts:296-300

    Scenario: Compose-up on a project that is already up is a short answer
      Given the stack "povodok-<first 8 of sessionId>-demo" is already up with running containers
      When the model calls eval-docker with {"op": "compose-up", "args": {"name": "demo", "specPath": "/tmp/demo/spec.json", "composePath": "/tmp/demo/docker-compose.yml"}}
      Then the result is '{"already":true,"project":"povodok-<first 8 of sessionId>-demo"}' with a "tokens_saved=" meta line and compose was not run again
      # src: extension/tools/docker.ts:413-417

    Scenario: The generated compose file carries per-service logging limits
      Given a spec file exists at "/tmp/demo/spec.json" and the generated compose file declares the services "web" and "db"
      When the model calls eval-docker with {"op": "compose-up", "args": {"name": "demo", "specPath": "/tmp/demo/spec.json", "composePath": "/tmp/demo/docker-compose.yml"}}
      Then the file on disk contains, inside every service that does not already declare logging, the block "logging: driver: json-file, options: max-size \"10m\", max-file \"3\"", and a file without a services key is written unchanged
      # src: extension/tools/docker.ts:423-427

    Scenario: The compose file cannot be written to disk
      Given step 1 succeeded but the directory "/proc/readonly" cannot be created
      When the model calls eval-docker with {"op": "compose-up", "args": {"name": "demo", "specPath": "/tmp/demo/spec.json", "composePath": "/proc/readonly/compose.yml"}}
      Then the result is a refusal 'REFUSED HOST: the compose file was not written to /proc/readonly/compose.yml: <filesystem error>. Call: eval-docker {"op": "compose-up", ...}' and no stack started
      # src: extension/tools/docker.ts:305-308

  Rule: tearing down a compose stack (op compose-down)

    Scenario: Normal path stops the session's stack
      Given the stack "povodok-<first 8 of sessionId>-demo" is up
      When the model calls eval-docker with {"op": "compose-down", "args": {"name": "demo", "volumes": true}}
      Then docker receives "docker compose -p povodok-<first 8 of sessionId>-demo down --volumes" and the result shows its output
      # src: src/docker.ts:234-249

    Scenario: Compose-down of a foreign project without a task is refused with the ready call
      Given a compose stack "povodok-other-demo" of another session is up
      When the model calls eval-docker with {"op": "compose-down", "args": {"project": "povodok-other-demo"}}
      Then the result is a refusal 'REFUSED POLICY: a compose project of another session requires "task"' with the ready command 'eval-docker {"op": "compose-down", "args": {"project": "povodok-other-demo", "task": "<quote from the owner's request that requires it>"}}' and the stack keeps running
      # src: extension/tools/docker.ts:323-329

    Scenario: Compose-down of a foreign project with a task quote stops it
      Given a compose stack "povodok-other-demo" of another session is up and the owner's request says "shut down the stale stack"
      When the model calls eval-docker with {"op": "compose-down", "args": {"project": "povodok-other-demo", "task": "shut down the stale stack"}}
      Then docker receives "docker compose -p povodok-other-demo down", the result names the quoted task and the stack is stopped
      # src: extension/tools/docker.ts:330-341

    Scenario: Compose-down without a project name is refused
      Given a compose stack is running
      When the model calls eval-docker with {"op": "compose-down", "args": {}}
      Then the result is a refusal 'REFUSED ARGS: "name" is required' with the ready call and the stack kept running
      # src: extension/tools/docker.ts:320-322

    Scenario: Compose-down of a stack that is not up is reported
      Given no stack with the session's project name exists
      When the model calls eval-docker with {"op": "compose-down", "args": {"name": "demo"}}
      Then the result is a refusal 'REFUSED HOST: the stack was not stopped: <docker output>. Call: eval-docker {"op": "compose-down", ...}'
      # src: extension/tools/docker.ts:337-340

  Rule: raw and compose make eval-docker the single docker entry

    Scenario: op raw runs the docker arguments as they stand
      Given a runner that answers with an image list
      When the model calls eval-docker with {"op": "raw", "args": ["images"]}
      Then docker is called with ["images"] and the answer shows the list with code=0
      # src: extension/tools/docker.ts:482-500

    Scenario: op ps answers with the columns the model asked for, one container per line
      Given a runner that answers with a table of two containers
      When the model calls eval-docker with {"op": "ps", "args": {"fields": ["names"]}}
      Then the answer is "web", "api" and "total=2" on three lines
      # src: extension/tools/docker.ts:232-235

    Scenario: A lifecycle command handed to op raw comes back to its operation
      Given a runner that records every call
      When the model calls eval-docker with {"op": "raw", "args": ["system", "prune", "-af"]}
      Then the result is a refusal 'REFUSED ARGS: system prune is the work of op prune. Call: eval-docker {"op": "prune"}' and docker is not called
      # src: extension/tools/docker.ts:486-490

    Scenario: A docker call that deletes or stops a resource needs the owner task
      Given a runner that records every call
      When the model calls eval-docker with {"op": "raw", "args": ["network", "rm", "sig-exp"]} without a task
      Then the result is a refusal 'REFUSED POLICY: this docker call deletes or stops a resource; quote the owner task in "task". Call: eval-docker -j '{"op":"raw","args":["network","rm","sig-exp"],"task":"<quote of the owner task that requires it>"}'
      And the same call with a task runs the arguments
      # src: src/docker.ts:9-9

    Scenario: A compose file without a project name becomes a stack of the session
      Given a runner that records every call and the working directory /tmp/stack
      When the model calls eval-docker with {"op": "compose", "args": {"dir": "/tmp/stack", "cmd": ["up", "-d"]}}
      Then docker is called with ["compose", "-p", "<session prefix>-stack", "up", "-d"] in /tmp/stack
      # src: extension/tools/docker.ts:502-521

    Scenario: Compose down on a project outside the session needs the owner task
      Given a runner that records every call
      When the model calls eval-docker with {"op": "compose", "args": {"dir": "/tmp", "cmd": ["-p", "migration-cb", "down"]}}
      Then the result is a refusal 'REFUSED POLICY: compose project migration-cb does not belong to this session. Call: eval-docker -j '{"op":"compose","args":{"dir":"/tmp","cmd":["-p","migration-cb","down"],"task":"<quote of the owner task that requires it>"}}'
      # src: extension/tools/docker.ts:512-516

    Scenario: run and exec carry extra flags to docker and refuse the flags that name the container
      Given a runner that records every call
      When the model calls eval-docker with {"op": "run", "args": {"name": "web", "image": "alpine", "extra": ["--name", "x"]}}
      Then the result is a refusal 'REFUSED ARGS: extra cannot carry --name, --cpus, --memory, -m, --pids-limit, --log-driver, --log-opt, -d, --detach, --rm: name them with the keys of the operation. Call: eval-docker {"op": "run", "args": {"name": "demo", "image": "alpine"}}'
      # src: extension/tools/docker.ts:93-96

  Rule: dispatch and infrastructure errors

    Scenario: Unknown operation is refused with the list of valid operations
      Given the docker daemon is reachable
      When the model calls eval-docker with {"op": "restart"}
      Then the result is a refusal 'REFUSED ARGS: unknown operation "restart"; valid: ps, run, exec, logs, wait, port, cleanup, stop, rm, prune, compose-up, compose-down, compose, raw. Call: eval-docker {"op": "ps"}' naming "ps, run, exec, logs, wait, port, cleanup, stop, rm, prune, compose-up, compose-down"
      # src: extension/tools/docker.ts:343-348

    Scenario: An unexpected error is reported as an interrupted operation
      Given the runner throws an unexpected exception mid-operation
      When the model calls eval-docker with {"op": "ps"}
      Then the result is a refusal 'REFUSED INTERNAL: operation ps was interrupted: <error>. Call: eval-docker {"op": "ps"}'
      # src: extension/tools/docker.ts:350-352
