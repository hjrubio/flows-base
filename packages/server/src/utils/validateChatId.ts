import { StatusCodes } from 'http-status-codes'
import { InternalFlowiseError } from '../errors/internalFlowiseError'

/**
 * Chat ids (and chatflow ids) are used as directory names in file storage,
 * so they must never contain path separators, control characters or be a dot segment.
 */
export const isValidStorageId = (id: unknown): id is string => {
    if (typeof id !== 'string' || !id) return false
    // eslint-disable-next-line no-control-regex
    if (/[\\/\x00-\x1f\x7f]/.test(id)) return false
    if (/^\.+$/.test(id)) return false
    return true
}

/**
 * Validate a chatId coming from a request (chatId or overrideConfig.sessionId) and return it as a string
 * @param {unknown} chatId
 */
export const validateChatId = (chatId: unknown): string => {
    const normalized = typeof chatId === 'number' && Number.isFinite(chatId) ? String(chatId) : chatId
    if (!isValidStorageId(normalized)) {
        throw new InternalFlowiseError(StatusCodes.BAD_REQUEST, `Invalid chatId`)
    }
    return normalized
}
