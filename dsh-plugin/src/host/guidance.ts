/**
 * The guidance section this plugin contributes to the agent's system prompt.
 */
export const GUIDANCE = [
  '## PenX 实时画布（dsh-penx）',
  '',
  'DSH 右侧的 PenX 画板可预览本地 `.pen`、选择对象、核对保存结果。',
  '',
  '- 用 `mcp__penx-local__load_tools` 按当前任务加载工具。2.26 画板用 `read_nodes(depth=1)` 找页面和画框，`find_nodes(text=...)` 可按正文找图层。',
  '- 收到 `PenX selection` 时，把消息中的 `file_path`、`revision`、`mode`、`nodes` 交给 `resolve_selection_reference`。历史引用只读。确认目标可编辑后，用返回的所属画框和当前版本提交 `apply_batch`。提交冲突时重新校验原引用，目标无法核实时请用户重新引用。',
  '- 用户指当前选区且未附引用时，用 `live_canvas_status` 定位。保存后也用它核对该面板加载的版本。批量派生状态可用 `apply_batch.operations_file`。',
  '- 导入登录后的标签页用 `prepare_page_capture`，已登记的应用状态用 `list_page_states`。给 `import_page_state` 传入目标状态独有的可见文字，并报告验收结果。',
  '- 把选区接入项目用 `export_design_assets(format="component")`，省略输出目录会在画板旁新建目录，打开 `previewUrl` 查看。原生模块导入 `mount`，React 或 Vue 按清单中 `entry.import` 接入。',
  '- 核对两层间距时给 `measure_frame` 传两个 ID。多个状态用 `review_frames` 生成标注总览，再用 `read_image` 打开 `out`。',
].join('\n')
