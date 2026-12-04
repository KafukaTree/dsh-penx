// Contract check for the dsh-penx client half: the module must load, register its
// tab and body, and omit the retired sidebar controls.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(process.env.PENX_CLIENT_BUNDLE || new URL('../dsh-plugin/lib/client.js', import.meta.url), 'utf8');
let factory;
const requests = [];
let nativeHomeResponse;
const nativeHomeTokens = [];
const releasedHomes = [];
const homeUrl = 'http://127.0.0.1:9001/v1/home?host=browser#home-token';
const listeners = new Map();
const styles = new Set();
const timers = new Map();
let timerId = 0;
const sandbox = {
  window: {
    __ModuleLoader__: { load: entry => { factory = entry.factory; } },
    addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: type => listeners.delete(type),
  },
  URL,
  document: {
    createElement(tag) {
      assert.equal(tag, 'style');
      const style = { remove: () => styles.delete(style) };
      return style;
    },
    head: { append: style => styles.add(style) },
  },
  // A browser has timers; record them instead of scheduling so the contract test
  // stays deterministic and finishes immediately.
  setTimeout: (callback, delay) => { timers.set(++timerId, { callback, delay }); return timerId; },
  clearTimeout: id => { timers.delete(id); },
  fetch: async (url, init) => {
    requests.push({ url, method: init.method, guard: init.headers['x-dsh-penx'] });
    if (url === '/dsh-penx/mcp-status') return { ok: true, status: 200, json: async () => ({ state: 'available', toolCount: 16 }) };
    if (url === '/dsh-penx/close') {
      releasedHomes.push(JSON.parse(init.body).sidebarToken);
      return { ok: true, status: 200 };
    }
    if (nativeHomeResponse && init.headers['x-dsh-penx-sidebar']) {
      nativeHomeTokens.push(init.headers['x-dsh-penx-sidebar']);
      return nativeHomeResponse;
    }
    return requests.length === 1
      ? { ok: false, status: 503, json: async () => ({ error: 'bridge unavailable' }) }
      : { ok: true, status: 200, json: async () => ({ url: homeUrl }) };
  },
};
vm.runInNewContext(source, sandbox, { filename: 'client.js' });
assert.equal(typeof factory, 'function', 'client.js must register a module factory');

const state = [];
const effects = [];
const layoutEffects = [];
let stateIndex;
let effectIndex;
let layoutIndex;
function trackEffect(queue, index, effect, deps) {
  const previous = queue[index];
  if (!previous || deps.some((dep, i) => dep !== previous.deps[i])) {
    queue[index] = { effect, deps, cleanup: previous?.cleanup };
  }
}
const React = {
  createElement: (type, props, ...children) => typeof type === 'function'
    ? type({ ...props, children })
    : { args: [type, props, ...children] },
  useCallback: fn => fn,
  useEffect(effect, deps) {
    trackEffect(effects, effectIndex++, effect, deps);
  },
  useLayoutEffect(effect, deps) {
    trackEffect(layoutEffects, layoutIndex++, effect, deps);
  },
  useRef(value) {
    const index = stateIndex++;
    return state[index] ??= { current: value };
  },
  useState(value) {
    const index = stateIndex++;
    if (!(index in state)) state[index] = value;
    return [state[index], update => { state[index] = typeof update === 'function' ? update(state[index]) : update; }];
  },
};
const exported = factory(name => {
  if (name === 'react') return React;
  assert.equal(name, '@deepseek-ai/dsh-client-ui-primitives/client');
  return { HoverCard: () => {} };
});

assert.equal(exported.name, 'dsh-penx');
assert.equal(JSON.stringify(exported.inject), '["slots","sidebarRightTabs","uiConversation"]');

const registered = { tabs: [], slots: [] };
const cleanups = [];
const ctx = {
  get: name => {
    if (name === 'slots') return { inject: (seat, effect) => { registered.slots.push({ seat, effect }); }, register: (entry, component) => ({ entry, component }) };
    if (name === 'uiConversation') return { userText: { register: () => () => {} } };
    if (name === 'sidebarRightTabs') return { register: definition => { registered.tabs.push(definition); return () => {}; } };
    return undefined;
  },
  effect(callback) {
    const cleanup = callback();
    if (typeof cleanup === 'function') cleanups.push(cleanup);
  },
};
exported.apply(ctx);
assert.equal(styles.size, 1, 'register the native draft popover style');
assert.equal(registered.tabs.length, 1, 'one sidebar tab type must register');
assert.equal(registered.tabs[0].kind, 'penx');
assert.equal(registered.tabs[0].title(), 'PenX 画板');
const sidebar = registered.slots.find(entry => entry.seat === 'sidebar.right.pane.tab');
assert.ok(sidebar, 'the body belongs in the tab pane seat');
const body = sidebar.effect();
assert.equal(body.entry.key, 'dsh-penx:panel');
assert.equal(typeof body.component, 'function');

const single = {
  type: 'penx:selection',
  file: '/Users/you/design.pen',
  canvasId: 'abc123',
  revision: 'a'.repeat(64),
  snapshot: false,
  nodes: [{ id: 'card', name: '工具卡片', type: 'frame' }],
};
const quotes = [];
const legacyActions = { insertQuote: quote => { quotes.push(quote); return true; } };
let nativeTab;
function renderPanel(inputActions = legacyActions) {
  stateIndex = effectIndex = layoutIndex = 0;
  const result = body.component({ inputActions, ...body.entry.inject(),
    ...(nativeTab === undefined ? {} : { useTabInfo: () => ({ tab: nativeTab }) }),
  });
  for (const entry of [...layoutEffects, ...effects]) {
    if (!entry.effect) continue;
    entry.cleanup?.();
    entry.cleanup = entry.effect();
    entry.effect = undefined;
  }
  return result;
}
function* elements(node) {
  if (!node?.args) return;
  yield node.args;
  for (const child of node.args.slice(2)) yield* elements(child);
}
const find = (tree, tag, text) => [...elements(tree)].find(([type, , ...children]) =>
  type === tag && (text === undefined || children.includes(text)));
const flush = () => new Promise(resolve => setImmediate(resolve));
function assertNoRetiredControls(tree) {
  const panelText = [...elements(tree)].flatMap(([, , ...children]) =>
    children.filter(child => typeof child === 'string')).join(' ');
  assert.doesNotMatch(panelText, /选区|工具卡片|design\.pen/u, '侧栏不存在选区标签或文件名');
  assert.doesNotMatch(panelText, /插入引用|已插入|未插入/u, '侧栏不存在手动引用按钮或反馈');
  assert.doesNotMatch(panelText, /让智能体用上本机 MCP|复制 MCP 配置/u, '侧栏不存在 MCP 配置区块');
  assert.equal(find(tree, 'details'), undefined, '侧栏不存在旧 MCP 折叠容器');
}

assert.deepEqual(requests, [], 'registration does not fetch before mount');
const initial = renderPanel();
assert.ok(find(initial, 'span', '正在打开家园…'));
assertNoRetiredControls(initial);
assert.equal(find(initial, 'input'), undefined);
await flush();
const failure = renderPanel();
assert.ok(find(failure, 'span', 'bridge unavailable'));
assertNoRetiredControls(failure);
find(failure, 'button', '重试')[1].onClick();
assert.ok(find(renderPanel(), 'span', '正在打开家园…'));
await flush();
const loaded = renderPanel();
assert.deepEqual(requests, Array.from({ length: 2 }, () => ({ url: '/dsh-penx/home', method: 'POST', guard: '1' })));
const iframe = find(loaded, 'iframe');
assert.equal(iframe[1].src, homeUrl);
assert.equal(find(loaded, 'button', '更换文件'), undefined);

const sent = [];
const contentWindow = { postMessage: (message, origin) => sent.push([JSON.parse(JSON.stringify(message)), origin]) };
iframe[1].ref.current = { contentWindow };
iframe[1].onLoad();
const origin = new URL(homeUrl).origin;
assert.deepEqual(sent, [[{ type: 'penx:workspace-visibility', visible: true }, origin], [{ type: 'penx:query' }, origin]]);

const iframes = tree => [...elements(tree)].filter(([type]) => type === 'iframe');
renderPanel();
const warmed = iframes(renderPanel());
assert.deepEqual(warmed.map(([, props]) => props.src), [homeUrl, 'https://app.pen.dev/new?embed']);
assert.equal(warmed[1][1].inert, true);
assert.equal(warmed[1][1]['aria-hidden'], true);
assert.equal(warmed[1][1].tabIndex, -1);
assert.equal(warmed[1][1].referrerPolicy, 'no-referrer');
const warmTimer = [...timers.values()].find(timer => timer.delay === 45_000);
assert.ok(warmTimer);
warmTimer.callback();
assert.deepEqual(iframes(renderPanel()).map(([, props]) => props.src), [homeUrl]);
const receive = listeners.get('message');
for (const data of [single, { ...single, nodes: [...single.nodes, { id: 'b', name: '标题', type: 'text' }] }, { ...single, nodes: [] }]) {
  receive({ origin, source: contentWindow, data });
  assertNoRetiredControls(renderPanel());
}
assert.deepEqual(quotes, [], 'legacy hosts must not receive a manual reference');
await flush();
assert.deepEqual(requests, Array.from({ length: 2 }, () => ({ url: '/dsh-penx/home', method: 'POST', guard: '1' })),
  'only the home request and its retry run, no MCP status request');

console.log('PASS PenX sidebar registration, local home, bounded native prewarm and retry');

const statusQuery = { type: 'penx:mcp-status-request', requestId: 1 };
receive({ origin: 'https://other.test', source: contentWindow, data: statusQuery });
receive({ origin, source: {}, data: statusQuery });
assert.equal(requests.length, 2, 'reject status queries from other frames or origins');
receive({ origin, source: contentWindow, data: statusQuery });
await flush();
assert.equal(requests.length, 3);
assert.deepEqual(requests.at(-1), { url: '/dsh-penx/mcp-status', method: undefined, guard: '1' });
assert.deepEqual(sent.at(-1), [{ type: 'penx:mcp-status', requestId: 1, status: { state: 'available', toolCount: 16 } }, origin]);
console.log('PASS built Client relays host MCP status only to the requesting PenX frame');

const titleEntry = registered.slots.find(entry => entry.seat === 'sidebar.right.pane.tab.title').effect();
assert.equal(titleEntry.entry.key, body.entry.key);
assert.equal(titleEntry.component({}), 'PenX 画板', 'older hosts fall back to the home title');
const { penxTitles } = titleEntry.entry.inject().hooks;
const active = new AbortController();
const other = new AbortController();
const title = signal => titleEntry.component({ useTabInfo: () => ({ tab: { signal } }),
  usePenxTitles: select => select(penxTitles.getSnapshot()) });
let titleUpdates = 0;
const unsubscribe = penxTitles.subscribe(() => titleUpdates++);
const firstFile = '/tmp/画板 #%25/same.pen';
const secondFile = '/tmp/other/same.pen';
nativeTab = { signal: active.signal, visible: true, navigation: { params: { file: firstFile }, revision: 1 } };
renderPanel();
assert.deepEqual(sent.at(-1), [{ type: 'penx:open', file: firstFile }, origin]);
nativeTab = { ...nativeTab, visible: false, navigation: { params: { file: secondFile }, revision: 2 } };
renderPanel();
assert.deepEqual(sent.at(-1), [{ type: 'penx:workspace-visibility', visible: false }, origin]);
assert.deepEqual(sent.filter(([message]) => message.type === 'penx:open'),
  [[{ type: 'penx:open', file: firstFile }, origin]], 'hidden PenX defers navigation');
nativeTab = { ...nativeTab, visible: true };
renderPanel();
assert.deepEqual(sent.filter(([message]) => message.type === 'penx:workspace-visibility').at(-1),
  [{ type: 'penx:workspace-visibility', visible: true }, origin]);
assert.deepEqual(sent.at(-1), [{ type: 'penx:open', file: secondFile }, origin], 'file handoff preserves directories and escapes');
renderPanel();
assert.equal(sent.filter(([message]) => message.type === 'penx:open').length, 2);

const report = (text, sender = contentWindow, senderOrigin = origin) => listeners.get('message')({
  origin: senderOrigin, source: sender, data: { type: 'penx:title', title: text },
});
report('ignored', {});
report('ignored', contentWindow, 'https://other.test');
report({ not: 'text' });
assert.equal(title(active.signal), 'PenX 画板');
report('same.pen');
assert.equal(title(active.signal), 'same.pen');
assert.equal(title(other.signal), 'PenX 画板', 'another native occurrence keeps its own title');
nativeTab = { ...nativeTab, signal: other.signal, visible: false };
renderPanel();
report('background.pen');
assert.equal(title(other.signal), 'background.pen');
assert.equal(title(active.signal), 'same.pen', 'a background report does not change the foreground occurrence');
report(null);
assert.equal(title(other.signal), 'PenX 画板');
active.abort();
assert.equal(title(active.signal), 'PenX 画板');
assert.equal(titleUpdates, 4, 'only valid and changed titles notify native subscribers');
unsubscribe();
console.log('PASS native PenX title is scoped to its tab, rejects foreign messages, and resets on Home or close');

function remountPanel() {
  for (const effect of [...layoutEffects, ...effects]) effect.cleanup?.();
  layoutEffects.length = effects.length = 0;
  state.length = 0;
  return renderPanel();
}
const live = new AbortController();
const firstHome = { url: homeUrl, sidebarToken: 'first-bridge-token' };
const recoveredHome = { url: 'http://127.0.0.1:9002/v1/home?host=browser#new-token', sidebarToken: 'restarted-bridge-token' };
nativeTab = { signal: live.signal, visible: true, navigation: { params: undefined, revision: 0 } };
nativeHomeResponse = { ok: true, status: 200, json: async () => firstHome };
remountPanel();
await flush();
assert.equal(find(renderPanel(), 'iframe')[1].src, firstHome.url);
nativeHomeResponse = { ok: false, status: 503, json: async () => ({ error: 'bridge restarting' }) };
remountPanel();
await flush();
const retry = find(renderPanel(), 'button', '重试');
assert.ok(retry, 'the remounted panel must recheck the bridge');
assert.deepEqual(releasedHomes, [], 'unmounting a live tab leaves its registration intact');
nativeHomeResponse = { ok: true, status: 200, json: async () => recoveredHome };
retry[1].onClick();
renderPanel();
await flush();
assert.equal(find(renderPanel(), 'iframe')[1].src, recoveredHome.url);
assert.deepEqual(nativeHomeTokens, ['1', firstHome.sidebarToken, firstHome.sidebarToken]);
live.abort();
assert.deepEqual(releasedHomes, [recoveredHome.sidebarToken]);
console.log('PASS a remount and Retry refresh the home URL, and native close releases the recovered registration');

for (const cleanup of cleanups.reverse()) cleanup();
assert.equal(styles.size, 0, 'remove the draft popover style when unloading the plugin');
