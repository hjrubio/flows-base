import { StatusCodes } from 'http-status-codes'
import { ChatMessageRatingType, IChatMessageFeedback } from '../Interface'
import { getRunningExpressApp } from '../utils/getRunningExpressApp'
import { ChatMessageFeedback } from '../database/entities/ChatMessageFeedback'
import { ChatFlow } from '../database/entities/ChatFlow'
import { InternalFlowiseError } from '../errors/internalFlowiseError'
import lunary from 'lunary'

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0

const getUpdatableFields = (chatMessageFeedback: Partial<IChatMessageFeedback>): Partial<IChatMessageFeedback> => {
    const fields: Partial<IChatMessageFeedback> = {}
    if (chatMessageFeedback.rating !== undefined) {
        if (!Object.values(ChatMessageRatingType).includes(chatMessageFeedback.rating)) {
            throw new InternalFlowiseError(StatusCodes.BAD_REQUEST, 'Invalid feedback rating')
        }
        fields.rating = chatMessageFeedback.rating
    }
    if (chatMessageFeedback.content !== undefined) {
        if (chatMessageFeedback.content !== null && typeof chatMessageFeedback.content !== 'string') {
            throw new InternalFlowiseError(StatusCodes.BAD_REQUEST, 'Invalid feedback content')
        }
        fields.content = chatMessageFeedback.content
    }
    return fields
}

/**
 * Method that updates chat message feedback.
 * Callers without admin credentials must supply the chatId and messageId of the feedback row;
 * the update is applied only to the row matching all three identifiers.
 * @param {string} id
 * @param {Partial<IChatMessageFeedback>} chatMessageFeedback
 * @param {boolean} isAdmin
 */
export const utilUpdateChatMessageFeedback = async (id: string, chatMessageFeedback: Partial<IChatMessageFeedback>, isAdmin = false) => {
    const appServer = getRunningExpressApp()
    const feedbackRepository = appServer.AppDataSource.getRepository(ChatMessageFeedback)

    if (!isNonEmptyString(id)) {
        throw new InternalFlowiseError(StatusCodes.PRECONDITION_FAILED, 'Feedback id not provided')
    }
    if (chatMessageFeedback.id !== undefined && chatMessageFeedback.id !== id) {
        throw new InternalFlowiseError(StatusCodes.FORBIDDEN, 'Feedback id does not match')
    }

    const where: Pick<ChatMessageFeedback, 'id'> & Partial<Pick<ChatMessageFeedback, 'chatId' | 'messageId'>> = { id }
    if (!isAdmin) {
        const { chatId, messageId } = chatMessageFeedback
        if (!isNonEmptyString(chatId) || !isNonEmptyString(messageId)) {
            throw new InternalFlowiseError(StatusCodes.FORBIDDEN, 'chatId and messageId of the feedback are required')
        }
        where.chatId = chatId
        where.messageId = messageId
    }

    const fields = getUpdatableFields(chatMessageFeedback)
    if (Object.keys(fields).length === 0) {
        throw new InternalFlowiseError(StatusCodes.BAD_REQUEST, 'Nothing to update')
    }

    const result = await feedbackRepository.update(where, fields)
    if (!result.affected) {
        throw new InternalFlowiseError(
            isAdmin ? StatusCodes.NOT_FOUND : StatusCodes.FORBIDDEN,
            isAdmin ? `Feedback ${id} not found` : 'Feedback does not match the supplied chatId and messageId'
        )
    }

    const updatedFeedback = await feedbackRepository.findOne({ where })

    const chatflow = await appServer.AppDataSource.getRepository(ChatFlow).findOne({ where: { id: updatedFeedback?.chatflowid } })
    const analytic = JSON.parse(chatflow?.analytic ?? '{}')

    if (analytic?.lunary?.status === true && updatedFeedback?.rating) {
        lunary.trackFeedback(updatedFeedback.messageId, {
            comment: updatedFeedback?.content,
            thumb: updatedFeedback?.rating === 'THUMBS_UP' ? 'up' : 'down'
        })
    }

    return { status: 'OK' }
}
