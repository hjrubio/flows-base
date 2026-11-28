import { Request } from 'express'
import basicAuth from 'express-basic-auth'
import { ChatFlow } from '../database/entities/ChatFlow'
import { compareKeys } from './apiKey'
import apikeyService from '../services/apikey'

/**
 * Validate Chatflow API Key
 * @param {Request} req
 * @param {ChatFlow} chatflow
 */
export const validateChatflowAPIKey = async (req: Request, chatflow: ChatFlow) => {
    const chatFlowApiKeyId = chatflow?.apikeyid
    if (!chatFlowApiKeyId) return true

    const authorizationHeader = (req.headers['Authorization'] as string) ?? (req.headers['authorization'] as string) ?? ''
    if (chatFlowApiKeyId && !authorizationHeader) return false

    const suppliedKey = authorizationHeader.split(`Bearer `).pop()
    if (suppliedKey) {
        const keys = await apikeyService.getAllApiKeys()
        const apiSecret = keys.find((key: any) => key.id === chatFlowApiKeyId)?.apiSecret
        if (!compareKeys(apiSecret, suppliedKey)) return false
        return true
    }
    return false
}

/**
 * Validate API Key
 * @param {Request} req
 */
export const validateAPIKey = async (req: Request) => {
    const authorizationHeader = (req.headers['Authorization'] as string) ?? (req.headers['authorization'] as string) ?? ''
    if (!authorizationHeader) return false

    const suppliedKey = authorizationHeader.split(`Bearer `).pop()
    if (suppliedKey) {
        const keys = await apikeyService.getAllApiKeys()
        const apiSecret = keys.find((key: any) => key.apiKey === suppliedKey)?.apiSecret
        if (!apiSecret) return false
        if (!compareKeys(apiSecret, suppliedKey)) return false
        return true
    }
    return false
}

const validateBasicAuthCredentials = (req: Request): boolean => {
    const username = process.env.FLOWISE_USERNAME
    const password = process.env.FLOWISE_PASSWORD
    if (!username || !password) return false

    const authorizationHeader = (req.headers['authorization'] as string) ?? ''
    const match = /^Basic\s+(\S+)\s*$/i.exec(authorizationHeader)
    if (!match) return false

    const decoded = Buffer.from(match[1], 'base64').toString('utf8')
    const separator = decoded.indexOf(':')
    if (separator < 0) return false

    // Evaluate both comparisons so the response time does not reveal which one failed
    const usernameMatches = basicAuth.safeCompare(decoded.slice(0, separator), username)
    const passwordMatches = basicAuth.safeCompare(decoded.slice(separator + 1), password)
    return usernameMatches && passwordMatches
}

/**
 * Validate that the request carries admin credentials: the configured basic auth
 * credentials, or a valid API key. The x-request-from header is not a credential.
 * Use this on routes whose path is whitelisted but whose method must stay private.
 * @param {Request} req
 */
export const validateAdminRequest = async (req: Request): Promise<boolean> => {
    if (validateBasicAuthCredentials(req)) return true
    return await validateAPIKey(req)
}
