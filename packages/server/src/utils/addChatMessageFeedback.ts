import { ChatMessageFeedback } from '../database/entities/ChatMessageFeedback'
import { IChatMessageFeedback } from '../Interface'
import { getRunningExpressApp } from '../utils/getRunningExpressApp'

/**
 * Method that add chat message feedback.
 * @param {Partial<IChatMessageFeedback>} chatMessageFeedback
 */

export const utilAddChatMessageFeedback = async (chatMessageFeedback: Partial<IChatMessageFeedback>): Promise<ChatMessageFeedback> => {
    const appServer = getRunningExpressApp()
    const newChatMessageFeedback = new ChatMessageFeedback()
    // Never copy id or createdDate from the request: save() would update an existing row with that id
    const { chatflowid, chatId, messageId, rating, content } = chatMessageFeedback
    Object.assign(newChatMessageFeedback, { chatflowid, chatId, messageId, rating, content })
    const feedback = await appServer.AppDataSource.getRepository(ChatMessageFeedback).create(newChatMessageFeedback)
    return await appServer.AppDataSource.getRepository(ChatMessageFeedback).save(feedback)
}
