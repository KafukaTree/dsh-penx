import { isAbsolute } from 'node:path'
import { parseArgs } from 'node:util'
import { startBridge } from './server'
import { errorMessage } from './shared'

const options = parseArgs({
  allowPositionals: true,
  options: { port: { type: 'string', default: '0' }, host: { type: 'string', default: '127.0.0.1' } },
})
const [root] = options.positionals
const port = Number(options.values.port)
if (options.positionals.length !== 1 || !root || !isAbsolute(root) || !/^\d+$/.test(options.values.port)
  || !Number.isInteger(port) || port < 0 || port > 65_535) {
  throw new Error('Usage: node bridge.js <absolute runtime directory> [--port 0] [--host 127.0.0.1]')
}
const bridge = await startBridge(root, { port, host: options.values.host })
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    void bridge.close().catch(error => { console.error(errorMessage(error)); process.exitCode = 1 })
  })
}
process.stdout.write(JSON.stringify(bridge.handshake) + '\n')
