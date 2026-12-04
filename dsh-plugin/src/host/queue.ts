/** Serialises async work so it runs in submission order. */
export function serialQueue() {
  let pending: Promise<void> = Promise.resolve()
  return <T>(run: () => T | Promise<T>): Promise<T> => {
    const result = pending.then(run)
    // Only the caller needs the result, which may contain an entire document or asset.
    pending = result.then(() => {}, () => {})
    return result
  }
}
