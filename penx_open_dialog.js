// Run through osascript on the user's Mac. The dialog returns file URLs only.
ObjC.import("AppKit");

function createFilePanel(directory, mode) {
  const panel = $.NSOpenPanel.openPanel;
  const folder = mode === "directory";
  panel.setTitle(folder ? "选择输出目录" : "打开本机画板");
  panel.setPrompt(folder ? "选择" : "打开");
  panel.setCanChooseFiles(!folder);
  panel.setCanChooseDirectories(folder);
  panel.setAllowsMultipleSelection(!folder);
  if (!folder) panel.setAllowedFileTypes($(["pen"]));
  panel.setDirectoryURL($.NSURL.fileURLWithPath(directory));
  return panel;
}

function run(argv) {
  const app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  const panel = createFilePanel(argv[0], argv[1]);
  app.activateIgnoringOtherApps(true);
  if (String(panel.runModal) !== String($.NSModalResponseOK)) return "[]";

  const files = [];
  const urls = panel.URLs;
  for (let index = 0; index < urls.count; index++) {
    files.push(ObjC.unwrap(urls.objectAtIndex(index).path));
  }
  return JSON.stringify(files);
}
