/** The bridge's typed HTTP failure plus message helpers shared by the host layer. */
export class BridgeError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) { super(message) }
}

export const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error)
export const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code
