import { NextFunction, Request, Response } from 'express'
import { StatusCodes } from 'http-status-codes'
import { createHash, timingSafeEqual } from 'crypto'
import { ChatFlow } from '../database/entities/ChatFlow'
import { InternalFlowiseError } from '../errors/internalFlowiseError'
import { getRunningExpressApp } from './getRunningExpressApp'
import { validateAPIKey, validateChatflowAPIKey } from './validateKey'

const DEFAULT_UNAUTHORIZED_ORIGIN_ERROR = 'This site is not allowed to access this chatbot'

/**
 * Check the request Origin against the chatflow's allowed origins.
 * When allowed origins are configured, a missing or unparsable Origin is refused.
 * @param {ChatFlow} chatflow
 * @param {string | undefined} origin
 */
export const checkChatflowOrigin = (chatflow: ChatFlow, origin: string | undefined): { allowed: boolean; error: string } => {
    if (!chatflow.chatbotConfig) return { allowed: true, error: DEFAULT_UNAUTHORIZED_ORIGIN_ERROR }

    let parsedConfig: any
    try {
        parsedConfig = JSON.parse(chatflow.chatbotConfig)
    } catch (e) {
        return { allowed: false, error: DEFAULT_UNAUTHORIZED_ORIGIN_ERROR }
    }

    const error = parsedConfig?.allowedOriginsError || DEFAULT_UNAUTHORIZED_ORIGIN_ERROR
    const allowedOrigins = parsedConfig?.allowedOrigins
    // An empty first entry means the user set a value and then removed it.
    const isValidAllowedOrigins = Array.isArray(allowedOrigins) && allowedOrigins.length && allowedOrigins[0] !== ''
    if (!isValidAllowedOrigins) return { allowed: true, error }
    if (!origin) return { allowed: false, error }

    let originHost: string
    try {
        originHost = new URL(origin).host
    } catch (e) {
        return { allowed: false, error }
    }

    const allowed = allowedOrigins.some((domain: string) => {
        try {
            return new URL(domain).host === originHost
        } catch (e) {
            return false
        }
    })
    return { allowed, error }
}

const safeEqual = (a: string, b: string): boolean => {
    const hashA = createHash('sha256').update(a).digest()
    const hashB = createHash('sha256').update(b).digest()
    return timingSafeEqual(hashA, hashB)
}

const hasValidBasicAuth = (req: Request, username: string, password: string): boolean => {
    const authorizationHeader = req.headers.authorization ?? ''
    const [scheme, encoded] = authorizationHeader.split(' ')
    if (!scheme || scheme.toLowerCase() !== 'basic' || !encoded) return false
    const decoded = Buffer.from(encoded, 'base64').toString('utf8')
    const separatorIndex = decoded.indexOf(':')
    if (separatorIndex === -1) return false
    const suppliedUsername = decoded.slice(0, separatorIndex)
    const suppliedPassword = decoded.slice(separatorIndex + 1)
    const usernameMatches = safeEqual(suppliedUsername, username)
    const passwordMatches = safeEqual(suppliedPassword, password)
    return usernameMatches && passwordMatches
}

/**
 * Whether the request carries credentials that the server accepts for its non-public API:
 * an API key, or basic auth from the Flowise UI when FLOWISE_USERNAME/FLOWISE_PASSWORD are set.
 * @param {Request} req
 */
export const hasAppCredentials = async (req: Request): Promise<boolean> => {
    const username = process.env.FLOWISE_USERNAME
    const password = process.env.FLOWISE_PASSWORD
    if (req.headers['x-request-from'] === 'internal' && username && password && hasValidBasicAuth(req, username, password)) {
        return true
    }
    return validateAPIKey(req)
}

/**
 * Whether a value can be used as a storage path segment without leaving its parent folder.
 * @param {string} value
 */
export const isSafeStoragePathSegment = (value: unknown): boolean => {
    if (value === undefined || value === null) return false
    return !String(value).split(/[\\/]/).includes('..')
}

const isStreamingRequested = (req: Request) => req.body?.streaming === 'true' || req.body?.streaming === true

/**
 * Authorize a public request against a chatflow before any upload is read or stored.
 * The authorized chatflow is bound to res.locals.chatflow, and handlers must act on it
 * instead of looking the chatflow up again from the request.
 * @param {string} chatflowIdParam route param holding the chatflow id
 * @param {string} chatIdParam optional route param holding a chat id used in storage paths
 */
export const authorizeChatflowAccess =
    (chatflowIdParam: string, chatIdParam?: string) => async (req: Request, res: Response, next: NextFunction) => {
        try {
            const chatflowId = req.params[chatflowIdParam]
            if (!chatflowId) {
                throw new InternalFlowiseError(StatusCodes.PRECONDITION_FAILED, `Error: chatflow id not provided!`)
            }

            if (chatIdParam) {
                const chatId = req.params[chatIdParam]
                if (!chatId) {
                    throw new InternalFlowiseError(StatusCodes.PRECONDITION_FAILED, `Error: chatId not provided!`)
                }
                if (!isSafeStoragePathSegment(chatId)) {
                    throw new InternalFlowiseError(StatusCodes.BAD_REQUEST, `Error: invalid chatId!`)
                }
                res.locals.chatId = chatId
            }

            const chatflow = await getRunningExpressApp().AppDataSource.getRepository(ChatFlow).findOneBy({ id: chatflowId })
            if (!chatflow) {
                throw new InternalFlowiseError(StatusCodes.NOT_FOUND, `Chatflow ${chatflowId} not found`)
            }

            if (!(await hasAppCredentials(req))) {
                if (!(await validateChatflowAPIKey(req, chatflow))) {
                    throw new InternalFlowiseError(StatusCodes.UNAUTHORIZED, `Unauthorized`)
                }
                const { allowed, error } = checkChatflowOrigin(chatflow, req.headers.origin)
                if (!allowed) {
                    throw new InternalFlowiseError(StatusCodes.FORBIDDEN, error)
                }
            }

            res.locals.chatflow = chatflow
            next()
        } catch (error) {
            if (error instanceof InternalFlowiseError && isStreamingRequested(req)) {
                return res.status(error.statusCode).send(error.message)
            }
            next(error)
        }
    }
