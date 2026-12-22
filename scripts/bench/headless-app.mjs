// Runs the built app without Electron and without a window: the real main
// process bundle runs in this Node process against a small Electron stand-in,
// the real renderer bundle runs in a headless Chromium, and the real preload
// bundle connects both over a local WebSocket instead of Electron IPC.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import Module, { createRequire } from 'node:module'
import { extname, join, resolve, sep } from 'node:path'
import { chromium } from 'playwright-core'

const MIME_TYPES = {
  '.css': 'text/css',
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
}

/** Starts one headless browser process. Set DIFFLY_BENCH_BROWSER to a chrome-headless-shell binary. */
export async function launchHeadlessBrowser(userDataDir, extraArgs = []) {
  const executable = process.env.DIFFLY_BENCH_BROWSER
  if (!executable || !/headless[-_]shell/i.test(executable)) {
    throw new Error('Set DIFFLY_BENCH_BROWSER to a chrome-headless-shell binary.')
  }

  const child = spawn(executable, [
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--enable-precise-memory-info',
    '--js-flags=--expose-gc',
    ...extraArgs,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
  const endpoint = await new Promise((resolveEndpoint, reject) => {
    let stderr = ''
    child.once('error', reject)
    child.once('exit', (code) => reject(new Error(`Headless browser exited early (${code}). ${stderr}`)))
    child.stderr.on('data', (chunk) => {
      stderr += chunk
      const match = /DevTools listening on (ws:\S+)/.exec(stderr)
      if (match) resolveEndpoint(match[1])
    })
  })
  const browser = await chromium.connectOverCDP(endpoint)

  return {
    browser,
    async close() {
      const exited = new Promise((resolveExit) => child.once('exit', resolveExit))
      const session = await browser.newBrowserCDPSession().catch(() => null)
      await session?.send('Browser.close').catch(() => undefined)
      const timer = setTimeout(() => child.kill(), 5000)
      await exited
      clearTimeout(timer)
    },
  }
}

/** Loads the main bundle from `appDir/out` and serves its renderer. Call once per process. */
export async function startHeadlessApp({ appDir, userDataDir, env = {} }) {
  const root = resolve(appDir)
  mkdirSync(userDataDir, { recursive: true })
  Object.assign(process.env, { DIFFLY_USER_DATA_DIR: userDataDir }, env)
  process.argv = [process.argv[0], root]

  const electron = createElectronStub(root, userDataDir)
  const loadModule = Module._load
  Module._load = function load(request, ...rest) {
    return request === 'electron' ? electron.module : loadModule.call(this, request, ...rest)
  }
  createRequire(import.meta.url)(join(root, 'out/main/main.cjs'))
  await electron.windowCreated

  const preload = readFileSync(join(root, 'out/preload/preload.cjs'), 'utf8')
  const rendererRoot = join(root, 'out/renderer')
  const server = createServer((request, response) => {
    void serveFile(rendererRoot, preload, request, response)
  })
  acceptWebSockets(server, (socket) => {
    const sender = electron.attachSender((channel, args) => {
      socket.send(JSON.stringify({ channel, args }))
    })
    socket.onMessage = async (text) => {
      const { id, channel, payload } = JSON.parse(text)
      try {
        const handler = electron.handlers.get(channel)
        if (!handler) throw new Error(`No handler registered for '${channel}'`)
        const result = await handler({ sender }, payload)
        socket.send(JSON.stringify({ id, result }))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        socket.send(JSON.stringify({ id, error: `Error invoking remote method '${channel}': Error: ${message}` }))
      }
    }
    socket.onClose = () => electron.detachSender(sender)
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const query = new URLSearchParams(electron.rendererQuery()).toString()

  return {
    url: `http://127.0.0.1:${server.address().port}/index.html${query ? `?${query}` : ''}`,
    invoke: (channel, payload) => electron.handlers.get(channel)({ sender: { id: 1 } }, payload),
    ipcCalls: electron.ipcCalls,
    close: () => new Promise((resolveClose) => {
      server.close(resolveClose)
      server.closeAllConnections()
    }),
  }
}

async function serveFile(rendererRoot, preload, request, response) {
  const { pathname } = new URL(request.url, 'http://localhost')
  const filePath = resolve(rendererRoot, `.${decodeURIComponent(pathname)}`)
  if (!filePath.startsWith(rendererRoot + sep)) {
    response.writeHead(403).end()
    return
  }
  try {
    let body = await readFile(filePath)
    if (pathname === '/index.html') {
      const bridge = `<script>(${installBridge.toString()})(${JSON.stringify(preload).replaceAll('<', '\\u003c')})</script>`
      body = Buffer.from(body.toString('utf8').replace('<head>', () => `<head>${bridge}`))
    }
    response.writeHead(200, { 'content-type': MIME_TYPES[extname(filePath)] ?? 'application/octet-stream' })
    response.end(body)
  } catch {
    response.writeHead(404).end()
  }
}

// Runs in the page before the app: gives the preload bundle an ipcRenderer.
function installBridge(preloadSource) {
  const socket = new WebSocket(`ws://${location.host}/ipc`)
  const opened = new Promise((resolveOpen) => socket.addEventListener('open', resolveOpen, { once: true }))
  const pending = new Map()
  const listeners = new Map()
  let nextId = 1
  window.__ipcStats = { calls: {}, receivedBytes: 0 }
  socket.addEventListener('message', ({ data }) => {
    window.__ipcStats.receivedBytes += data.length
    const message = JSON.parse(data)
    if (message.channel) {
      for (const listener of listeners.get(message.channel) ?? []) listener({}, ...message.args)
      return
    }
    const { resolveCall, rejectCall } = pending.get(message.id)
    pending.delete(message.id)
    if (message.error) rejectCall(new Error(message.error))
    else resolveCall(message.result)
  })
  const ipcRenderer = {
    invoke(channel, payload) {
      const id = nextId++
      window.__ipcStats.calls[channel] = (window.__ipcStats.calls[channel] ?? 0) + 1
      return new Promise((resolveCall, rejectCall) => {
        pending.set(id, { resolveCall, rejectCall })
        void opened.then(() => socket.send(JSON.stringify({ id, channel, payload })))
      })
    },
    on(channel, listener) {
      listeners.set(channel, [...(listeners.get(channel) ?? []), listener])
    },
    removeListener(channel, listener) {
      listeners.set(channel, (listeners.get(channel) ?? []).filter((item) => item !== listener))
    },
  }
  const electron = {
    contextBridge: { exposeInMainWorld: (name, api) => { window[name] = api } },
    ipcRenderer,
    webUtils: { getPathForFile: () => '' },
  }
  new Function('require', 'process', 'module', 'exports', preloadSource)(
    () => electron, { platform: 'win32' }, { exports: {} }, {},
  )
}

function createElectronStub(root, defaultUserDataDir) {
  const paths = new Map([['userData', defaultUserDataDir]])
  const handlers = new Map()
  const ipcCalls = {}
  const senders = new Set()
  let resolveWindow
  let loadQuery = {}
  let clipboardText = ''
  const windowCreated = new Promise((resolveCreated) => { resolveWindow = resolveCreated })

  class BrowserWindow extends EventEmitter {
    static windows = []
    static getAllWindows() { return BrowserWindow.windows }
    static getFocusedWindow() { return BrowserWindow.windows[0] ?? null }
    static fromWebContents() { return BrowserWindow.windows[0] ?? null }
    id = 1
    webContents = Object.assign(new EventEmitter(), {
      id: 1,
      getURL: () => '',
      isDestroyed: () => false,
      isLoading: () => false,
      send: (channel, ...args) => { for (const sender of senders) sender.send(channel, ...args) },
      setWindowOpenHandler: () => undefined,
    })
    constructor() {
      super()
      BrowserWindow.windows.push(this)
    }
    close() {
      let prevented = false
      this.emit('close', { preventDefault: () => { prevented = true } })
      if (prevented) return
      BrowserWindow.windows = BrowserWindow.windows.filter((window) => window !== this)
      this.emit('closed')
    }
    focus() {}
    getBounds() { return { x: 0, y: 0, width: 1480, height: 920 } }
    getNormalBounds() { return this.getBounds() }
    isDestroyed() { return false }
    isMaximized() { return false }
    isMinimized() { return false }
    isVisible() { return true }
    async loadFile(_path, options) {
      loadQuery = options?.query ?? {}
      resolveWindow()
    }
    maximize() {}
    minimize() {}
    restore() {}
    setMenuBarVisibility() {}
    show() {}
    unmaximize() {}
  }

  const display = { workArea: { x: 0, y: 0, width: 1920, height: 1040 } }
  const app = Object.assign(new EventEmitter(), {
    commandLine: { appendSwitch: () => undefined },
    getAppPath: () => root,
    getGPUFeatureStatus: () => ({}),
    getName: () => 'diffly',
    getPath: (name) => paths.get(name) ?? defaultUserDataDir,
    getVersion: () => JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version,
    isPackaged: false,
    isReady: () => true,
    quit: () => undefined,
    requestSingleInstanceLock: () => true,
    setPath: (name, value) => paths.set(name, value),
    whenReady: async () => undefined,
  })

  return {
    handlers,
    ipcCalls,
    windowCreated,
    rendererQuery: () => loadQuery,
    attachSender(send) {
      const sender = { id: 1, isDestroyed: () => false, send: (channel, ...args) => send(channel, args) }
      senders.add(sender)
      return sender
    },
    detachSender: (sender) => senders.delete(sender),
    module: {
      app,
      BrowserWindow,
      clipboard: { readText: () => clipboardText, writeText: (text) => { clipboardText = text } },
      dialog: {
        showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
        showSaveDialog: async () => ({ canceled: true }),
      },
      ipcMain: {
        handle(channel, handler) {
          handlers.set(channel, (event, payload) => {
            ipcCalls[channel] = (ipcCalls[channel] ?? 0) + 1
            return handler(event, payload)
          })
        },
      },
      Menu: { setApplicationMenu: () => undefined },
      screen: { getAllDisplays: () => [display], getPrimaryDisplay: () => display },
      shell: {
        openExternal: async () => undefined,
        openPath: async () => '',
        showItemInFolder: () => undefined,
      },
    },
  }
}

// Minimal RFC 6455 server side: text messages from one trusted local page.
function acceptWebSockets(server, onConnection) {
  server.on('upgrade', (request, stream) => {
    const accept = createHash('sha1')
      .update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64')
    stream.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    stream.setNoDelay(true)
    const socket = {
      onMessage: () => undefined,
      onClose: () => undefined,
      send(text) {
        if (stream.destroyed) return
        const body = Buffer.from(text, 'utf8')
        stream.cork()
        stream.write(frameHeader(0x1, body.length))
        stream.write(body)
        stream.uncork()
      },
    }
    let buffered = Buffer.alloc(0)
    let fragments = []
    stream.on('data', (chunk) => {
      buffered = buffered.length > 0 ? Buffer.concat([buffered, chunk]) : chunk
      while (true) {
        const frame = readFrame(buffered)
        if (!frame) return
        buffered = buffered.subarray(frame.end)
        if (frame.opcode === 0x8) {
          stream.end(frameHeader(0x8, 0))
          return
        }
        if (frame.opcode === 0x9) {
          stream.write(Buffer.concat([frameHeader(0xa, frame.body.length), frame.body]))
          continue
        }
        if (frame.opcode > 0x2) continue
        fragments.push(frame.body)
        if (frame.final) {
          const text = Buffer.concat(fragments).toString('utf8')
          fragments = []
          void socket.onMessage(text)
        }
      }
    })
    stream.on('error', () => stream.destroy())
    stream.on('close', () => socket.onClose())
    onConnection(socket)
  })
}

function frameHeader(opcode, length) {
  if (length < 126) return Buffer.from([0x80 | opcode, length])
  if (length < 65536) {
    const header = Buffer.from([0x80 | opcode, 126, 0, 0])
    header.writeUInt16BE(length, 2)
    return header
  }
  const header = Buffer.alloc(10)
  header[0] = 0x80 | opcode
  header[1] = 127
  header.writeBigUInt64BE(BigInt(length), 2)
  return header
}

function readFrame(buffer) {
  if (buffer.length < 2) return null
  let length = buffer[1] & 0x7f
  let offset = 2
  if (length === 126) {
    if (buffer.length < 4) return null
    length = buffer.readUInt16BE(2)
    offset = 4
  } else if (length === 127) {
    if (buffer.length < 10) return null
    length = Number(buffer.readBigUInt64BE(2))
    offset = 10
  }
  const end = offset + 4 + length
  if (buffer.length < end) return null
  const mask = buffer.subarray(offset, offset + 4)
  const body = Buffer.from(buffer.subarray(offset + 4, end))
  for (let index = 0; index < body.length; index += 1) body[index] ^= mask[index & 3]
  return { opcode: buffer[0] & 0x0f, final: (buffer[0] & 0x80) !== 0, body, end }
}
