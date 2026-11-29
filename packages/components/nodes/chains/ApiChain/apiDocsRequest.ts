import fetch, { RequestInit, Response } from 'node-fetch'

const MAX_REDIRECTS = 5
const REDIRECT_STATUSES = [301, 302, 303, 307, 308]
const URL_IN_TEXT = /https?:\/\/[^\s"'`<>()[\]{}\\]+/gi

/**
 * Origins (scheme, host and port) of every absolute http(s) URL written in the API documentation.
 * The model may only direct requests, and the node headers, to these origins.
 */
export const getApiDocsOrigins = (apiDocs: string): Set<string> => {
    const origins = new Set<string>()
    for (const match of (apiDocs ?? '').matchAll(URL_IN_TEXT)) {
        try {
            origins.add(new URL(match[0].replace(/[.,;:!?]+$/, '')).origin)
        } catch {
            // not a parseable URL, so it cannot contribute an origin
        }
    }
    return origins
}

const toAllowedUrl = (rawUrl: unknown, allowedOrigins: Set<string>): URL => {
    if (typeof rawUrl !== 'string') throw new Error('API url must be a string')
    let url: URL
    try {
        url = new URL(rawUrl.trim())
    } catch {
        throw new Error(`Invalid API url: ${rawUrl}`)
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error(`API url must use http or https: ${url.protocol}`)
    }
    if (url.username || url.password) {
        throw new Error('API url must not contain credentials')
    }
    if (!allowedOrigins.has(url.origin)) {
        throw new Error(`API url origin ${url.origin} is not listed in the API Documentation`)
    }
    return url
}

/**
 * Requests a model-generated URL only if its origin appears in the API documentation.
 * Redirects are followed manually and each target must also be an allowed origin.
 */
export const fetchFromApiDocs = async (rawUrl: unknown, apiDocs: string, init: RequestInit = {}): Promise<Response> => {
    const allowedOrigins = getApiDocsOrigins(apiDocs)
    let url = toAllowedUrl(rawUrl, allowedOrigins)
    let method = (init.method ?? 'GET').toUpperCase()
    let body = init.body

    for (let redirects = 0; ; redirects++) {
        const res = await fetch(url.href, { ...init, method, body, redirect: 'manual' })
        const location = res.headers.get('location')
        if (!REDIRECT_STATUSES.includes(res.status) || !location) return res

        res.body?.resume()
        if (redirects >= MAX_REDIRECTS) throw new Error(`Too many redirects from API url ${url.origin}`)
        url = toAllowedUrl(new URL(location, url).href, allowedOrigins)
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
            method = 'GET'
            body = undefined
        }
    }
}
