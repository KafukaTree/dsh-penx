export interface BundledRuntime {
  readonly root: string
}

export function bundledRuntime(packageRoot: string): BundledRuntime | undefined

interface RuntimePathOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
}

export interface PenProcess {
  file: string
  args: string[]
  env: NodeJS.ProcessEnv
}

export function findBrowser(options?: RuntimePathOptions & {
  probe?: (file: string) => Promise<boolean>
  registeredPaths?: () => Promise<string[]>
}): Promise<string | undefined>

export class BrowserOverrideError extends Error {
  constructor(key: string)
  readonly key: string
}

export function pencilAppCandidates(options?: RuntimePathOptions): {
  apps: { installed: string; resource: string }[]
  configured?: string
}

export function resolvePenProcess(options?: RuntimePathOptions & {
  node?: string
  electron?: boolean
  probe?: (file: string, readable: boolean) => Promise<boolean>
}): Promise<PenProcess>
