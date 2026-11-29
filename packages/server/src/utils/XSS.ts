import { Request, Response, NextFunction } from 'express'
import { ServerResponse } from 'http'
import sanitizeHtml from 'sanitize-html'
import logger from './logger'

export function sanitizeMiddleware(req: Request, res: Response, next: NextFunction): void {
    // decoding is necessary as the url is encoded by the browser
    const decodedURI = decodeURI(req.url)
    req.url = sanitizeHtml(decodedURI)
    for (let p in req.query) {
        if (Array.isArray(req.query[p])) {
            const sanitizedQ = []
            for (const q of req.query[p] as string[]) {
                sanitizedQ.push(sanitizeHtml(q))
            }
            req.query[p] = sanitizedQ
        } else {
            req.query[p] = sanitizeHtml(req.query[p] as string)
        }
    }
    next()
}

export function getAllowedCorsOrigins(): string {
    // Expects FQDN separated by commas, otherwise nothing or * for all.
    return process.env.CORS_ORIGINS ?? '*'
}

export function getCorsOptions(): any {
    const corsOptions = {
        origin: function (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) {
            const allowedOrigins = getAllowedCorsOrigins()
            if (!origin || allowedOrigins == '*' || allowedOrigins.indexOf(origin) !== -1) {
                callback(null, true)
            } else {
                callback(null, false)
            }
        }
    }
    return corsOptions
}

const DEFAULT_FRAME_ANCESTORS = "'self'"
// scheme://host[:port][/path], where host may start with a "*." subdomain wildcard
const FRAME_ANCESTOR_HOST_SOURCE = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::(?:\d+|\*))?(?:\/[^\s;,'"]*)?$/i

let cachedIframeOrigins: { raw: string | undefined; value: string } | undefined

function parseIframeOrigins(raw: string | undefined): string {
    const sources: string[] = []
    const rejected: string[] = []
    for (const entry of (raw ?? '').split(/[\s,]+/)) {
        if (!entry) continue
        const keyword = entry.replace(/^'(.*)'$/, '$1').toLowerCase()
        if (keyword === 'self' || keyword === 'none') {
            sources.push(`'${keyword}'`)
        } else if (FRAME_ANCESTOR_HOST_SOURCE.test(entry)) {
            sources.push(entry)
        } else {
            rejected.push(entry)
        }
    }
    if (rejected.length > 0) {
        logger.warn(`[server]: Ignoring IFRAME_ORIGINS entries that are not explicit origins: ${rejected.join(', ')}`)
    }
    const unique = Array.from(new Set(sources))
    const explicit = unique.filter((source) => source !== "'none'")
    if (explicit.length > 0) return explicit.join(' ')
    return unique.length > 0 ? "'none'" : DEFAULT_FRAME_ANCESTORS
}

/**
 * Returns the CSP frame-ancestors source list. Expects origins separated by commas or spaces,
 * and also accepts self or none. Wildcards such as * or scheme-only sources are ignored, and
 * when no explicit origin is configured, framing is limited to the same origin.
 */
export function getAllowedIframeOrigins(): string {
    const raw = process.env.IFRAME_ORIGINS
    if (!cachedIframeOrigins || cachedIframeOrigins.raw !== raw) {
        cachedIframeOrigins = { raw, value: parseIframeOrigins(raw) }
    }
    return cachedIframeOrigins.value
}

function withFrameAncestors(policy: string, frameAncestors: string): string {
    const directives = policy
        .split(';')
        .map((directive) => directive.trim())
        .filter((directive) => directive && !/^frame-ancestors(?:\s|$)/i.test(directive))
    directives.push(`frame-ancestors ${frameAncestors}`)
    return directives.join('; ')
}

function applyFramePolicy(res: ServerResponse, frameAncestors: string): void {
    const existing = res.getHeader('Content-Security-Policy')
    if (existing === undefined) {
        res.setHeader('Content-Security-Policy', `frame-ancestors ${frameAncestors}`)
    } else {
        const policies = (Array.isArray(existing) ? existing : [String(existing)]).map((policy) =>
            withFrameAncestors(policy, frameAncestors)
        )
        res.setHeader('Content-Security-Policy', policies.length === 1 ? policies[0] : policies)
    }
    if (frameAncestors === "'none'") res.setHeader('X-Frame-Options', 'DENY')
    else if (frameAncestors === "'self'") res.setHeader('X-Frame-Options', 'SAMEORIGIN')
}

function setWriteHeadHeaders(res: ServerResponse, headers: unknown): void {
    if (Array.isArray(headers)) {
        if (headers.length > 0 && Array.isArray(headers[0])) {
            for (const [name, value] of headers as [string, string][]) res.setHeader(name, value)
        } else {
            for (let i = 0; i + 1 < headers.length; i += 2) res.setHeader(String(headers[i]), headers[i + 1])
        }
    } else if (headers && typeof headers === 'object') {
        for (const [name, value] of Object.entries(headers as Record<string, any>)) {
            if (value !== undefined) res.setHeader(name, value)
        }
    }
}

/**
 * Sends the frame-ancestors policy on every response. The policy is merged in when the headers
 * are written, so later handlers (e.g. serve-static redirects) that replace Content-Security-Policy
 * cannot drop it.
 */
export function framePolicyMiddleware(req: Request, res: Response, next: NextFunction): void {
    const frameAncestors = getAllowedIframeOrigins()
    applyFramePolicy(res, frameAncestors)
    const writeHead = res.writeHead
    let applied = false
    res.writeHead = function (this: ServerResponse, ...args: any[]) {
        if (!applied) {
            applied = true
            const headersIndex = typeof args[1] === 'string' ? 2 : 1
            if (args.length > headersIndex) {
                setWriteHeadHeaders(this, args[headersIndex])
                args = args.slice(0, headersIndex)
            }
            applyFramePolicy(this, frameAncestors)
        }
        return (writeHead as (...writeHeadArgs: any[]) => ServerResponse).apply(this, args)
    } as typeof res.writeHead
    next()
}
