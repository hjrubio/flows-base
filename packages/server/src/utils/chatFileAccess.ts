import { isSafeStoragePathSegment, isValidUUID } from 'flowise-components'
import { StatusCodes } from 'http-status-codes'
import { ChatFlow } from '../database/entities/ChatFlow'
import { InternalFlowiseError } from '../errors/internalFlowiseError'
import { getRunningExpressApp } from './getRunningExpressApp'

/**
 * Chat file downloads are reachable without a session (the chat UI loads them through <img> tags),
 * so the request may only name a file inside the storage folder of a chat that belongs to an existing chatflow.
 */
export const resolveChatFileRequest = async (
    chatflowId: unknown,
    chatId: unknown,
    fileName: unknown
): Promise<{ chatflowId: string; chatId: string; fileName: string }> => {
    if (!isValidUUID(chatflowId) || !isSafeStoragePathSegment(chatId) || typeof fileName !== 'string' || !fileName) {
        throw new InternalFlowiseError(StatusCodes.BAD_REQUEST, `Invalid file path`)
    }
    const appServer = getRunningExpressApp()
    const chatflow = await appServer.AppDataSource.getRepository(ChatFlow).findOneBy({ id: chatflowId })
    if (!chatflow) {
        throw new InternalFlowiseError(StatusCodes.NOT_FOUND, `Chatflow ${chatflowId} not found`)
    }
    return { chatflowId: chatflow.id, chatId, fileName }
}
