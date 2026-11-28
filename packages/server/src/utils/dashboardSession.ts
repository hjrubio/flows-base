import { Request, Response } from 'express'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto'

export const DASHBOARD_SESSION_COOKIE = 'flowise_dashboard_session'
const DASHBOARD_SESSION_PATH = '/api/v1'
const DASHBOARD_SESSION_TTL_MS = 12 * 60 * 60 * 1000

const safeCompare = (userInput: string, secret: string): boolean => {
    const userInputHash = createHash('sha256').update(userInput).digest()
    const secretHash = createHash('sha256').update(secret).digest()
    return timingSafeEqual(userInputHash, secretHash)
}

const getCookie = (req: Request, name: string): string | undefined => {
    const header = req.headers.cookie
    if (!header) return undefined
    for (const part of header.split(';')) {
        const separator = part.indexOf('=')
        if (separator === -1) continue
        if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim()
    }
    return undefined
}

export interface DashboardSession {
    isAuthenticated: (req: Request) => boolean
    login: (req: Request, res: Response) => void
    logout: (req: Request, res: Response) => void
}

/**
 * Issues and verifies the HttpOnly session cookie used by the dashboard, so the browser never has to keep the
 * FLOWISE_USERNAME / FLOWISE_PASSWORD pair after login.
 * The signing key is bound to the configured credentials, so changing them invalidates every issued session.
 */
export const createDashboardSession = (username: string, password: string, serverSecret: string): DashboardSession => {
    const signingKey = createHmac('sha256', serverSecret)
        .update('flowise-dashboard-session\0')
        .update(username)
        .update('\0')
        .update(password)
        .digest()
    const revokedTokens = new Map<string, number>()

    const sign = (payload: string) => createHmac('sha256', signingKey).update(payload).digest('base64url')

    const issueToken = () => {
        const expiresAt = Date.now() + DASHBOARD_SESSION_TTL_MS
        const payload = `${expiresAt}.${randomBytes(16).toString('hex')}`
        return { token: `${payload}.${sign(payload)}`, expiresAt }
    }

    const verifyToken = (token: string | undefined): number | undefined => {
        if (!token) return undefined
        const parts = token.split('.')
        if (parts.length !== 3) return undefined
        const [expiresAtStr, nonce, signature] = parts
        const expected = Buffer.from(sign(`${expiresAtStr}.${nonce}`))
        const supplied = Buffer.from(signature)
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return undefined
        const expiresAt = Number(expiresAtStr)
        if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return undefined
        if (revokedTokens.has(token)) return undefined
        return expiresAt
    }

    const cookieOptions = (req: Request) => ({
        httpOnly: true,
        sameSite: 'strict' as const,
        secure: req.secure,
        path: DASHBOARD_SESSION_PATH
    })

    return {
        isAuthenticated: (req: Request) => verifyToken(getCookie(req, DASHBOARD_SESSION_COOKIE)) !== undefined,

        login: (req: Request, res: Response) => {
            const suppliedUsername = req.body?.username
            const suppliedPassword = req.body?.password
            if (typeof suppliedUsername !== 'string' || typeof suppliedPassword !== 'string') {
                res.status(401).json({ error: 'Invalid username or password' })
                return
            }
            const usernameMatches = safeCompare(suppliedUsername, username)
            const passwordMatches = safeCompare(suppliedPassword, password)
            if (!usernameMatches || !passwordMatches) {
                res.status(401).json({ error: 'Invalid username or password' })
                return
            }
            const { token } = issueToken()
            res.cookie(DASHBOARD_SESSION_COOKIE, token, { ...cookieOptions(req), maxAge: DASHBOARD_SESSION_TTL_MS })
            res.setHeader('Cache-Control', 'no-store')
            res.json({ username })
        },

        logout: (req: Request, res: Response) => {
            const token = getCookie(req, DASHBOARD_SESSION_COOKIE)
            const expiresAt = verifyToken(token)
            if (token && expiresAt !== undefined) revokedTokens.set(token, expiresAt)
            const now = Date.now()
            for (const [revoked, revokedExpiresAt] of revokedTokens) {
                if (revokedExpiresAt <= now) revokedTokens.delete(revoked)
            }
            res.clearCookie(DASHBOARD_SESSION_COOKIE, cookieOptions(req))
            res.json({ success: true })
        }
    }
}
