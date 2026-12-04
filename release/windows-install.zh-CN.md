# 在 Windows 上安装 PenX 0.4.51-windows.1 并导入第一个网页

这份指南适用于 DSH Desktop。PenX 自带网页采集器、DOM 转换器和运行依赖。导入公开网页需要本机的 Edge、Chrome、Chromium 或 Brave。已有的 Pencil 1.2.27 可以继续使用。打开交互画布需要访问 `app.pen.dev`，并可能要求登录。

## 用随包文件安装 DSH 插件

1. 把 `dsh-penx-0.4.51-windows.1-windows-kit.zip` 解压到自己的用户目录，例如“下载”下的 `PenX` 文件夹。保留里面的 `.tgz` 原包，不要把它再解压。
2. 打开 DSH 的 **插件 → 添加插件**，粘贴 `dsh-penx-0.4.51-windows.1.tgz` 的完整路径。如果用资源管理器的“复制文件地址”，请去掉粘贴内容首尾的双引号。
3. 点 **安装**，确认版本是 `0.4.51-windows.1`，再点 **立即启用**。如果 DSH 提示重启，请按提示操作，再从左侧打开 **PenX**。

如果已经有 `dsh` 命令，也可以在解压目录打开 PowerShell，安装同一个包并运行自检。`desktop` 是 DSH Desktop 的配置名。

```powershell
$pkg = (Resolve-Path '.\dsh-penx-0.4.51-windows.1.tgz').Path
dsh plugin --profile desktop add $pkg
dsh plugin --profile desktop exec dsh-penx doctor
```

## 在线安装 DSH 插件

可以在 DSH 的 **插件 → 添加插件** 中直接填 `dsh-penx@0.4.51-windows.1`。下面是同一安装操作的命令行写法。

使用 npm 包名和精确版本安装。

```powershell
dsh plugin --profile desktop add 'dsh-penx@0.4.51-windows.1'
```

也可以使用 GitHub 安装包直链。DSH 的 **插件 → 添加插件** 同样接受这个地址。

```powershell
dsh plugin --profile desktop add 'https://github.com/KafukaTree/dsh-penx/releases/download/v0.4.51-windows.1/dsh-penx-0.4.51-windows.1.tgz'
```

## 导入随包示例

1. 在 PenX 主页点 **从网页导入**。在 **网页地址或采集文件路径** 中填入 `import-demo.penx-capture.json` 的完整路径。它和插件安装包在同一目录。若你拿到的是源码包，示例在 `fixtures` 目录。
2. 在 **确认页面状态的文字** 中输入 `PenX 网页导入成功`，点 **导入**。标题和说明应是两个独立的文字图层。`import-demo.html` 是采集时用的原网页，`import-demo.pen` 是用同一采集文件生成的参考画板。
3. 在画板中选中标题，改成自己的文字，保存后重新打开核对。交互画布暂时打不开时，可以在 DSH 中让 Agent 找到刚导入草稿里内容为 `PenX 网页导入成功` 的文字图层，修改后读回核对。

也可在解压目录运行下列命令。请选择还没有用过的 `.pen` 输出文件名。查看报告中的 `verification.editableTextMatched` 是否为 `true`。`status` 为 `verified` 表示验证通过。若为 `partial`，按报告核对尚缺的资源、布局或预览。

```powershell
$sample = (Resolve-Path '.\import-demo.penx-capture.json').Path
$board = Join-Path $PWD '我的网页.pen'
dsh plugin --profile desktop exec dsh-penx import-page-state --capture $sample --expected-text 'PenX 网页导入成功' --out $board
```

## 单独使用命令行，不安装 DSH 插件

安装 Node.js 22.19 或更新的 22.x，或 Node.js 24 及以上。在解压目录用 `npm.cmd` 安装，再用 `dsh-penx.cmd` 运行。使用 DSH Desktop 插件时可以跳过这一节。

```powershell
npm.cmd install --global --offline .\dsh-penx-0.4.51-windows.1.tgz
dsh-penx.cmd doctor
```

也可以用独立命令导入随包示例。请使用另一个尚未使用的输出文件名。

```powershell
$sample = (Resolve-Path '.\import-demo.penx-capture.json').Path
$board = Join-Path $PWD '我的网页-独立命令行.pen'
dsh-penx.cmd import-page-state --capture $sample --expected-text 'PenX 网页导入成功' --out $board
```

## 导入自己的网页

再点 **从网页导入**，输入可公开访问的 HTTP 或 HTTPS 地址，以及能区分当前页面状态的一段可见文字，例如标题。PenX 会在本机浏览器中匿名打开页面。要导入已登录的标签页、展开的菜单或对话框，可以让 DSH Agent 运行 `prepare_page_capture`。若浏览器允许加载本地扩展，在扩展程序页用 **开发者模式 → 加载已解压的扩展程序** 选中返回的扩展目录，再在目标标签页点扩展。最后按前面的步骤导入下载的 `.penx-capture.json`。

若输出包含资源目录，请和 `.pen` 一起复制或发送。`needs_confirmation` 表示需要核实页面状态，`blocked` 会给出阻止导入的原因。

## 自检和旧版 Pencil

- 若公开网页地址的依赖检查通过，仍需打开实际网页完成验证。自检检查的是浏览器可执行文件和随包组件。
- 若找不到浏览器，可安装 Edge 或 Chrome。如果浏览器装在自定义位置，将 Windows 用户环境变量 `PENX_CHROME_PATH` 设为实际的 `msedge.exe` 或 `chrome.exe` 完整路径，完全退出并重新打开 DSH。使用独立命令行时请重新打开 PowerShell。
- 有采集文件但没有可用浏览器时，可以先生成可编辑图层。浏览器就绪后，可重新导入到新文件，补做 CSS 预览和资源解码验证。
- 如果只是“旧版转换器（可选）”未检测到，可以继续使用主页的网页导入。Pencil 原生导出、额外设计库和旧命令 `import --profile` 有各自的本地依赖。普通网页导入不需要寻找 `import-engine` 或 `asar-out`。Pencil 1.2.27 提供 Windows x64 版。Windows 上的原生打开、登录、编辑和保存仍待实机验证。

Pencil 1.2.27 的官方发行页在 https://github.com/highagency/pen-desktop-releases/releases/tag/v1.2.27

## 核对收到的安装包

在解压目录打开 PowerShell，运行下面的命令，把结果与 `SHA256SUMS.txt` 中同名文件的 SHA-256 对照。字母大小写不影响比较。

```powershell
Get-FileHash '.\dsh-penx-0.4.51-windows.1.tgz' -Algorithm SHA256
```
