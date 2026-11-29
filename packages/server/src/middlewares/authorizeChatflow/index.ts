import { NextFunction, Request, Response } from 'express'
import { StatusCodes } from 'http-status-codes'
import { ChatFlow } from '../../database/entities/ChatFlow'
import { getRunningExpressApp } from '../../utils/getRunningExpressApp'
import { validateChatflowAPIKey } from '../../utils/validateKey'
import { getErrorMessage } from '../../errors/utils'
import { InternalFlowiseError } from '../../errors/internalFlowiseError'

const sendError = (res: Response, statusCode: number, message: string) =>
    res.status(statusCode).json({ statusCode, success: false, message })

/**
 * Load the chatflow named by req.params.id and reject the request unless the caller may execute it.
 * Must run before any upload middleware so nothing is written for a rejected request.
 * The authorized chatflow is stored in res.locals.chatflow; handlers must execute that object
 * rather than reading the chatflow again.
 */
export const authorizeChatflowExecution = async (req: Request, res: Response, next: NextFunction) => {
    // Responses are sent directly because the error handler stays silent for streaming requests
    try {
        const chatflowid = req.params.id
        if (!chatflowid) {
            return sendError(res, StatusCodes.PRECONDITION_FAILED, 'Error: chatflow id not provided!')
        }

        const chatflow = await getRunningExpressApp().AppDataSource.getRepository(ChatFlow).findOneBy({ id: chatflowid })
        if (!chatflow) {
            return sendError(res, StatusCodes.NOT_FOUND, `Chatflow ${chatflowid} not found`)
        }

        if (!(await validateChatflowAPIKey(req, chatflow))) {
            return sendError(res, StatusCodes.UNAUTHORIZED, 'Unauthorized')
        }

        res.locals.chatflow = chatflow
        next()
    } catch (error) {
        return sendError(res, StatusCodes.INTERNAL_SERVER_ERROR, getErrorMessage(error))
    }
}

export const getAuthorizedChatflow = (res: Response): ChatFlow => {
    const chatflow = res.locals.chatflow as ChatFlow | undefined
    if (!chatflow) throw new InternalFlowiseError(StatusCodes.UNAUTHORIZED, 'Unauthorized')
    return chatflow
}
