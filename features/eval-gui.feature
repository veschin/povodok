Feature: Window budget
  eval-gui runs a graphical command on the session display, but only while the
  session budget grants windows.

  Rule: window budget gate
    Scenario: Zero windows is refused with the causes and a ready alternative
      Given the session verdict for windows is 0 with presence signals "owner away" and reasons "no grant"
      When the model calls eval-gui with {"command": "xeyes"}
      Then the tool refuses with "Opening windows is forbidden by the session budget (owner away; no grant). Use the eval-headless tool instead of eval-gui."
      # src: extension/tools/gui.ts:84

    Scenario: Zero windows with no signals falls back to budget reasons
      Given the session verdict for windows is 0 with no presence signals and reasons "budget exhausted"
      When the model calls eval-gui with {"command": "xeyes"}
      Then the tool refuses with "Opening windows is forbidden by the session budget (budget exhausted)."
      # src: extension/tools/gui.ts:84

    Scenario: Zero windows with neither signals nor reasons names the default cause
      Given the session verdict for windows is 0 with no presence signals and no reasons
      When the model calls eval-gui with {"command": "xeyes"}
      Then the tool refuses with "Opening windows is forbidden by the session budget (the session budget grants no windows)."
      # src: extension/tools/gui.ts:84

    Scenario: One window allowed runs the graphical command
      Given the session budget grants 1 window
      When the model calls eval-gui with {"command": "xeyes"}
      Then the child runs and the result text contains "code="
      # src: extension/tools/gui.ts:105

  Rule: input validation
    Scenario: An empty command is refused
      Given the eval-gui tool is registered for the session
      When the model calls eval-gui with {"command": "   "}
      Then the tool refuses with "Give a non-empty command for the graphical program."
      # src: extension/tools/gui.ts:70

    Scenario: A missing command parameter is refused
      Given the eval-gui tool is registered for the session
      When the model calls eval-gui with {}
      Then the tool refuses with "Give a non-empty command for the graphical program."
      # src: extension/tools/gui.ts:68

  Rule: policy screening
    Scenario: A command blocked by policy is refused with reasons and replacements
      Given the eval-gui tool is registered for the session
      When the model calls eval-gui with {"command": "sudo rm -rf /tmp/x"}
      Then the tool refuses with "The command is blocked by policy:"
      And the refusal lists each block reason followed by "Allowed replacement: <alternative>"
      # src: extension/tools/gui.ts:88

  Rule: session display environment
    Scenario: The child inherits DISPLAY from the host environment
      Given the host environment has DISPLAY=":1"
      When the model calls eval-gui with {"command": "xeyes"}
      Then the child runs with DISPLAY=":1"
      # src: extension/tools/gui.ts:58

    Scenario: Without DISPLAY in the host env the child falls back to ":1"
      Given the host environment has no DISPLAY
      When the model calls eval-gui with {"command": "xeyes"}
      Then the child runs with DISPLAY=":1"
      # src: extension/tools/gui.ts:51

    Scenario: The child env strips Wayland variables
      Given the host environment has WAYLAND_DISPLAY="wayland-0" and HYPRLAND_INSTANCE_SIGNATURE
      When the model calls eval-gui with {"command": "xeyes"}
      Then the child env has neither WAYLAND_DISPLAY nor HYPRLAND_INSTANCE_SIGNATURE
      # src: extension/tools/gui.ts:54

  Rule: execution bounds
    Scenario: Output is bounded by the tail limit
      Given the eval-gui tool is registered for the session
      When the model calls eval-gui with {"command": "xmessage -center hello 2>&1 | head -100000"}
      Then the result text is trimmed to the tail limit and contains " output truncated"
      # src: extension/tools/gui.ts:120

    Scenario: A custom timeout_s bounds the run
      Given the eval-gui tool is registered for the session
      When the model calls eval-gui with {"command": "xeyes", "timeout_s": 2}
      Then the run is launched with timeoutMs 2000
      # src: extension/tools/gui.ts:120

    Scenario: A command that is not graphical still runs and reports its exit code
      Given the eval-gui tool is registered for the session
      When the model calls eval-gui with {"command": "echo hi"}
      Then the result text is "hi\ncode=0 time=<ms> ms"
      # src: extension/tools/gui.ts:120

    Scenario: No output yields only the status line
      Given the eval-gui tool is registered for the session
      When the model calls eval-gui with {"command": "true"}
      Then the result text matches "code=0 time=<ms> ms"
      # src: extension/tools/gui.ts:117

    Scenario: A runner failure is a refusal naming the error
      Given the eval-gui tool is registered for the session
      When the model calls eval-gui with {"command": "xeyes"} and the runner throws "no X server"
      Then the tool refuses with "Running the command failed: no X server"
      # src: extension/tools/gui.ts:117

  Rule: screenshot of the live session
    Scenario: screenshot: true captures the live display after the command finishes
      Given the eval-gui tool is registered for the session
      When the model calls eval-gui with {"command": "xeyes", "screenshot": true}
      Then grim runs with the png path after the command
      And magick runs with -resize 1024x> on the same png
      # src: extension/tools/gui.ts:145

    Scenario: The screenshot is stored in the session sandbox and shown to the model
      Given the session sandbox root is /tmp/omp-sandbox/abcdef12
      When the model calls eval-gui with {"command": "xeyes", "screenshot": true}
      Then the result text contains "Screenshot: /tmp/omp-sandbox/abcdef12/shot-1.png"
      And the result carries an image content block with base64 data and mimeType image/png
      # src: extension/tools/gui.ts:139

    Scenario: The next screenshot in the same session takes the next shot number
      Given a previous eval-gui call captured shot-1.png
      When the model calls eval-gui again with {"command": "xeyes", "screenshot": true}
      Then grim writes /tmp/omp-sandbox/abcdef12/shot-2.png
      # src: extension/tools/gui.ts:142

    Scenario: A failed capture is a refusal naming grim with the command result kept
      Given the capture command fails or grim is not installed
      When the model calls eval-gui with {"command": "xeyes", "screenshot": true}
      Then the tool refuses with "Refused: the screenshot could not be taken: `grim`"
      And the refusal still contains the command output and its status line
      # src: extension/tools/gui.ts:148

    Scenario: A failed magick resize is a refusal naming magick
      Given grim succeeds but magick is missing
      When the model calls eval-gui with {"command": "xeyes", "screenshot": true}
      Then the tool refuses with "Refused: the screenshot could not be taken: `magick` resize failed"
      # src: extension/tools/gui.ts:159

    Scenario: Without screenshot the result stays text-only and no capture runs
      Given the eval-gui tool is registered for the session
      When the model calls eval-gui with {"command": "xeyes"}
      Then only the command itself runs and the result carries a single text block
      # src: extension/tools/gui.ts:133

  Rule: crop, scale and diff of screenshots
    Scenario: crop and scale_w shape the magick resize arguments
      Given the eval-gui tool is registered for the session
      When the model calls eval-gui with {"command": "xeyes", "screenshot": true, "crop": {"x": 10, "y": 20, "w": 100, "h": 50}, "scale_w": 512}
      Then magick runs with -crop 100x50+10+20 +repage -resize 512x> on the same png
      # src: extension/tools/gui.ts:156

    Scenario: scale_w alone caps the screenshot width at the given size
      Given the eval-gui tool is registered for the session
      When the model calls eval-gui with {"command": "xeyes", "screenshot": true, "scale_w": 512}
      Then magick runs with -resize 512x> on the same png
      # src: extension/tools/gui.ts:156

    Scenario: diff_shot compares with the previous shot of the session and reports the change box
      Given a previous eval-gui call captured shot-1.png
      When the model calls eval-gui with {"command": "xeyes", "screenshot": true, "diff_shot": true}
      Then magick compare runs with -metric AE -fuzz 8% on shot-1 and shot-2
      And the result text contains "diff: {"changed":true,"box":[10,20,32,24]"
      # src: extension/tools/gui.ts:165

    Scenario: diff_shot on the first shot of a session has no previous image to compare
      Given no screenshot was captured in the session yet
      When the model calls eval-gui with {"command": "xeyes", "screenshot": true, "diff_shot": true}
      Then no magick compare runs and the result has no diff line
      # src: extension/tools/gui.ts:165

  Rule: observation after the command
    Scenario: observe with ocr and windows runs tesseract and hyprctl after the command
      Given the eval-gui tool is registered for the session
      When the model calls eval-gui with {"command": "xeyes", "screenshot": true, "observe": {"ocr": true, "windows": true}}
      Then tesseract runs with -l eng+rus tsv on the captured png
      And hyprctl runs with -j clients
      And the result text contains OCR lines with centre coordinates and the window titles as one JSON array
      # src: extension/tools/gui.ts:172

    Scenario: observe.wait_ms waits before observing
      Given the eval-gui tool is registered for the session
      When the model calls eval-gui with {"command": "xeyes", "screenshot": true, "observe": {"ocr": true, "wait_ms": 500}}
      Then the observation starts 500 ms after the command finished
      # src: extension/tools/gui.ts:173

  Rule: waiting for a window
    Scenario: wait_window reports the window once hyprctl shows it
      Given the eval-gui tool is registered for the session
      When the model calls eval-gui with {"command": "xeyes", "wait_window": {"title": "Save As", "timeout_ms": 10000}}
      Then the result text contains {"found":true,"ms":<elapsed>,"window":{"title":"Save As","x":100,"y":50,"w":640,"h":480}}
      # src: extension/tools/gui.ts:177

    Scenario: wait_window without a match ends at the timeout with the titles seen and a ready retry call
      Given no window titled "Save As" appears
      When the model calls eval-gui with {"command": "xeyes", "wait_window": {"title": "Save As", "timeout_ms": 10000}}
      Then the result text contains {"found":false,"ms":10000,"windows":[<titles>]}
      And the result text contains "Call: eval-gui" with the same wait_window parameters
      # src: extension/tools/gui.ts:193
