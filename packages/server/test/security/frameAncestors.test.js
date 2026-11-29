/**
 * Framing policy for the dashboard.
 *
 * These tests fail while the server omits a restrictive frame-ancestors
 * policy for the default wildcard iframe allowlist. They pass once every
 * response denies cross-origin framing unless an explicit origin list is set.
 *
 * Run from packages/server:
 *   node --test test/security/frameAncestors.test.js
 */
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { after, before, describe, it } = require('node:test')

const serverRoot = path.join(__dirname, '..', '..')
const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-frame-'))
process.env.HOME = homeDir
process.env.USERPROFILE = homeDir
process.env.DATABASE_PATH = homeDir
process.env.DATABASE_TYPE = 'postgres'
process.env.DATABASE_HOST = '127.0.0.1'
process.env.DATABASE_PORT = '1'
process.env.DATABASE_NAME = 'placeholder'
process.env.DATABASE_USER = 'placeholder'
process.env.DATABASE_PASSWORD = 'placeholder'
process.env.LOG_PATH = homeDir
process.env.FLOWISE_USERNAME = 'placeholder-user'
process.env.FLOWISE_PASSWORD = 'placeholder-password'
process.env.TS_NODE_PROJECT = path.join(serverRoot, 'tsconfig.json')
process.env.TS_NODE_TRANSPILE_ONLY = 'true'
delete process.env.IFRAME_ORIGINS

const componentsEntry = path.join(serverRoot, '..', 'components', 'dist', 'src', 'index.js')
if (!fs.existsSync(componentsEntry)) {
    const stubPath = path.join(homeDir, 'flowise-components-stub.js')
    fs.writeFileSync(stubPath, 'module.exports = {}\n')
    const Module = require('node:module')
    const resolveFilename = Module._resolveFilename
    Module._resolveFilename = function (request, parent, isMain, options) {
        if (request === 'flowise-components') return stubPath
        return resolveFilename.call(this, request, parent, isMain, options)
    }
}

require('ts-node/register/transpile-only')
const { App } = require(path.join(serverRoot, 'src', 'index.ts'))
const { getNodeModulesPackagePath } = require(path.join(serverRoot, 'src', 'utils', 'index.ts'))

process.removeAllListeners('unhandledRejection')

const PLACEHOLDER_USER = 'placeholder-user'
const PLACEHOLDER_PASSWORD = 'placeholder-password'
const DELETE_PATH = '/api/v1/chatflows/placeholder-flow'

let server
let port
let uiBuildPath
const createdPaths = []
const observed = []

function listen(httpServer) {
    return new Promise((resolve) => {
        httpServer.listen(0, '127.0.0.1', () => resolve(httpServer.address().port))
    })
}

function request(targetPort, requestPath, options = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request(
            {
                hostname: '127.0.0.1',
                port: targetPort,
                path: requestPath,
                method: options.method || 'GET',
                headers: options.headers || {}
            },
            (res) => {
                const chunks = []
                res.on('data', (chunk) => chunks.push(chunk))
                res.on('end', () => {
                    resolve({
                        status: res.statusCode,
                        headers: res.headers,
                        rawHeaders: res.rawHeaders,
                        body: Buffer.concat(chunks).toString('utf8')
                    })
                })
            }
        )
        req.on('error', reject)
        req.end()
    })
}

function headerValues(rawHeaders, name) {
    const values = []
    for (let i = 0; i < rawHeaders.length; i += 2) {
        if (String(rawHeaders[i]).toLowerCase() === name) values.push(String(rawHeaders[i + 1]))
    }
    return values
}

function frameAncestorSources(rawHeaders) {
    const sources = []
    for (const policy of headerValues(rawHeaders, 'content-security-policy')) {
        for (const directive of policy.split(';')) {
            const parts = directive.trim().split(/\s+/).filter(Boolean)
            if (parts[0] === 'frame-ancestors') sources.push(parts.slice(1))
        }
    }
    return sources
}

function isRestrictiveSourceList(sources) {
    if (sources.includes('*')) return false
    if (sources.length === 0) return true
    return sources.length === 1 && (sources[0] === "'none'" || sources[0] === "'self'")
}

function assertDefaultFraming(response, label, iframeOrigins) {
    const policies = frameAncestorSources(response.rawHeaders)
    const xFrameOptions = headerValues(response.rawHeaders, 'x-frame-options')
    const csp = headerValues(response.rawHeaders, 'content-security-policy')
    assert.ok(
        policies.length > 0,
        `${label} must send Content-Security-Policy frame-ancestors (status ${response.status}, csp ${JSON.stringify(
            csp
        )}, x-frame-options ${JSON.stringify(xFrameOptions)})`
    )
    for (const sources of policies) {
        const explicitDenial = sources.length === 1 && (sources[0] === "'none'" || sources[0] === "'self'")
        const restrictive = iframeOrigins === '' ? isRestrictiveSourceList(sources) : explicitDenial
        assert.equal(
            restrictive,
            true,
            `${label} frame-ancestors must deny arbitrary ancestors when no explicit origin list is configured, got ${JSON.stringify(
                sources
            )}`
        )
    }
}

function dashboardHtml() {
    return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Flowise</title></head>
<body style="margin:0">
<button id="delete-flow" style="position:fixed;inset:0">Delete</button>
<script>
document.getElementById('delete-flow').addEventListener('click', function () {
  var username = localStorage.getItem('username')
  var password = localStorage.getItem('password')
  var headers = { 'Content-type': 'application/json', 'x-request-from': 'internal' }
  if (username && password) {
    headers.Authorization = 'Basic ' + btoa(username + ':' + password)
  }
  fetch('${DELETE_PATH}', { method: 'DELETE', headers: headers })
})
</script>
</body>
</html>`
}

function writeDashboardFiles() {
    uiBuildPath = path.join(getNodeModulesPackagePath('flowise-ui'), 'build')
    fs.mkdirSync(path.join(uiBuildPath, 'static'), { recursive: true })
    fs.mkdirSync(path.join(uiBuildPath, 'embed-dir'), { recursive: true })
    const indexPath = path.join(uiBuildPath, 'index.html')
    const assetPath = path.join(uiBuildPath, 'static', 'app.js')
    fs.writeFileSync(indexPath, dashboardHtml())
    fs.writeFileSync(assetPath, '/* dashboard asset */\n')
    createdPaths.push(indexPath, assetPath, path.join(uiBuildPath, 'embed-dir'), path.join(uiBuildPath, 'static'))
}

describe('dashboard frame-ancestors policy', () => {
    before(async () => {
        const serverApp = new App()
        await serverApp.config()
        writeDashboardFiles()
        server = http.createServer((req, res) => {
            const entry = {
                method: req.method,
                url: req.url,
                hasAuthorization: Boolean(req.headers.authorization),
                from: req.headers['x-request-from'] || '',
                status: 0
            }
            observed.push(entry)
            res.on('finish', () => {
                entry.status = res.statusCode
            })
            serverApp.app(req, res)
        })
        port = await listen(server)
    })

    after(async () => {
        if (server) {
            await new Promise((resolve) => server.close(resolve))
        }
        for (const created of createdPaths.reverse()) {
            fs.rmSync(created, { recursive: true, force: true })
        }
        fs.rmSync(homeDir, { recursive: true, force: true })
    })

    const framedPaths = [
        ['GET', '/', 'dashboard document'],
        ['GET', '/canvas', 'dashboard client route'],
        ['GET', '/static/app.js', 'dashboard static asset'],
        // serve-static replaces Content-Security-Policy on this redirect, so the
        // final headers are what the browser enforces.
        ['GET', '/embed-dir', 'static directory redirect'],
        ['GET', '/embed-dir/', 'static directory without an index'],
        ['GET', '/api/v1/ping', 'api ping'],
        ['GET', '/api/v1/version', 'api version'],
        ['GET', '/api/v1/chatflows', 'api route without credentials']
    ]

    for (const [method, requestPath, label] of framedPaths) {
        for (const iframeOrigins of [undefined, '*', '']) {
            it(`denies cross-origin framing for ${label} when IFRAME_ORIGINS is ${JSON.stringify(iframeOrigins)}`, async () => {
                if (iframeOrigins === undefined) delete process.env.IFRAME_ORIGINS
                else process.env.IFRAME_ORIGINS = iframeOrigins
                const headers = {}
                if (requestPath === '/api/v1/chatflows') headers['x-request-from'] = 'internal'
                const response = await request(port, requestPath, { method, headers })
                assertDefaultFraming(response, `${label} (${requestPath})`, iframeOrigins)
            })
        }
    }

    it('keeps an explicit origin list and still sends frame-ancestors on each response', async () => {
        process.env.IFRAME_ORIGINS = 'https://trusted.example'
        for (const requestPath of ['/', '/canvas', '/static/app.js', '/embed-dir', '/api/v1/ping', '/api/v1/version']) {
            const response = await request(port, requestPath)
            const policies = frameAncestorSources(response.rawHeaders)
            assert.ok(policies.length > 0, `${requestPath} dropped frame-ancestors: ${JSON.stringify(response.rawHeaders)}`)
            for (const sources of policies) {
                assert.ok(sources.includes('https://trusted.example'), `${requestPath} sources ${JSON.stringify(sources)}`)
                assert.ok(!sources.includes('*'), `${requestPath} must not allow every ancestor`)
                assert.ok(!sources.includes("'none'"), `${requestPath} must keep the configured origin`)
            }
        }
    })

    it('does not let a foreign page frame the dashboard and click an authenticated action', { timeout: 60000 }, async () => {
        delete process.env.IFRAME_ORIGINS
        const attacker = http.createServer((req, res) => {
            const page = `<!DOCTYPE html>
<html>
<body style="margin:0">
<iframe id="victim" src="http://127.0.0.1:${port}/" style="position:fixed;inset:0;width:100%;height:100%;border:0;opacity:0.01"></iframe>
<div id="status">pending</div>
<script>
const frame = document.getElementById('victim')
frame.addEventListener('load', function () {
  try {
    const href = frame.contentWindow.location.href
    document.getElementById('status').textContent = href === 'about:blank' ? 'blocked' : 'readable:' + href
  } catch (error) {
    document.getElementById('status').textContent = 'framed'
  }
})
</script>
</body>
</html>`
            res.setHeader('Content-Type', 'text/html; charset=utf-8')
            res.end(page)
        })
        const attackerPort = await listen(attacker)
        const chrome = await launchChrome()
        try {
            const page = await connectPage(chrome)
            await page.send('Page.enable')
            await page.send('Runtime.enable')
            await navigate(page, `http://127.0.0.1:${port}/`)
            const stored = await page.send('Runtime.evaluate', {
                expression: `localStorage.setItem('username', ${JSON.stringify(PLACEHOLDER_USER)}); localStorage.setItem('password', ${JSON.stringify(
                    PLACEHOLDER_PASSWORD
                )}); localStorage.getItem('username')`,
                returnByValue: true
            })
            assert.equal(stored.result.value, PLACEHOLDER_USER)
            await navigate(page, `http://127.0.0.1:${attackerPort}/`)
            await page.send('Runtime.evaluate', {
                expression: `new Promise((resolve) => {
                  const read = () => document.getElementById('status').textContent
                  const current = read()
                  if (current !== 'pending') return resolve(current)
                  const timer = setInterval(() => {
                    const next = read()
                    if (next !== 'pending') { clearInterval(timer); resolve(next) }
                  }, 50)
                  setTimeout(() => { clearInterval(timer); resolve(read()) }, 3000)
                })`,
                awaitPromise: true,
                returnByValue: true
            })
            const tree = await page.send('Page.getFrameTree')
            const frameUrls = []
            const walk = (node) => {
                frameUrls.push(node.frame.url)
                for (const child of node.childFrames || []) walk(child)
            }
            walk(tree.frameTree)
            const victimOrigin = `http://127.0.0.1:${port}/`
            const framed = frameUrls.some((url) => url.startsWith(victimOrigin))
            const before = observed.length
            await page.send('Input.dispatchMouseEvent', {
                type: 'mousePressed',
                x: 40,
                y: 40,
                button: 'left',
                buttons: 1,
                clickCount: 1
            })
            await page.send('Input.dispatchMouseEvent', {
                type: 'mouseReleased',
                x: 40,
                y: 40,
                button: 'left',
                buttons: 0,
                clickCount: 1
            })
            const deadline = Date.now() + 2000
            let deletes = []
            while (Date.now() < deadline) {
                deletes = observed.slice(before).filter((entry) => entry.method === 'DELETE' && entry.url.startsWith(DELETE_PATH))
                if (deletes.length > 0) break
                await new Promise((resolve) => setTimeout(resolve, 50))
            }
            if (deletes.length > 0) {
                await new Promise((resolve) => setTimeout(resolve, 200))
            }
            const problems = []
            if (framed) {
                problems.push(`foreign iframe loaded the dashboard (${frameUrls.join(', ')})`)
            }
            if (deletes.length !== 0) {
                problems.push(
                    `click reached the framed dashboard: ${deletes
                        .map((entry) => `${entry.method} ${entry.url} from=${entry.from || 'absent'} authorization=${entry.hasAuthorization ? 'present' : 'absent'} status=${entry.status}`)
                        .join(', ')}`
                )
            }
            assert.equal(problems.length, 0, problems.join('; '))
        } finally {
            await chrome.close()
            await new Promise((resolve) => attacker.close(resolve))
        }
    })
})

async function launchChrome() {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-frame-'))
    const chrome = spawn(
        'google-chrome',
        [
            '--headless=new',
            '--disable-gpu',
            '--no-sandbox',
            '--disable-dev-shm-usage',
            '--no-first-run',
            '--remote-debugging-port=0',
            `--user-data-dir=${userDataDir}`,
            '--window-size=800,600',
            'about:blank'
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
    )
    let output = ''
    const browserUrl = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`chrome did not open a debugging port: ${output}`)), 10000)
        const onData = (chunk) => {
            output += chunk.toString()
            const match = output.match(/DevTools listening on (ws:\/\/\S+)/)
            if (match) {
                clearTimeout(timer)
                resolve(match[1])
            }
        }
        chrome.stdout.on('data', onData)
        chrome.stderr.on('data', onData)
        chrome.on('exit', (code) => {
            clearTimeout(timer)
            reject(new Error(`chrome exited ${code}: ${output}`))
        })
    })
    return {
        async close() {
            chrome.kill('SIGKILL')
            fs.rmSync(userDataDir, { recursive: true, force: true })
        },
        browserUrl
    }
}

async function connectPage(chrome) {
    const browser = new URL(chrome.browserUrl)
    const targets = await (await fetch(`http://127.0.0.1:${browser.port}/json/list`)).json()
    const pageTarget = targets.find((target) => target.type === 'page')
    assert.ok(pageTarget, `no chrome page target in ${JSON.stringify(targets)}`)
    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve)
        ws.addEventListener('error', reject)
    })
    let nextId = 1
    const pending = new Map()
    ws.addEventListener('message', (event) => {
        const message = JSON.parse(event.data)
        if (!message.id || !pending.has(message.id)) return
        const { resolve, reject } = pending.get(message.id)
        pending.delete(message.id)
        if (message.error) reject(new Error(JSON.stringify(message.error)))
        else resolve(message.result)
    })
    return {
        send(method, params) {
            const id = nextId++
            return new Promise((resolve, reject) => {
                pending.set(id, { resolve, reject })
                ws.send(JSON.stringify({ id, method, params }))
            })
        }
    }
}

async function navigate(page, url) {
    await page.send('Page.navigate', { url })
    await page.send('Runtime.evaluate', {
        expression: `new Promise((resolve) => {
          if (document.readyState === 'complete') resolve(true)
          else window.addEventListener('load', () => resolve(true), { once: true })
        })`,
        awaitPromise: true,
        returnByValue: true
    })
}
