# PenX local workflow

This workflow ships with the installed PenX package. DSH can also load a separately maintained user skill at `~/.dsh/skills/pen-local-design/SKILL.md`. Use the local tools for saved `.pen` files and the **PenX 画板** panel for the live editor.

Load tools with `mcp__penx-local__load_tools` as each phase starts. Loaded definitions stay in the agent's later requests. For a known board, start with `inspect_design`, then use `read_nodes` for structure or `find_nodes` for a target. Use `list_boards` when the file is unknown. Load `apply_batch` and `lint_design` for edits, then `measure_frame` when a layout check is needed.

`find_nodes(file_path, text="Search")` searches text and note layers, joins rich text runs and resolves themed strings, including on hidden layers. Each match includes an ID path and an excerpt. Combine `name` (glob), `text`, `type` and `within`. Use `exact=true` for full name or text matches. Continue with the same filters, `offset=nextOffset` and the first page's `revision` as `expected_revision`. Use `detail="full"` for named ancestor objects. In the CLI use `dsh-penx find FILE --text 'Search'`.

## Capture an app or browser tab

For an opted-in Electron development app, start it with a loopback debugging port, for example `electron --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 .`. Open the target state. Call `list_page_states` with `electron_endpoint="http://127.0.0.1:9222"`, choose the window by title, then pass the same endpoint and `target_id` to `import_page_state`. A `selector` such as `[role=dialog]` scopes the capture to one visible element. The live renderer supplies its current DOM and ordinary form values.

For a fresh anonymous page pass `url`. The optional `viewport` accepts `1280x800`, and `wait` adds milliseconds after load. For a registered state on macOS or Linux use the kit's `devSourceModule`, call `list_page_states(source_file)`, then `import_page_state(source_file, state, expected_text)`. The app's callback can change its visible state.

Fresh URL imports use the bundled DOM converter and a local Chromium-family browser. Run `dsh-penx doctor` for a component and browser check. Windows users can use Edge or Chrome and select a custom location through `PENX_CHROME_PATH`. Current-format local captures also convert without a browser, with visual verification marked incomplete. Keep `verification.converter`, `editableTextMatched`, `render.status` and any warnings with the result.

For a signed-in tab, call `prepare_page_capture(directory)`, load the returned `extensionDirectory` in Chromium with **Load unpacked**, and invoke it on that tab. In a development renderer or UI test, load `rendererScript` and call `await globalThis.penxPageCapture.capture({ root: element })`. Omit `root` for the viewport. Pass the saved `.penx-capture.json` to `import_page_state` as `capture_file`.

Pass `expected_text` unique to the desired state. Report `status`, `verification` and `warnings`. For `partial`, review missing or degraded content. For `needs_confirmation` or `blocked`, verify the selected state. Open a saved result with `open_board(file_path=out)` and keep its resource folder alongside it. The report counts vectorized SVGs and PNG previews. Use `call_live_canvas` on the connected `canvas_id` with `name="execute"` and `input='TakeScreenshot(["NODE_ID"])'` for the live editor's pixels.

Resolve an attached `PenX selection` using the message's `file_path`, `revision`, `mode` and `nodes` with `resolve_selection_reference`. Historical references are read-only. If the tool cannot verify the original selection, ask for a fresh reference. For an editable target use the returned frame and revision. After a conflict resolve the original reference again.

## Edit a paged board or derive states

For a 2.26 board, `read_nodes(file_path, depth=1)` lists pages and their immediate children. `create_design` with `page_name` creates a page around the first frame. Edit inside a frame with `frame_id`. For authorized page changes, pass `document_wide=true` and add or move frames under the chosen page ID. Pages are direct children of the document.

Use `apply_batch` with inline `operations` for small edits. A script can generate a JSON array for many states, then pass its absolute path as `operations_file` with the same scope and `expected_revision`. `dry_run=true` validates the complete batch. File batches return the first 25 results by default. Use `result_limit` to request fewer or more. The CLI also accepts `dsh-penx ops FILE operations.json --within FRAME_ID --expect-revision REVISION`. After a save, confirm the same panel loaded the returned revision using `live_canvas_status`.

## Export design code and assets

In the sidebar select a frame or layer and choose **导出组件**. From an agent use `export_design_assets(file_path, expected_revision, node_ids, format="component")`. Open the returned `previewUrl` in a local browser while the MCP connection is active. `output_directory` defaults to a new folder beside the board. Repeated exports receive separate names. Pass an unused absolute directory to choose another location. The returned `preview` is the saved HTML path for later use with an HTTP server.

Import `mount` from the module listed in the manifest. Call `mount(element, { bindings })`, await `ready` and retain the stylesheet and assets. Bind events, values and link destinations by Pen node ID. For a hand-drawn control set its binding's `element` to `button` or `input`. For React or Vue use `framework="react"` or `framework="vue"` and follow `entry.import`. HTML/CSS and SVG exports require an unused `output_directory`.

## Review states and match host controls

Start with `measure_frame(file_path, frame_id)` for layout relationships and a page of node bounds. Continue with `offset=page.nextOffset`. Pass two `node_ids` in the frame for horizontal, vertical and shortest distances between their bounding boxes in CSS pixels, even under different parents. Touching or overlapping axes have zero separation. `centerOffset` runs from the first center to the second. Selected IDs also return computed styles. `inspect_style` summarizes fonts, colors, spacing and text contrast. Use `node_id` for a subtree or `detail="full"` for the expanded report. Unresolved backdrops or group opacity can yield `contrast.unknown`.

Use `review_frames(file_path, expected_revision, frame_ids, output_path)` to capture multiple states as one labeled PNG. Open the returned `out` once with `read_image`. Inspect `frames[].issues` and use `screenshot_frame(output_path=...)` to save an individual frame at the same revision. Without `output_path` it returns an inline PNG. CSS previews require a local Chromium browser.

To match a running app, capture the relevant controls in their actual state and pass `inspect_node_ids` to `review_frames`. Use `instanceId/childId` for an override in a specific state. Compare dimensions, rendered fonts and visual treatments against the running product.

## Find a style

Use `read_penx_skill(name="templates", query="swiss")` to search the local index. Each row gives an ID, name, style and primary color. Follow `nextOffset` for another page. If a style is already named, read it directly, for example `read_penx_skill(name="style/minimalistic-swiss-7")`. Use its variable names and values. Pass `section="guide"` to page through the guide, or `detail="full"` for the complete original entry. `name=null` lists the resources available on this installation.

The first unfiltered page also lists examples and libraries. For each `fileIndex` or `exampleFileIndex`, resolve the path with `file = files[index]` and `join(fileRoots[file.rootIndex], file.path)`.

The `dsh-penx` executable also runs the CLI. Use `dsh-penx --help`, `dsh-penx info FILE`, `dsh-penx lint FILE`, and `dsh-penx screenshot FILE --id FRAME_ID --out OUTPUT.png`. CSS previews require a local Chrome-compatible browser. Native export needs a separately installed `pen` CLI or the Pencil app for `--ui`. Proprietary templates, style assets, and the extracted webpage-import engine are not part of this package.
