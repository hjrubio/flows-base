import { Request, Response } from 'express'
import { ChatFlow } from '../database/entities/ChatFlow'
import { validateChatflowAPIKey } from './validateKey'

const DEFAULT_UNAUTHORIZED_ORIGIN_ERROR = 'This site is not allowed to access this chatbot'

interface IChatflowOriginValidation {
    isAllowed: boolean
    errorMessage: string
}

const toOrigin = (value: string): string | undefined => {
    try {
        const origin = new URL(value.trim()).origin
        return origin === 'null' ? undefined : origin
    } catch (e) {
        return undefined
    }
}

/**
 * Mark a request as authenticated by the app login or an instance API key
 * @param {Response} res
 */
export const markRequestAuthenticated = (res: Response) => {
    res.locals.isAuthenticated = true
}

/**
 * Whether the auth middleware authenticated this request with the app login or an instance API key
 * @param {Response} res
 */
export const isRequestAuthenticated = (res: Response): boolean => res.locals?.isAuthenticated === true

/**
 * Validate a prediction request against the allowed domains of a chatflow.
 * When an allowlist is configured, the request must carry an Origin that is an entry of the list
 * and the chatflow API key, because the Origin header is chosen by the caller.
 * @param {Request} req
 * @param {ChatFlow} chatflow
 */
export const validateChatflowOrigin = async (req: Request, chatflow: ChatFlow): Promise<IChatflowOriginValidation> => {
    if (!chatflow.chatbotConfig) return { isAllowed: true, errorMessage: DEFAULT_UNAUTHORIZED_ORIGIN_ERROR }

    const parsedConfig = JSON.parse(chatflow.chatbotConfig)
    const errorMessage: string = parsedConfig?.allowedOriginsError || DEFAULT_UNAUTHORIZED_ORIGIN_ERROR
    const configuredOrigins: string[] = Array.isArray(parsedConfig?.allowedOrigins)
        ? parsedConfig.allowedOrigins.filter((entry: unknown) => typeof entry === 'string' && entry.trim() !== '')
        : []
    if (!configuredOrigins.length) return { isAllowed: true, errorMessage }

    const requestOrigin = req.headers.origin
    if (typeof requestOrigin !== 'string' || !configuredOrigins.some((entry) => toOrigin(entry) === requestOrigin)) {
        return { isAllowed: false, errorMessage }
    }

    if (!chatflow.apikeyid) return { isAllowed: false, errorMessage }
    try {
        const isKeyValidated = await validateChatflowAPIKey(req, chatflow)
        return { isAllowed: isKeyValidated, errorMessage }
    } catch (e) {
        return { isAllowed: false, errorMessage }
    }
}
