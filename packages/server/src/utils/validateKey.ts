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

export const isPlatformLoginEnabled = (): boolean => !!(process.env.FLOWISE_USERNAME && process.env.FLOWISE_PASSWORD)

/**
 * Validate the platform login (FLOWISE_USERNAME / FLOWISE_PASSWORD) sent as Basic auth
 * @param {Request} req
 */
export const validatePlatformLogin = (req: Request): boolean => {
    if (!isPlatformLoginEnabled()) return false

    const authorizationHeader = (req.headers['authorization'] as string) ?? ''
    const match = /^Basic\s+(\S+)$/i.exec(authorizationHeader)
    if (!match) return false

    const decoded = Buffer.from(match[1], 'base64').toString('utf8')
    const separatorIndex = decoded.indexOf(':')
    if (separatorIndex < 0) return false

    const username = decoded.slice(0, separatorIndex)
    const password = decoded.slice(separatorIndex + 1)
    const isUsernameValid = basicAuth.safeCompare(username, process.env.FLOWISE_USERNAME as string)
    const isPasswordValid = basicAuth.safeCompare(password, process.env.FLOWISE_PASSWORD as string)
    return isUsernameValid && isPasswordValid
}
