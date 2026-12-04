import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Page } from 'playwright-core'
import { findBrowser } from '../../scripts/runtime-paths.mjs'
import { PNG_SIGNATURE } from './assets'

interface RasterOptions {
  width: number
  height: number
  scale: number
  background?: number[]
  pdf?: boolean
}

interface BrowserHelper {
  captureFrame(chrome: string, html: string, frameId: string): Promise<Buffer>
  captureRaster(chrome: string, html: string, options: RasterOptions): Promise<{ png: Buffer; pdf?: Buffer }>
  captureThumbnails(chrome: string, html: string[], width: number, height: number,
    onImage?: (image: Buffer, index: number) => Promise<void>): Promise<(Buffer | undefined)[]>
  withReviewPage<T>(chrome: string, frameCount: number, use: (page: Page) => Promise<T>, signal?: AbortSignal): Promise<T>
  convertPreview(chrome: string, file: string): Promise<Buffer>
}

export async function findChrome(): Promise<string | undefined> {
  return findBrowser()
}

export async function browserHelper(root: string): Promise<BrowserHelper> {
  try {
    return await import(pathToFileURL(join(root, 'clip/frame_snapshot.mjs')).href)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND') {
      throw new Error('Headless export needs the bundled browser helper and Playwright Core.', { cause: error })
    }
    throw error
  }
}

export function pngSize(png: Buffer): [number, number] {
  if (png.length < 24 || !png.subarray(0, 8).equals(PNG_SIGNATURE) || png.readUInt32BE(8) !== 13 || png.toString('ascii', 12, 16) !== 'IHDR') {
    throw new Error('Invalid PNG header')
  }
  return [png.readUInt32BE(16), png.readUInt32BE(20)]
}
