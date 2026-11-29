import { Request } from 'express'
import basicAuth from 'express-basic-auth'
import { ChatFlow } from '../database/entities/ChatFlow'
import { compareKeys } from './apiKey'
import apikeyService from '../services/apikey'

const getAuthorizationHeader = (req: Request): string =>
    (req.headers['Authorization'] as string) ?? (req.headers['authorization'] as string) ?? ''

/**
 * Validate the admin username and password (FLOWISE_USERNAME / FLOWISE_PASSWORD) sent as HTTP Basic auth
 * @param {Request} req
 */
export const validateAdminCredentials = (req: Request): boolean => {
    const username = process.env.FLOWISE_USERNAME
    const password = process.env.FLOWISE_PASSWORD
    if (!username || !password) return false

    const match = /^basic +([A-Za-z0-9._~+/-]+=*) *$/i.exec(getAuthorizationHeader(req))
    if (!match) return false

    const decoded = Buffer.from(match[1], 'base64').toString()
    const separatorIndex = decoded.indexOf(':')
    if (separatorIndex === -1) return false

    const usernameMatches = basicAuth.safeCompare(decoded.slice(0, separatorIndex), username)
    const passwordMatches = basicAuth.safeCompare(decoded.slice(separatorIndex + 1), password)
    return usernameMatches && passwordMatches
}

/**
 * Validate that the request may execute the given chatflow.
 * A chatflow bound to an API key requires that key. Otherwise the chatflow must be public,
 * or the request must carry the admin credentials or a valid API key.
 * @param {Request} req
 * @param {ChatFlow} chatflow
 */
export const validateChatflowAPIKey = async (req: Request, chatflow: ChatFlow) => {
    if (!chatflow) return false

    const chatFlowApiKeyId = chatflow.apikeyid
    if (!chatFlowApiKeyId) {
        if (chatflow.isPublic === true) return true
        if (validateAdminCredentials(req)) return true
        return await validateAPIKey(req)
    }

    const authorizationHeader = getAuthorizationHeader(req)
    if (!authorizationHeader) return false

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
    const authorizationHeader = getAuthorizationHeader(req)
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
