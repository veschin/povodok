Feature: Headless display
  eval-headless runs a command in the session's private virtual Xvfb display,
  with no access to the live desktop.

  Rule: private display allocation
    Scenario: A headless command gets a private display of at least :100
      Given the session has no Xvfb yet and /tmp/.X11-unix holds only the user's X1
      When the model calls eval-headless with {"command": "xeyes"}
      Then the child runs with DISPLAY set to a number between :100 and :199
      And the child never sees DISPLAY=":1"
      # src: extension/runtime.ts:385

    Scenario: The first command waits until the private display accepts connections
      Given the session has no Xvfb yet and a fresh Xvfb needs a moment before it listens
      When the model calls eval-headless with {"command": "xdpyinfo | head -1"}
      Then the command runs only after a connection to the display socket succeeds
      And the result names the private display instead of "unable to open display"
      And a server that exits at once is replaced on the next free display
      # src: extension/runtime.ts:445

    Scenario: The private display is never the live user's :1
      Given the live desktop runs on DISPLAY=":1"
      When the model calls eval-headless with {"command": "chromium --headless --dump-dom about:blank"}
      Then the child's DISPLAY differs from ":1"
      # src: extension/runtime.ts:272

    Scenario: The child env drops the live desktop variables
      Given the host environment carries WAYLAND_DISPLAY and HYPRLAND_INSTANCE_SIGNATURE
      When the model calls eval-headless with {"command": "xdotool getactivewindow"}
      Then the child env has no WAYLAND_DISPLAY and no HYPRLAND_INSTANCE_SIGNATURE
      # src: extension/tools/headless.ts:46

    Scenario: A GUI program produces output on the private display
      Given the eval-headless tool is registered for the session
      When the model calls eval-headless with {"command": "xdpyinfo -display \"$DISPLAY\" | head -1"}
      Then the result text contains "code=0"
      And the result text contains the name of the private display
      # src: extension/tools/headless.ts:351

    Scenario: The session display is reused across calls in one session
      Given a previous eval-headless call started Xvfb on ":101"
      When the model calls eval-headless again with {"command": "xeyes"}
      Then the child runs with DISPLAY=":101" and no second Xvfb is spawned
      # src: extension/runtime.ts:285

    Scenario: Session shutdown stops the session Xvfb
      Given the session started Xvfb on ":101"
      When the session emits session_shutdown
      Then the Xvfb process receives SIGTERM and the display slot is cleared
      # src: extension/tools/headless.ts:408

  Rule: input validation
    Scenario: An empty command is refused with an allowed example
      Given the eval-headless tool is registered for the session
      When the model calls eval-headless with {"command": "   "}
      Then the tool refuses with "Refused: the command is empty. Allowed call: {\"command\": \"chromium --headless --dump-dom about:blank\"}."
      # src: extension/tools/headless.ts:340

    Scenario: A command that cannot be run returns a refusal naming the error
      Given the eval-headless tool is registered for the session
      When the model calls eval-headless with {"command": "definitely-not-a-real-binary-xyz"}
      And the runner throws on spawn
      Then the tool refuses with a text starting "Refused: the command could not be run:"
      # src: extension/tools/headless.ts:401

  Rule: policy screening
    Scenario: A command blocked by policy is refused with reasons and alternatives
      Given the eval-headless tool is registered for the session
      When the model calls eval-headless with {"command": "sudo rm -rf /tmp/x"}
      Then the tool refuses with "Refused: the command is blocked by policy."
      And the refusal lists each block reason followed by "Allowed call: `<replacement>`"
      # src: extension/tools/headless.ts:345

    Scenario: A policy rewrite is applied before classification and running
      Given the eval-headless tool is registered for the session
      When the model calls eval-headless with {"command": "<command that policy rewrites>"}
      Then the child runs the rewritten command text
      # src: extension/tools/headless.ts:346

    Scenario: A blocked command never starts a process and never touches the display
      Given the eval-headless tool is registered for the session
      When the model calls eval-headless with {"command": "sudo systemctl stop povodok"}
      Then the tool refuses and no new Xvfb is spawned for the session
      # src: extension/tools/headless.ts:345

  Rule: timeout and output bounds
    Scenario: A custom timeout_s is honored, converted from seconds to milliseconds
      Given the eval-headless tool is registered for the session
      When the model calls eval-headless with {"command": "sleep 5", "timeout_s": 1}
      Then the result text contains "code=" and "time=" and the run ends near one second
      # src: extension/tools/headless.ts:350

    Scenario: A timeout_s below 1 is clamped up to 1 second
      Given the eval-headless tool is registered for the session
      When the model calls eval-headless with {"command": "sleep 5", "timeout_s": 0}
      Then the run stops after at most 1 second
      # src: extension/tools/headless.ts:350

    Scenario: The default timeout is 120 seconds when timeout_s is omitted
      Given the eval-headless tool is registered for the session
      When the model calls eval-headless with {"command": "sleep 1"}
      Then the run is launched with a timeout of 120000 ms
      # src: extension/tools/headless.ts:37

    Scenario: A launch failure is reported as code=launch error
      Given the eval-headless tool is registered for the session
      When the model calls eval-headless with {"command": "sh -c 'exit 0'"} and the child fails to spawn
      Then the result text contains "code=launch error"
      # src: extension/tools/headless.ts:359

    Scenario: Oversized output is trimmed by tail and marked as truncated
      Given the eval-headless tool is registered for the session
      When the model calls eval-headless with {"command": "yes povodok | head -100000"}
      Then the result text is bounded to the tail limit and contains " output truncated"
      # src: extension/tools/headless.ts:359

    Scenario: Empty stdout and stderr yield only the status line
      Given the eval-headless tool is registered for the session
      When the model calls eval-headless with {"command": "true"}
      Then the result text matches "code=0 time=<ms> ms"
      # src: extension/tools/headless.ts:359

  Rule: screenshot of the private display
    Scenario: screenshot: true captures the display after the command finishes
      Given the eval-headless tool is registered for the session
      When the model calls eval-headless with {"command": "xeyes", "screenshot": true}
      Then import runs with -window root and the png path after the command
      And magick runs with -resize 1024x> on the same png
      # src: extension/tools/headless.ts:88

    Scenario: The screenshot is stored in the session sandbox and shown to the model
      Given the session sandbox root is /tmp/omp-sandbox/abcdef12
      When the model calls eval-headless with {"command": "xeyes", "screenshot": true}
      Then the result text contains "Screenshot: /tmp/omp-sandbox/abcdef12/shot-1.png"
      And the result carries an image content block with base64 data and mimeType image/png
      # src: extension/tools/headless.ts:86

    Scenario: The next screenshot in the same session takes the next shot number
      Given a previous eval-headless call captured shot-1.png
      When the model calls eval-headless again with {"command": "xeyes", "screenshot": true}
      Then import writes /tmp/omp-sandbox/abcdef12/shot-2.png
      # src: extension/tools/headless.ts:84

    Scenario: A failed capture is a refusal naming the capture tool with the command result kept
      Given the capture command fails or import is not installed
      When the model calls eval-headless with {"command": "xeyes", "screenshot": true}
      Then the tool refuses with "Refused: the screenshot could not be taken: `import`"
      And the refusal still contains the command output and its status line
      # src: extension/tools/headless.ts:90

    Scenario: Without screenshot the result stays text-only and no capture runs
      Given the eval-headless tool is registered for the session
      When the model calls eval-headless with {"command": "xeyes"}
      Then only the command itself runs and the result carries a single text block
      # src: extension/tools/headless.ts:363

  Rule: crop, scale and diff of screenshots
    Scenario: crop and scale_w shape the magick resize arguments
      Given the eval-headless tool is registered for the session
      When the model calls eval-headless with {"command": "xeyes", "screenshot": true, "crop": {"x": 10, "y": 20, "w": 100, "h": 50}, "scale_w": 512}
      Then magick runs with -crop 100x50+10+20 +repage -resize 512x> on the same png
      # src: extension/tools/headless.ts:371

    Scenario: scale_w alone caps the screenshot width at the given size
      Given the eval-headless tool is registered for the session
      When the model calls eval-headless with {"command": "xeyes", "screenshot": true, "scale_w": 512}
      Then magick runs with -resize 512x> on the same png
      # src: extension/tools/headless.ts:371

    Scenario: diff_shot compares with the previous shot of the session and reports the change box
      Given a previous eval-headless call captured shot-1.png
      When the model calls eval-headless with {"command": "xeyes", "screenshot": true, "diff_shot": true}
      Then magick compare runs with -metric AE -fuzz 8% on shot-1 and shot-2
      And the result text contains "diff: {"changed":true,"box":[10,20,32,24]"
      # src: extension/tools/headless.ts:382

    Scenario: diff_shot on the first shot of a session has no previous image to compare
      Given no screenshot was captured in the session yet
      When the model calls eval-headless with {"command": "xeyes", "screenshot": true, "diff_shot": true}
      Then no magick compare runs and the result has no diff line
      # src: extension/tools/headless.ts:382

  Rule: observation after the command
    Scenario: observe with ocr and windows runs tesseract and hyprctl after the command
      Given the eval-headless tool is registered for the session
      When the model calls eval-headless with {"command": "xeyes", "screenshot": true, "observe": {"ocr": true, "windows": true}}
      Then tesseract runs with -l eng+rus tsv on the captured png
      And hyprctl runs with -j clients on the private display environment
      And the result text contains OCR lines with centre coordinates and the window titles as one JSON array
      # src: extension/tools/headless.ts:387

    Scenario: observe.wait_ms waits before observing
      Given the eval-headless tool is registered for the session
      When the model calls eval-headless with {"command": "xeyes", "screenshot": true, "observe": {"ocr": true, "wait_ms": 500}}
      Then the observation starts 500 ms after the command finished
      # src: extension/tools/headless.ts:388

    Scenario: observe without screenshot still captures a shot for OCR
      Given the eval-headless tool is registered for the session
      When the model calls eval-headless with {"command": "xeyes", "observe": {"ocr": true}}
      Then a shot is captured anyway and the result text contains its Screenshot path
      # src: extension/tools/headless.ts:363
