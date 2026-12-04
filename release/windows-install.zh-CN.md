# 在 Windows 上安装 PenX 并导入第一个网页

这份指南适用于 DSH Desktop。PenX 自带网页采集器、DOM 转换器和运行依赖。你可以继续使用现有的 Pencil 1.2.27。导入公开网页只需要 DSH 和本机的 Edge、Chrome、Chromium 或 Brave。交互画布还要能访问 `app.pen.dev`，并可能要求登录。

## 安装插件

1. 将收到的 ZIP 解压到自己的用户目录，例如“下载”下的 `PenX` 文件夹。保留里面的 `.tgz` 原包。
2. 打开 DSH 的 **插件 → 添加插件**。粘贴 `dsh-penx-0.4.50.tgz` 的完整路径。如果使用资源管理器的“复制文件地址”，请去掉粘贴后的首尾双引号。
3. 点 **安装**，确认显示 `dsh-penx 0.4.50`，再点 **立即启用**。按 DSH 的提示重启后，从左侧打开 **PenX**。如果已经装了旧版本，也可以用下面的 PowerShell 命令直接切换到新包。

有 `dsh` 命令时，可以在解压后的文件夹里打开 PowerShell 安装并自检。桌面应用使用 `desktop` 配置。此版本验证所用的 DSH 为 `0.2.3-alpha.3`。

```powershell
$pkg = (Resolve-Path '.\dsh-penx-0.4.50.tgz').Path
dsh plugin --profile desktop add $pkg
dsh plugin --profile desktop exec dsh-penx doctor
```

## 导入随包示例

1. 在 PenX 主页点 **从网页导入**。在 **网页地址或采集文件路径** 中填入 `import-demo.penx-capture.json` 的完整路径。源码包中的示例在 `fixtures` 目录。
2. 在 **确认页面状态的文字** 中输入 `PenX 网页导入成功`，点 **导入**。标题和下面的说明应是两个独立文字图层。随包的 `import-demo.html` 是采集时使用的原网页，可双击打开对照。
3. 在画板中选中标题，改成自己的文字，保存后重新打开，检查修改结果。交互画布暂时打不开时，可以在 DSH 中让 Agent 查找刚导入草稿里内容为 `PenX 网页导入成功` 的文字图层并改字，再读回核对。

也可以在安装包所在目录运行下面的命令，将结果保存到指定文件。目标文件名需要尚未使用。成功时，报告会显示 `status: verified`、`converter: portable-dom` 和 `editableTextMatched: true`。

```powershell
$sample = (Resolve-Path '.\import-demo.penx-capture.json').Path
$board = Join-Path $PWD '我的网页.pen'
dsh plugin --profile desktop exec dsh-penx import-page-state --capture $sample --expected-text 'PenX 网页导入成功' --out $board
```

## 导入自己的网页

再点 **从网页导入**，输入一个可公开访问的 HTTP 或 HTTPS 地址，填入页面上能区分当前状态的一段可见文字，例如标题。PenX 会在本机浏览器中匿名打开页面。要导入已登录的标签页、展开的菜单或对话框，可以让 DSH Agent 运行 `prepare_page_capture`，在浏览器的扩展程序页开启开发者模式、加载它返回的扩展目录，然后在目标标签页点扩展。将下载的 `.penx-capture.json` 按前面的步骤导入。

若输出包含资源目录，把它与 `.pen` 一起复制或发送。报告中的 `partial` 表示已经生成画板，并列出待核对的资源、布局或预览。`needs_confirmation` 表示需要核实页面状态，`blocked` 会给出阻止导入的原因。

## 自检和旧版 Pencil

| 现象 | 处理方式 |
| --- | --- |
| 自检显示“公开网页地址　依赖检查通过” | 打开实际网页完成验证。自检检查浏览器可执行文件和随包组件。 |
| 自检找不到浏览器 | 安装 Edge 或 Chrome。已有浏览器时，可在 Windows 用户环境变量中将 `PENX_CHROME_PATH` 设为实际的 `msedge.exe` 或 `chrome.exe` 完整路径，完全退出并重新打开 DSH。 |
| 有采集文件，当前没有可用浏览器 | 采集文件可以先生成可编辑图层。浏览器就绪后重新导入到新文件，可补做 CSS 预览和资源解码验证。 |
| 自检只提示“旧版转换器（可选）”未检测到 | 继续用主页的网页导入功能。Pencil 原生导出、额外的设计库及旧命令 `import --profile` 有各自的本地依赖。普通导入无需寻找 `import-engine` 或 `asar-out`。 |
| 只想用独立 CLI | 安装 Node.js 22.19 及以上的 22.x，或 24 及以上。在解压目录运行 `npm.cmd install --global --offline .\dsh-penx-0.4.50.tgz`，再运行 `dsh-penx.cmd doctor`。使用 DSH Desktop 插件可以跳过这一步。 |

Pencil 官方提供 1.2.27 的 Windows x64 版本。PenX 的标准网页转换在本机生成 `.pen`，与该软件的安装位置无关。本次原生应用验证使用 macOS，Windows 上原生打开、登录、编辑和保存仍待实机确认。[Pencil 1.2.27 官方发行页](https://github.com/highagency/pen-desktop-releases/releases/tag/v1.2.27)
