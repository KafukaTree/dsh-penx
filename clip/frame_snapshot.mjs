import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

const offlineArgs = [
  '--disable-background-networking', '--disable-component-update', '--disable-domain-reliability',
  '--disable-sync', '--no-pings', '--host-resolver-rules=MAP * ~NOTFOUND',
  '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=<-loopback>',
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--use-mock-keychain', '--disable-crash-reporter',
];

async function withBrowser(chrome, use, timeout = 60000, signal) {
  signal?.throwIfAborted();
  const workspace = await mkdtemp(join(tmpdir(), 'penx-chrome-'));
  const keys = process.platform === 'win32' ? /^(?:path|lang|lc_all|tz|systemroot|systemdrive|windir|comspec|pathext)$/iu
    : /^(?:PATH|LANG|LC_ALL|TZ)$/u;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => keys.test(key)));
  Object.assign(env, {
    TMPDIR: workspace, XDG_CONFIG_HOME: join(workspace, 'config'), XDG_CACHE_HOME: join(workspace, 'cache'),
    ...(process.platform === 'win32' && { USERPROFILE: workspace, LOCALAPPDATA: workspace, APPDATA: workspace, TEMP: workspace, TMP: workspace }),
  });
  try {
    signal?.throwIfAborted();
    const browser = await chromium.launch({ executablePath: chrome, headless: true, args: offlineArgs, env, timeout: 14000 });
    const timer = new AbortController();
    let onAbort;
    try {
      signal?.throwIfAborted();
      const limit = setTimeout(timeout, undefined, { signal: timer.signal }).then(() => {
        throw new Error('headless screenshot timed out');
      });
      const pending = [use(browser), limit];
      if (signal) pending.push(new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
      }));
      return await Promise.race(pending);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      timer.abort();
      await browser.close();
    }
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

async function newPage(browser, viewport, deviceScaleFactor = 1) {
  const context = await browser.newContext({ javaScriptEnabled: false, viewport, deviceScaleFactor });
  try {
    await context.route('**/*', route => route.abort());
    return await context.newPage();
  } catch (error) {
    await context.close();
    throw error;
  }
}

export function captureFrame(chrome, html, frameId) {
  return withBrowser(chrome, async browser => {
    const page = await newPage(browser, { width: 1440, height: 1000 });
    await page.setContent(html, { waitUntil: 'load', timeout: 14000 });
    const selector = await page.evaluate(id => `[data-pen-id="${CSS.escape(id)}"]`, frameId);
    const frame = page.locator(selector);
    if (await frame.count() !== 1) throw new Error('The frame is hidden or could not be resolved');
    const box = await frame.boundingBox({ timeout: 5000 });
    if (!box || box.width < 1 || box.height < 1) throw new Error('The frame has no visible area');
    if (Math.max(box.width, box.height) > 8192 || box.width * box.height > 16_000_000) {
      throw new Error('The frame is too large for a preview; choose a smaller frame inside it');
    }
    return frame.screenshot({ timeout: 12000, animations: 'disabled' });
  }, 35000);
}

async function screenshot(page, html, timeout, settle = false) {
  const deadline = performance.now() + timeout;
  const remaining = () => {
    const ms = Math.floor(deadline - performance.now());
    if (ms <= 0) throw new Error(`screenshot exceeded ${timeout / 1000}s`);
    return ms;
  };
  await page.setContent(html, { waitUntil: 'load', timeout: remaining() });
  await page.locator('#stage').waitFor({ state: 'attached', timeout: Math.min(5000, remaining()) });
  if (settle) await page.waitForTimeout(100);
  return page.screenshot({ animations: 'disabled', timeout: remaining() });
}

async function cropBottom(page, png, background) {
  const data = await page.evaluate(async ({ source, background }) => {
    const image = new Image();
    image.src = source;
    await image.decode();
    const { width, height } = image;
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, width, height).data;
    const stride = Math.max(1, Math.floor(width / 200));
    const matchesBackground = y => {
      for (let x = 0; x < width; x += stride) {
        const i = (y * width + x) * 4;
        const difference = Math.abs(pixels[i] - background[0]) + Math.abs(pixels[i + 1] - background[1]) + Math.abs(pixels[i + 2] - background[2]);
        if (difference > 36) return false;
      }
      return true;
    };
    let y = height - 1;
    while (y > 0 && matchesBackground(y)) y--;
    if (y === height - 1) return null;
    const trimmed = document.createElement('canvas');
    trimmed.width = width;
    trimmed.height = Math.min(height, y + 9);
    trimmed.getContext('2d', { alpha: false }).drawImage(image, 0, 0);
    return trimmed.toDataURL('image/png');
  }, { source: `data:image/png;base64,${png.toString('base64')}`, background });
  return data ? Buffer.from(data.slice(data.indexOf(',') + 1), 'base64') : png;
}

export function captureRaster(chrome, html, { width, height, scale, background, pdf }) {
  return withBrowser(chrome, async browser => {
    const page = await newPage(browser, { width, height }, scale);
    let png = await screenshot(page, html, 42000, true);
    let printHeight = height;
    if (background) {
      try {
        const fullHeight = png.readUInt32BE(20);
        png = await cropBottom(page, png, background);
        const croppedHeight = png.readUInt32BE(20);
        if (croppedHeight < fullHeight) printHeight = croppedHeight / scale;
      } catch {
        // Cropping is optional when the capture cannot be decoded for inspection.
      }
    }
    if (!pdf) return { png };
    // Clip the full stage at the same bottom edge as the PNG without reflowing its contents.
    await page.evaluate(({ width, printHeight }) => {
      const style = document.createElement('style');
      style.textContent = `@page { size: ${width}px ${printHeight}px; margin: 0; }
        @media print { #stage { position: fixed; top: 0; left: 0; } }`;
      document.head.append(style);
    }, { width, printHeight });
    return { png, pdf: await page.pdf({ printBackground: true, preferCSSPageSize: true }) };
  });
}

export function captureThumbnails(chrome, pages, width, height, onImage) {
  return withBrowser(chrome, async browser => {
    let page;
    const results = [];
    for (const [index, html] of pages.entries()) {
      let image;
      try {
        page ??= await newPage(browser, { width, height });
        image = await screenshot(page, html, 14000);
      } catch {
        await page?.context().close().catch(() => {});
        page = undefined;
      }
      results.push(image);
      if (image) await onImage?.(image, index);
    }
    return results;
  }, 20000 + pages.length * 14000);
}

export function withReviewPage(chrome, frameCount, use, signal) {
  return withBrowser(chrome, async browser => {
    const page = await newPage(browser, { width: 1440, height: 1000 });
    return use(page);
  }, 20000 + frameCount * 14000, signal);
}

export async function convertPreview(chrome, file) {
  const extension = extname(file).toLowerCase().slice(1);
  const mime = extension === 'jpg' ? 'jpeg' : extension === 'svg' ? 'svg+xml' : extension;
  const source = `data:image/${mime};base64,${(await readFile(file)).toString('base64')}`;
  return withBrowser(chrome, async browser => {
    const page = await newPage(browser, { width: 600, height: 440 });
    const data = await page.evaluate(async url => {
      const image = new Image();
      image.src = url;
      await image.decode();
      const scale = Math.min(1, 600 / image.width, 440 / image.height);
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      const context = canvas.getContext('2d');
      context.imageSmoothingQuality = 'high';
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/webp', 0.83);
    }, source);
    return Buffer.from(data.slice(data.indexOf(',') + 1), 'base64');
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [chrome, input, frameId, output] = process.argv.slice(2);
  try {
    await writeFile(output, await captureFrame(chrome, await readFile(input, 'utf8'), frameId));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
