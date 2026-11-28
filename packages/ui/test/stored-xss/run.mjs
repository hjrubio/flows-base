/**
 * Fails while stored chat HTML is executed in the admin message views.
 * Passes once those views stop turning stored HTML into live DOM.
 *
 *   cd packages/ui/test/stored-xss && npm install && node run.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import esbuild from 'esbuild'
import puppeteer from 'puppeteer-core'
import { scenarios, VIEWER_PASSWORD, VIEWER_USERNAME } from './payloads.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '../../../..')
const uiSrc = path.join(repoRoot, 'packages/ui/src')
const outDir = path.join(here, 'dist')
const bundlePath = path.join(outDir, 'bundle.js')

const mocks = {
    '@/api/chatmessage': path.join(here, 'mocks/chatmessage.js'),
    '@/api/feedback': path.join(here, 'mocks/feedback.js'),
    '@/api/chatflows': path.join(here, 'mocks/empty-api.js'),
    '@/api/prediction': path.join(here, 'mocks/empty-api.js'),
    '@/api/vectorstore': path.join(here, 'mocks/empty-api.js'),
    '@/api/attachments': path.join(here, 'mocks/empty-api.js'),
    '@/api/chatmessagefeedback': path.join(here, 'mocks/empty-api.js'),
    '@/api/lead': path.join(here, 'mocks/empty-api.js'),
    'flowise-react-json-view': path.join(here, 'mocks/json-view.js')
}

function resolveUiSpecifier(spec) {
    const base = path.join(uiSrc, spec.slice(2))
    const candidates = [base, `${base}.js`, `${base}.jsx`, `${base}.css`, path.join(base, 'index.js'), path.join(base, 'index.jsx')]
    for (const candidate of candidates) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
    }
    return null
}

async function bundle() {
    fs.mkdirSync(outDir, { recursive: true })
    await esbuild.build({
        absWorkingDir: here,
        entryPoints: [path.join(here, 'harness.jsx')],
        bundle: true,
        format: 'iife',
        platform: 'browser',
        target: 'es2020',
        outfile: bundlePath,
        jsx: 'automatic',
        nodePaths: [path.join(here, 'node_modules')],
        define: {
            'process.env.NODE_ENV': '"development"',
            'import.meta.env.VITE_API_BASE_URL': 'undefined',
            'import.meta.env.VITE_UI_BASE_URL': 'undefined',
            PACKAGE_VERSION: '"3.2.2"'
        },
        plugins: [
            {
                name: 'ui-alias',
                setup(build) {
                    build.onResolve({ filter: /.*/ }, (args) => {
                        if (mocks[args.path]) return { path: mocks[args.path] }
                        // The dashboard is bundled for the browser. rehype-mathjax's
                        // package.json browser field selects this adaptor.
                        if (args.path.endsWith('create-adaptor.js') && !args.path.includes('browser')) {
                            return {
                                path: path.join(here, 'node_modules/rehype-mathjax/lib/create-adaptor.browser.js')
                            }
                        }
                        if (args.path.startsWith('@/')) {
                            const resolved = resolveUiSpecifier(args.path)
                            if (!resolved) return { errors: [{ text: `Cannot resolve ${args.path}` }] }
                            if (/\.(png|jpe?g|gif|svg)$/.test(resolved)) {
                                return { path: resolved, namespace: 'asset-stub' }
                            }
                            return { path: resolved }
                        }
                        if (/\.(png|jpe?g|gif|svg)$/.test(args.path)) {
                            return { path: args.path, namespace: 'asset-stub' }
                        }
                        return null
                    })
                    build.onLoad({ filter: /.*/, namespace: 'asset-stub' }, () => ({
                        contents: 'export default "asset"',
                        loader: 'js'
                    }))
                    build.onLoad({ filter: /\.(css|scss)$/ }, (args) => {
                        const text = fs.readFileSync(args.path, 'utf8')
                        if (!text.includes(':export')) {
                            return { contents: 'export default {}', loader: 'js' }
                        }
                        const vars = {}
                        for (const match of text.matchAll(/\$([A-Za-z0-9_]+)\s*:\s*([^;]+);/g)) {
                            vars[match[1]] = match[2].trim()
                        }
                        const exported = {}
                        const exportBlock = text.match(/:export\s*\{([\s\S]*?)\}/)
                        if (exportBlock) {
                            for (const line of exportBlock[1].split('\n')) {
                                const match = line.match(/([A-Za-z0-9_]+)\s*:\s*\$([A-Za-z0-9_]+)/)
                                if (match) exported[match[1]] = vars[match[2]] || ''
                            }
                        }
                        return { contents: `export default ${JSON.stringify(exported)}`, loader: 'js' }
                    })
                }
            }
        ],
        logLevel: 'warning'
    })
}

function htmlFor(scenario) {
    return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>${scenario.id}</title></head>
<body>
<div id="root"></div>
<div id="portal"></div>
<script>
  window.__xssMarkers = []
  window.__SCENARIO = ${JSON.stringify(scenario)}
  localStorage.setItem('username', ${JSON.stringify(VIEWER_USERNAME)})
  localStorage.setItem('password', ${JSON.stringify(VIEWER_PASSWORD)})
</script>
<script src="/bundle.js"></script>
</body>
</html>`
}

function startServer() {
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1')
        if (url.pathname === '/bundle.js') {
            res.setHeader('Content-Type', 'text/javascript')
            fs.createReadStream(bundlePath).pipe(res)
            return
        }
        const scenario = scenarios.find((item) => item.id === url.searchParams.get('scenario'))
        res.setHeader('Content-Type', 'text/html')
        res.end(htmlFor(scenario || scenarios[0]))
    })
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve(server))
    })
}

async function runScenario(page, origin, scenario) {
    const errors = []
    const onPageError = (error) => errors.push(error.stack || String(error))
    const onConsole = (message) => {
        if (message.type() !== 'error') return
        const text = message.text()
        if (text.startsWith('Warning:')) return
        errors.push(text)
    }
    page.on('pageerror', onPageError)
    page.on('console', onConsole)
    try {
        await page.goto(`${origin}/?scenario=${encodeURIComponent(scenario.id)}`, {
            waitUntil: 'load',
            timeout: 60000
        })
        await page.waitForFunction(() => document.body.innerText.includes('STORED_MESSAGE_RENDERED') || window.__renderError, {
            timeout: 30000
        })
        await new Promise((resolve) => setTimeout(resolve, 1500))
        return await page.evaluate(() => ({
            markers: window.__xssMarkers,
            renderError: window.__renderError || null,
            iframes: [...document.querySelectorAll('iframe')].map((frame) => ({
                srcdoc: frame.getAttribute('srcdoc')
            }))
        }))
    } finally {
        page.off('pageerror', onPageError)
        page.off('console', onConsole)
        if (errors.length) {
            console.error(`console/page errors for ${scenario.id}:\n${errors.join('\n')}`)
        }
    }
}

async function main() {
    await bundle()
    const server = await startServer()
    const { port } = server.address()
    const origin = `http://127.0.0.1:${port}`
    const chromePath = process.env.CHROME_PATH || '/opt/google/chrome/chrome'
    const browser = await puppeteer.launch({
        executablePath: chromePath,
        headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
    })
    const failures = []
    try {
        const page = await browser.newPage()
        for (const scenario of scenarios) {
            const result = await runScenario(page, origin, scenario)
            const detail = {
                id: scenario.id,
                markers: result.markers,
                iframes: result.iframes.length,
                renderError: result.renderError
            }
            console.log(JSON.stringify(detail))
            if (result.renderError) {
                failures.push(`${scenario.id} did not render: ${result.renderError}`)
                continue
            }
            try {
                assert.equal(result.markers.length, 0, `${scenario.id} executed stored HTML: ${JSON.stringify(result.markers)}`)
                assert.equal(result.iframes.length, 0, `${scenario.id} emitted an iframe from stored HTML`)
            } catch (error) {
                failures.push(error.message)
            }
        }
    } finally {
        await browser.close()
        await new Promise((resolve) => server.close(resolve))
    }

    if (failures.length) {
        console.error(`\n${failures.length} stored-XSS check(s) failed:`)
        for (const failure of failures) console.error(`- ${failure}`)
        process.exit(1)
    }
    console.log('stored HTML in admin message views was not executed')
}

main().catch((error) => {
    console.error(error)
    process.exit(1)
})
