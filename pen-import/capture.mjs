#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

const MIME = {
  jpg: 'image/jpeg', svg: 'image/svg+xml', ico: 'image/x-icon', avif: 'image/avif',
  bmp: 'image/bmp', gif: 'image/gif', png: 'image/png', webp: 'image/webp',
  otf: 'font/otf', ttf: 'font/ttf', woff: 'font/woff', woff2: 'font/woff2',
};

async function loadPlaywright() {
  try {
    return await import('playwright-core');
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    try { return await import(new URL('../dsh-plugin/node_modules/playwright-core/index.mjs', import.meta.url)); }
    catch (fallback) {
      if (fallback.code !== 'ERR_MODULE_NOT_FOUND') throw fallback;
      return import(new URL('../clip/node_modules/playwright-core/index.mjs', import.meta.url));
    }
  }
}

function inheritedBrowserEnv() {
  const keys = /^(?:path|lang|lc_all|tz|systemroot|systemdrive|windir|comspec|pathext)$/iu;
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => keys.test(key)));
}

function assetUrlAllowed(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'data:') return true;
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false;
    const name = decodeURIComponent(url.pathname.split('/').at(-1));
    return !/[\\/:\x00-\x1F\x7F]/u.test(name) && name !== '.' && name !== '..' && !name.toLowerCase().endsWith('.pen');
  } catch {
    return false;
  }
}

function assetBytes(result) {
  return {
    base64: Buffer.from(result.fileContents).toString('base64'),
    contentType: MIME[result.format] ?? 'application/octet-stream',
    url: result.url,
  };
}

async function fetchAnonymousAsset(url) {
  const limit = 16 * 1024 * 1024;
  const response = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(20_000) });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    return { ok: false, status: response.status };
  }
  return { ok: true, headers: response.headers, arrayBuffer: async () => {
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) throw new Error('asset exceeds size limit');
      chunks.push(chunk);
    }
    return Uint8Array.from(Buffer.concat(chunks, size)).buffer;
  } };
}

// Decode captured bytes offline so a PNG header or a nonempty font file alone cannot pass verification.
async function verifyAssets(payloadFile) {
  const { images, fonts } = JSON.parse(fs.readFileSync(payloadFile, 'utf8'));
  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch({ executablePath: process.env.PENX_IMPORT_CHROME, chromiumSandbox: true, headless: true,
    args: ['--use-mock-keychain', '--disable-background-networking', '--disable-crash-reporter', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const context = await browser.newContext({ offline: true, serviceWorkers: 'block', acceptDownloads: false });
    await context.route('**/*', route => route.abort());
    const page = await context.newPage();
    let decoded = 0;
    for (const asset of [...images, ...fonts]) {
      const ok = await page.evaluate(async ({ contentType, base64 }) => {
        const src = `data:${contentType};base64,${base64}`;
        if (contentType.startsWith('font/')) {
          await new FontFace('PenxCaptureCheck', `url("${src}")`).load();
        } else {
          const image = new Image();
          image.src = src;
          await image.decode();
          if (!(image.naturalWidth > 0 && image.naturalHeight > 0)) return false;
        }
        return true;
      }, asset).catch(() => false);
      if (ok) decoded++;
    }
    console.log(`decoded-assets ${decoded}`);
  } finally { await browser.close(); }
}

async function main() {
  const [input, payloadOut, viewportArg = '1440x900', waitArg = '800', mode, selector] = process.argv.slice(2);
  if (input === '--verify-assets') return await verifyAssets(payloadOut);
  const pageState = ['--page-state', '--page-state-portable'].includes(mode);
  const portable = mode === '--page-state-portable';
  const warnings = [];
  if (!input || !payloadOut) throw new Error('capture needs a URL and output path');
  const url = input.startsWith('--url-file=') ? fs.readFileSync(input.slice('--url-file='.length), 'utf8') : input;
  const target = new URL(url);
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error('invalid capture URL');
  const [width, height] = viewportArg.split('x').map(Number);
  const wait = Number(waitArg);
  const shotEngine = process.env.PENX_IMPORT_INJECTION
    ? pathToFileURL(process.env.PENX_IMPORT_INJECTION)
    : new URL('../asar-out/node_modules/@ha/browser-inject/dist/index.mjs', import.meta.url);
  const legacyChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const chrome = process.env.PENX_IMPORT_CHROME || (process.platform === 'darwin' && fs.existsSync(legacyChrome) ? legacyChrome : undefined);
  const [{ chromium }, inject] = await Promise.all([loadPlaywright(), portable ? null : import(shotEngine.href)]);
  const temporary = fs.mkdtempSync(path.join(path.dirname(path.resolve(payloadOut)), '.capture-'));
  const env = { ...inheritedBrowserEnv(), HOME: temporary, TMPDIR: temporary, XDG_CONFIG_HOME: temporary, XDG_CACHE_HOME: temporary,
    ...(process.platform === 'win32' && { USERPROFILE: temporary, LOCALAPPDATA: temporary, APPDATA: temporary, TEMP: temporary, TMP: temporary }) };
  let browser;
  try {
    const profile = !pageState && process.env.PENX_IMPORT_PROFILE;
    const headless = process.env.PENX_IMPORT_HEADLESS !== '0';
    let ctx;
    let page;
    if (profile) {
      // Reuse the user's Chrome login state (cookies + local storage) from a profile copy.
      ctx = await chromium.launchPersistentContext(profile, {
        executablePath: chrome, headless, env,
        viewport: { width, height }, deviceScaleFactor: 1, acceptDownloads: false,
        args: ['--no-first-run', '--no-default-browser-check', '--disable-crash-reporter', '--hide-scrollbars'],
      });
      browser = ctx;
      page = ctx.pages()[0] ?? await ctx.newPage();
    } else {
      browser = await chromium.launch({
        executablePath: chrome, headless: true, chromiumSandbox: true, env,
        args: ['--use-mock-keychain', '--disable-crash-reporter', '--disable-gpu', '--hide-scrollbars'],
      });
      ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, acceptDownloads: false });
      page = await ctx.newPage();
    }
    page.setDefaultTimeout(60_000);
    const response = await page.goto(target.href, { waitUntil: 'load', timeout: 60_000 });
    if (response && response.status() >= 400) {
      console.error(`capture-http-status ${response.status()}`);
      process.exitCode = 1;
      return;
    }
    if (!response) throw new Error('page did not return a response');
    await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
    if (selector !== undefined) {
      await page.evaluate(() => Promise.race([document.fonts.ready, new Promise(resolve => setTimeout(resolve, 3000))]).then(() => true));
    } else await page.evaluate(() => document.fonts.ready.then(() => true)).catch(() => {});
    // Lazy content often only mounts after scrolling; walk down then back to the top.
    if (selector === undefined && (!pageState || portable) && process.env.PENX_IMPORT_SCROLL !== '0') {
      await page.evaluate(async () => {
        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
        const step = Math.max(300, window.innerHeight * 0.8);
        const limit = Math.min(document.documentElement.scrollHeight, 30_000);
        for (let y = 0; y < limit; y += step) { window.scrollTo(0, y); await sleep(120); }
        window.scrollTo(0, 0);
        await sleep(200);
      }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
    }
    if (wait > 0) await page.waitForTimeout(wait);
    if (portable) {
      const finalUrl = new URL(page.url());
      if (!['http:', 'https:'].includes(finalUrl.protocol) || finalUrl.username || finalUrl.password) throw new Error('invalid capture URL');
      await page.evaluate(fs.readFileSync(new URL('./current-page.js', import.meta.url), 'utf8'));
      const capture = selector === undefined
        ? await page.evaluate(() => globalThis.penxPageCapture.capture({ fullPage: true }))
        : await page.evaluate(value => globalThis.penxPageCapture.captureSelection(value), selector);
      const identity = selector === undefined ? capture.url : capture.page.url;
      if (identity !== finalUrl.origin + finalUrl.pathname || new URL(page.url()).href !== finalUrl.href) throw new Error('invalid or changing capture URL');
      fs.writeFileSync(payloadOut, JSON.stringify(capture), { flag: 'wx', mode: 0o600 });
      return;
    }
    // Videos and canvas animations have no static frame in the DOM; capture each as an
    // image and swap it in so the imported design keeps that visual instead of a blank box.
    if (!pageState && process.env.PENX_IMPORT_MEDIA !== '0') {
      await page.evaluate(() => {
        for (const video of document.querySelectorAll('video')) {
          video.muted = true;
          video.play?.().catch(() => {});
        }
      }).catch(() => {});
      await page.waitForTimeout(600);
      for (const element of await page.$$('video, canvas')) {
        try {
          await element.scrollIntoViewIfNeeded({ timeout: 1_000 }).catch(() => {});
          await page.waitForTimeout(120);
          const buffer = await element.screenshot({ type: 'png' });
          const data = `data:image/png;base64,${buffer.toString('base64')}`;
          await element.evaluate((node, source) => {
            const image = document.createElement('img');
            for (const attribute of node.attributes) {
              if (attribute.name === 'src' || attribute.name === 'poster') continue;
              try { image.setAttribute(attribute.name, attribute.value); } catch {}
            }
            image.setAttribute('src', source);
            if (node.clientWidth) image.style.width = `${node.clientWidth}px`;
            if (node.clientHeight) image.style.height = `${node.clientHeight}px`;
            node.replaceWith(image);
          }, data);
        } catch {}
      }
      await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
    }
    if (pageState) {
      // The stock crawler reads form-control values. Isolate sensitive controls before serializing the public page.
      await page.evaluate(() => {
        for (const input of document.querySelectorAll('input[type="password"], input[type="file"], input[type="hidden"]')) input.value = '';
      });
    }
    await page.evaluate(inject.PAGE_API_SOURCE);
    let snapshot;
    if (pageState) {
      const handle = await page.evaluateHandle(inject.pageApiCall('crawl'));
      try {
        snapshot = await handle.evaluate(value => {
          if (JSON.stringify(value).length > 48 * 1024 * 1024) throw new Error('snapshot exceeds size limit');
          return value;
        });
      } finally { await handle.dispose(); }
    } else snapshot = await page.evaluate(inject.pageApiCall('crawl'));
    if (!snapshot?.root) throw new Error('crawl returned no snapshot');
    const finalUrl = new URL(page.url());
    if (pageState) {
      if (!['http:', 'https:'].includes(finalUrl.protocol) || finalUrl.username || finalUrl.password || snapshot.url !== finalUrl.href) {
        throw new Error('invalid or changing capture URL');
      }
    }
    const refs = inject.collectBrowserImportAssetReferences(snapshot);
    const urls = { fonts: refs.fonts.filter(ref => assetUrlAllowed(ref.url)), images: refs.images.filter(ref => assetUrlAllowed(ref.url)) };
    if (pageState) {
      const omitted = refs.unsupportedImages + refs.unsupportedFonts + refs.fonts.length + refs.images.length - urls.images.length - urls.fonts.length;
      if (omitted) warnings.push(`${omitted} unsupported asset reference(s) were omitted.`);
      if (urls.images.length + urls.fonts.length > 1024) throw new Error('too many assets');
    }
    const fetched = await inject.fetchBrowserImportAssets(urls, async (url) => {
      try {
        if (pageState) return await fetchAnonymousAsset(url);
        const reply = await ctx.request.fetch(url, { timeout: 20_000, maxRedirects: 5 });
        const headers = reply.headers();
        return {
          ok: reply.ok(), status: reply.status(), headers: { get: name => headers[name.toLowerCase()] ?? null },
          arrayBuffer: async () => {
            try { return Uint8Array.from(await reply.body()).buffer; }
            finally { await reply.dispose(); }
          },
        };
      } catch {
        return { ok: false, status: 0, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) };
      }
    }, pageState ? { maxBytes: 32 * 1024 * 1024 } : undefined);
    const fonts = fetched.fonts.flatMap(result => result.success && !result.url.startsWith('data:') ? [{
      ...assetBytes(result), name: result.name.replace(/[^a-z0-9_-]/giu, '-').slice(0, 180),
    }] : []);
    const images = fetched.images.filter(result => result.success).map(assetBytes);
    const payload = { fonts, images, snapshot, version: 1 };
    let result = payload;
    if (pageState) {
      const failed = [...fetched.images, ...fetched.fonts].filter(asset => !asset.success).length;
      if (failed) warnings.push(`${failed} asset download(s) failed.`);
      const url = finalUrl.origin + finalUrl.pathname;
      snapshot.url = url;
      result = { format: 'penx-page-capture', version: 1, url, title: (await page.title()).slice(0, 512), payload, warnings };
    }
    const json = JSON.stringify(result);
    if (pageState && Buffer.byteLength(json) > 64 * 1024 * 1024) throw new Error('page capture exceeds size limit');
    fs.writeFileSync(payloadOut, json, { flag: 'wx', mode: 0o600 });
  } finally {
    try { await browser?.close(); }
    finally { fs.rmSync(temporary, { recursive: true, force: true }); }
  }
}

main().catch(() => {
  console.error('capture failed');
  process.exitCode = 1;
});
