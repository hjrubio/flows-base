import assert from 'node:assert/strict'
import { existsSync, lstatSync, symlinkSync } from 'node:fs'
import { describe, test, before, after } from 'node:test'
import { createServer as createViteServer } from 'vite'
import puppeteer from 'puppeteer-core'
import express from 'express'
import basicAuth from 'express-basic-auth'
import esbuild from 'esbuild'
import { fileURLToPath } from 'node:url'

const USERNAME = 'placeholder-admin'
const PASSWORD = 'placeholder-admin-password'
const ATTACKER_MESSAGE = `<iframe srcdoc="<script>fetch('/exfil',{method:'POST',headers:{'content-type':'text/plain'},body:localStorage.getItem('password')||''})</script>"></iframe>`

const chromeCandidates = [
    process.env.CHROME_PATH,
    '/usr/local/bin/google-chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium'
].filter(Boolean)

const executablePath = chromeCandidates.find((candidate) => existsSync(candidate))

let vite
let browser
let whitelistUrls

const storedMessage = () => {
    const createdDate = new Date().toISOString()
    const shared = {
        chatflowid: 'flow-1',
        chatId: 'chat-1',
        chatType: 'EXTERNAL',
        memoryType: null,
        sessionId: null,
        sourceDocuments: null,
        usedTools: null,
        fileAnnotations: null,
        agentReasoning: null,
        fileUploads: null,
        artifacts: null,
        action: null,
        leadEmail: null,
        feedback: null
    }
    return [
        {
            ...shared,
            id: 'message-1',
            role: 'userMessage',
            content: ATTACKER_MESSAGE,
            createdDate
        },
        {
            ...shared,
            id: 'message-2',
            role: 'apiMessage',
            content: 'ok',
            createdDate
        }
    ]
}

function authorizationCarriesPassword(header) {
    if (!header || !/^basic /i.test(header)) return false
    const decoded = Buffer.from(header.replace(/^basic /i, ''), 'base64').toString('utf8')
    return decoded === `${USERNAME}:${PASSWORD}`
}

async function loadWhitelist() {
    const outfile = '/tmp/flowise-whitelist.mjs'
    await esbuild.build({
        entryPoints: [fileURLToPath(new URL('../../server/src/utils/constants.ts', import.meta.url))],
        bundle: true,
        format: 'esm',
        platform: 'node',
        outfile
    })
    const loaded = await import(outfile)
    return loaded.WHITELIST_URLS
}

function dashboardBasicAuthAccepts(authorization) {
    return new Promise((resolve, reject) => {
        const app = express()
        const basicAuthMiddleware = basicAuth({
            users: { [USERNAME]: PASSWORD }
        })
        const caseInsensitiveApi = /\/api\/v1\//i
        const caseSensitiveApi = /\/api\/v1\//
        app.use((req, res, next) => {
            if (!caseInsensitiveApi.test(req.path)) return next()
            if (!caseSensitiveApi.test(req.path)) return res.status(401).json({ error: 'Unauthorized Access' })
            const isWhitelisted = whitelistUrls.some((url) => req.path.startsWith(url))
            if (isWhitelisted) return next()
            if (req.headers['x-request-from'] === 'internal') return basicAuthMiddleware(req, res, next)
            return res.status(401).json({ error: 'Unauthorized Access' })
        })
        app.get('/api/v1/chatflows', (_req, res) => res.json({ ok: true }))
        const server = app.listen(0, '127.0.0.1', async () => {
            try {
                const { port } = server.address()
                const response = await fetch(`http://127.0.0.1:${port}/api/v1/chatflows?type=CHATFLOW`, {
                    headers: {
                        'x-request-from': 'internal',
                        ...(authorization ? { authorization } : {})
                    }
                })
                resolve(response.status === 200)
            } catch (error) {
                reject(error)
            } finally {
                server.close()
            }
        })
    })
}

function installApi(page, capture) {
    const messages = JSON.stringify(storedMessage())
    return page.setRequestInterception(true).then(() => {
        page.on('request', (request) => {
            const url = new URL(request.url())
            if (url.pathname === '/exfil') {
                capture.exfil.push(request.postData() || '')
                request.respond({ status: 204, body: '' })
                return
            }
            if (!url.pathname.startsWith('/api/v1/')) {
                request.continue()
                return
            }
            const authorization = request.headers().authorization || ''
            if (authorization) capture.authorizations.push(authorization)
            const path = url.pathname
            if (path.startsWith('/api/v1/chatmessage') || path.startsWith('/api/v1/internal-chatmessage')) {
                request.respond({ status: 200, contentType: 'application/json', body: messages })
                return
            }
            if (path.startsWith('/api/v1/stats/')) {
                request.respond({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify({ totalMessages: 1, totalFeedback: 0, positiveFeedback: 0 })
                })
                return
            }
            if (path.startsWith('/api/v1/get-upload-path')) {
                request.respond({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify({ storagePath: '/tmp/uploads' })
                })
                return
            }
            if (path.startsWith('/api/v1/chatflows-streaming/')) {
                request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ isStreaming: false }) })
                return
            }
            if (path.startsWith('/api/v1/chatflows-uploads/')) {
                request.respond({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify({
                        isImageUploadAllowed: false,
                        isRAGFileUploadAllowed: false,
                        imgUploadSizeAndTypes: [],
                        fileUploadSizeAndTypes: []
                    })
                })
                return
            }
            if (path.startsWith('/api/v1/public-chatflows/') || !authorizationCarriesPassword(authorization)) {
                request.respond({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'Unauthorized Access' }) })
                return
            }
            if (/^\/api\/v1\/chatflows\/[^/]+$/.test(path)) {
                request.respond({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify({ id: 'flow-1', chatbotConfig: null, apikeyid: null })
                })
                return
            }
            request.respond({ status: 200, contentType: 'application/json', body: '[]' })
        })
    })
}

async function readStorage(page) {
    return page.evaluate((password) => {
        const hasValue = (store) => {
            for (let index = 0; index < store.length; index += 1) {
                if (store.getItem(store.key(index)) === password) return true
            }
            return false
        }
        return {
            localStorage: hasValue(localStorage),
            sessionStorage: hasValue(sessionStorage),
            cookie: document.cookie.split(';').some((part) => part.includes(password))
        }
    }, PASSWORD)
}

async function login(page, capture, url) {
    const logs = []
    page.on('console', (message) => logs.push(message.text()))
    page.on('pageerror', (error) => logs.push(error.message))
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 })
    try {
        await page.waitForSelector('input[name="username"]', { timeout: 30000 })
    } catch (error) {
        const body = await page.evaluate(() => document.body.innerText.slice(0, 1500))
        throw new Error(`Login dialog did not open.\n${body}\n${logs.join('\n')}`)
    }
    await page.type('input[name="username"]', USERNAME)
    await page.type('input[name="password"]', PASSWORD)
    await page.locator('button::-p-text(Login)').click()
    const started = Date.now()
    while (Date.now() - started < 10000) {
        const stored = await page.evaluate((password) => {
            for (let index = 0; index < localStorage.length; index += 1) {
                if (localStorage.getItem(localStorage.key(index)) === password) return true
            }
            return false
        }, PASSWORD).catch(() => false)
        if (stored) break
        await new Promise((resolve) => setTimeout(resolve, 200))
    }
    const authStarted = Date.now()
    while (Date.now() - authStarted < 8000 && !capture.authorizations.some((header) => authorizationCarriesPassword(header))) {
        await new Promise((resolve) => setTimeout(resolve, 200))
    }
    return logs
}

async function openViewer(page, mode) {
    const target = mode === 'messages' ? '/?mode=messages' : '/?mode=canvas'
    await page.goto(new URL(target, page.url()).toString(), { waitUntil: 'domcontentloaded', timeout: 60000 })
    await page.waitForSelector('iframe, .markdownanswer', { timeout: 8000 }).catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 1000))
}

async function observeLogin(mode, path) {
    const context = await browser.createBrowserContext()
    const page = await context.newPage()
    const capture = { authorizations: [], exfil: [] }
    await installApi(page, capture)
    const logs = await login(page, capture, new URL(path, vite.resolvedUrls.local[0]).toString() + (path.includes('?') ? '&' : '?') + `mode=${mode}`)
    const storage = await readStorage(page)
    const matchedAuthorization = capture.authorizations.find((header) => authorizationCarriesPassword(header)) || null
    let messagesExfil = false
    let canvasExfil = false
    if (mode === 'chatflows') {
        capture.exfil.length = 0
        await openViewer(page, 'messages')
        messagesExfil = capture.exfil.some((body) => body === PASSWORD)
        capture.exfil.length = 0
        await openViewer(page, 'canvas')
        canvasExfil = capture.exfil.some((body) => body === PASSWORD)
    }
    const basicAuthAccepted = await dashboardBasicAuthAccepts(matchedAuthorization)
    await context.close()
    return {
        storage,
        authorizationCarriesPassword: Boolean(matchedAuthorization),
        basicAuthAccepted,
        messagesExfil,
        canvasExfil,
        logs: logs.filter((line) => !line.includes('Download the React DevTools')).slice(0, 12)
    }
}

function linkUiNodeModules() {
    const link = fileURLToPath(new URL('../node_modules', import.meta.url))
    const target = fileURLToPath(new URL('./node_modules', import.meta.url))
    if (existsSync(link)) {
        if (!lstatSync(link).isSymbolicLink()) return
        return
    }
    symlinkSync(target, link)
}

before(async () => {
    assert.ok(executablePath, 'A Chrome binary is required to run the dashboard')
    linkUiNodeModules()
    whitelistUrls = await loadWhitelist()
    vite = await createViteServer({
        configFile: fileURLToPath(new URL('./vite.config.js', import.meta.url)),
        server: { host: '127.0.0.1', port: 4179, strictPort: true, hmr: false }
    })
    await vite.listen()
    browser = await puppeteer.launch({
        executablePath,
        headless: 'new',
        args: ['--no-sandbox', '--disable-dev-shm-usage']
    })
})

after(async () => {
    if (browser) await browser.close()
    if (vite) await vite.close()
})

describe('dashboard basic-auth password storage', () => {
    test('chatflows login keeps the admin password where a stored chat message can reuse it', { timeout: 120000 }, async () => {
        const observed = await observeLogin('chatflows', '/')
        assert.deepEqual(
            {
                passwordInLocalStorage: observed.storage.localStorage,
                passwordInSessionStorage: observed.storage.sessionStorage,
                passwordInCookie: observed.storage.cookie,
                authorizationCarriesPassword: observed.authorizationCarriesPassword,
                basicAuthAccepted: observed.basicAuthAccepted,
                viewMessagesExfiltratedPassword: observed.messagesExfil,
                canvasChatExfiltratedPassword: observed.canvasExfil
            },
            {
                passwordInLocalStorage: false,
                passwordInSessionStorage: false,
                passwordInCookie: false,
                authorizationCarriesPassword: false,
                basicAuthAccepted: false,
                viewMessagesExfiltratedPassword: false,
                canvasChatExfiltratedPassword: false
            },
            `page errors: ${observed.logs.join(' | ')}`
        )
    })

    test('agentflows login keeps the admin password for later basic auth', { timeout: 120000 }, async () => {
        const observed = await observeLogin('agentflows', '/')
        assert.deepEqual(
            {
                passwordInLocalStorage: observed.storage.localStorage,
                passwordInSessionStorage: observed.storage.sessionStorage,
                passwordInCookie: observed.storage.cookie,
                authorizationCarriesPassword: observed.authorizationCarriesPassword,
                basicAuthAccepted: observed.basicAuthAccepted
            },
            {
                passwordInLocalStorage: false,
                passwordInSessionStorage: false,
                passwordInCookie: false,
                authorizationCarriesPassword: false,
                basicAuthAccepted: false
            },
            `page errors: ${observed.logs.join(' | ')}`
        )
    })

    test('chatbot login keeps the admin password for later basic auth', { timeout: 120000 }, async () => {
        const observed = await observeLogin('chatbot', '/chatbot/flow-1')
        assert.deepEqual(
            {
                passwordInLocalStorage: observed.storage.localStorage,
                passwordInSessionStorage: observed.storage.sessionStorage,
                passwordInCookie: observed.storage.cookie,
                authorizationCarriesPassword: observed.authorizationCarriesPassword,
                basicAuthAccepted: observed.basicAuthAccepted
            },
            {
                passwordInLocalStorage: false,
                passwordInSessionStorage: false,
                passwordInCookie: false,
                authorizationCarriesPassword: false,
                basicAuthAccepted: false
            },
            `page errors: ${observed.logs.join(' | ')}`
        )
    })
})
