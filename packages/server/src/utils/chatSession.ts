import { Request } from 'express'
import { createHmac, timingSafeEqual } from 'crypto'
import { StatusCodes } from 'http-status-codes'
import { v4 as uuidv4 } from 'uuid'
import { ICommonObject } from 'flowise-components'
import { IncomingInput } from '../Interface'
import { InternalFlowiseError } from '../errors/internalFlowiseError'
import { getEncryptionKey } from '.'

let sessionTokenKey: Promise<Buffer> | undefined

const getSessionTokenKey = (): Promise<Buffer> => {
    if (!sessionTokenKey) {
        sessionTokenKey = getEncryptionKey()
            .then((encryptionKey) => createHmac('sha256', encryptionKey).update('flowise-chat-session-token').digest())
            .catch((error) => {
                sessionTokenKey = undefined
                throw error
            })
    }
    return sessionTokenKey
}

/**
 * Secret that lets an external caller continue the chat it was issued for.
 * Bound to both the chatflow and the chat id.
 */
export const createChatSessionToken = async (chatflowid: string, chatId: string): Promise<string> => {
    const key = await getSessionTokenKey()
    return createHmac('sha256', key)
        .update(JSON.stringify([chatflowid, chatId]))
        .digest('base64url')
}

const isValidChatSessionToken = async (chatflowid: string, chatId: string, token: unknown): Promise<boolean> => {
    if (typeof token !== 'string' || !token) return false
    const expected = Buffer.from(await createChatSessionToken(chatflowid, chatId))
    const supplied = Buffer.from(token)
    return expected.length === supplied.length && timingSafeEqual(expected, supplied)
}

const resolvedChatIds = new WeakMap<Request, Promise<string>>()

/**
 * Chat ids an external caller names in a prediction body. Multipart bodies are
 * copied wholesale into overrideConfig, so a top-level sessionId counts too.
 */
const getRequestedChatIds = (body: ICommonObject): string[] => {
    const candidates = [body.chatId, body.sessionId, body.overrideConfig?.sessionId, body.overrideConfig?.chatId]
    const requested: string[] = []
    for (const candidate of candidates) {
        if (candidate === undefined || candidate === null || candidate === '') continue
        if (typeof candidate !== 'string') {
            throw new InternalFlowiseError(StatusCodes.BAD_REQUEST, 'chatId and sessionId must be strings')
        }
        requested.push(candidate)
    }
    return requested
}

/**
 * Decide, once per external request, which chat the caller may read and extend.
 * A caller-named chat id or session id is honored only with the sessionToken
 * issued for it. Without a token the caller gets a new chat. The result is
 * memoized on the request so every consumer (SSE client, abort controller,
 * memory, stored messages) acts on the same chat.
 */
export const resolveExternalChatId = (req: Request, chatflowid: string): Promise<string> => {
    let resolved = resolvedChatIds.get(req)
    if (!resolved) {
        resolved = (async () => {
            const body: ICommonObject = req.body || {}
            const requested = getRequestedChatIds(body)
            const sessionToken = body.sessionToken
            if (!requested.length || sessionToken === undefined || sessionToken === null || sessionToken === '') {
                return uuidv4()
            }
            const chatId = requested[0]
            if (requested.some((id) => id !== chatId) || !(await isValidChatSessionToken(chatflowid, chatId, sessionToken))) {
                throw new InternalFlowiseError(StatusCodes.FORBIDDEN, 'Invalid session token for the requested chat')
            }
            return chatId
        })()
        resolvedChatIds.set(req, resolved)
    }
    return resolved
}

const pinChatIdentifiers = (input: ICommonObject, chatId: string): ICommonObject => {
    const pinned: ICommonObject = { ...input }
    if (pinned.chatId !== undefined) pinned.chatId = chatId
    if (pinned.sessionId !== undefined) pinned.sessionId = chatId
    delete pinned.sessionToken
    return pinned
}

/**
 * Pin every caller-supplied chat or session identifier of an external
 * prediction to the chat id that was authorized for it, and drop the token.
 */
export const bindExternalChatId = (incomingInput: IncomingInput, chatId: string): IncomingInput => {
    const bound = pinChatIdentifiers(incomingInput, chatId) as IncomingInput
    if (bound.overrideConfig && typeof bound.overrideConfig === 'object') {
        bound.overrideConfig = pinChatIdentifiers(bound.overrideConfig, chatId)
    }
    return bound
}
