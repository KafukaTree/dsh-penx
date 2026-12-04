# PenX for DeepSeek Harness

PenX adds a local `.pen` design workspace to DeepSeek Harness (DSH). Its command-line and MCP tools can inspect and edit saved boards, import webpages as editable layers, and export part of a board as HTML/CSS, SVG, or components. The same npm package contains the DSH plugin and the standalone `dsh-penx` command.

From GitHub Releases, download the tested `dsh-penx-VERSION.tgz` attachment. Add the local file through the DSH Plugin Manager, or give it the direct URL to that `.tgz` attachment. The GitHub-generated source ZIP is for maintainers, not the plugin installer.

For the standalone CLI, use `npm install -g --offline ./dsh-penx-VERSION.tgz` from the folder containing the download, or `npm install -g` followed by the direct `.tgz` URL. Once that exact version is published on npm, `npm install -g dsh-penx@VERSION` is another option. Use `dsh-penx --help` to list commands. The CLI and anonymous webpage import do not need DSH, a Pencil installation, or a Pencil account. The live editor uses the service at `app.pen.dev` and has its own availability and sign-in requirements. See the [npm package guide](dsh-plugin/scripts/README.npm.md) for more examples.

For a guided Windows install and an example import, see the [Windows 安装指南](release/windows-install.zh-CN.md) and [synthetic page capture](fixtures/import-demo.penx-capture.json).

## Rebuild and verify a release

Start from the repository root with Node.js 22.19 or later in the 22.x line, or Node.js 24 or later, and npm. CI uses Node.js 22.22.0 on Windows, macOS, and Ubuntu. The initial build downloads pinned public npm dependencies. A separate local Chromium-family browser is needed for the import smoke test.

```sh
npm --prefix dsh-plugin ci --registry=https://registry.npmjs.org --no-audit --no-fund
npm --prefix dsh-plugin test
npm --prefix dsh-plugin run pack:release -- "$PWD/dist"
```

`pack:release` prints the absolute output path. Use the exact tarball it reports for the following commands. Install the matching test browser with `npm exec --no -- playwright-core install chromium` from `dsh-plugin` (use `install --with-deps chromium` on Ubuntu when system libraries are missing). Alternatively, set `PENX_CHROME_PATH` to the full path of an installed executable.

```sh
node dsh-plugin/scripts/package-test.mjs --archive-only ./dist/dsh-penx-VERSION.tgz
node dsh-plugin/scripts/public-smoke.mjs ./dist/dsh-penx-VERSION.tgz
```

The smoke test installs that tarball offline into an empty project using an isolated npm cache, loads the installed CLI, imports a loopback page with the first-party converter, and edits the imported text in the saved `.pen`. It does not use a live DSH profile, a downloaded editor, or a user’s browser profile.

For a maintainer publishing to npm, publish **the same tarball that passed** both checks. Run this only after verifying the contents and version.

```sh
npm publish ./dist/dsh-penx-VERSION.tgz
```

Do not run `npm publish` from `dsh-plugin`. The release packer assembles the runtime, the compiled plugin and its redistributable dependencies. Source-only files are not the release package.

## Additional tests

The commands above are the release checks that run on all three CI platforms. The broader browser suite (`npm --prefix dsh-plugin run test:local`) is a developer test on macOS or Linux. It expects local Chrome and, for the unpackaged browser helper, a source-root dependency alias. Run `ln -s dsh-plugin/node_modules node_modules` once from the repository root if no root `node_modules` exists. The extra suite can test separately installed editor or Electron integrations when those are available. Neither is required to rebuild or verify the release tarball.

## Source distribution

`node release/pack-source.mjs <new-or-empty-output-directory>` makes another clean copy of the repository and creates `SOURCE-SHA256SUMS.txt`. Input files are allowlisted. The copy excludes downloaded or extracted editor code, developer-only live captures, user data, local credentials, installed dependencies, and build outputs. The few files in `live-probe` are standalone first-party test harnesses and a synthetic fixture. They do not contain the editor or any output captured from it.

The [MIT license](LICENSE) covers first-party source. See [third-party notices](release/THIRD_PARTY.md) for the boundaries of that grant.
