import { Request, Response, NextFunction } from 'express'
import { StatusCodes } from 'http-status-codes'
import { utilBuildChatflow } from '../../utils/buildChatflow'
import { getRunningExpressApp } from '../../utils/getRunningExpressApp'
import { getErrorMessage } from '../../errors/utils'
import { InternalFlowiseError } from '../../errors/internalFlowiseError'
import { ChatFlow } from '../../database/entities/ChatFlow'
import { MODE } from '../../Interface'
import { isRequestAuthenticated, validateChatflowOrigin } from '../../utils/validateChatflowOrigin'

// Send input message and get prediction result (Internal)
const createInternalPrediction = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const chatflow = await getRunningExpressApp().AppDataSource.getRepository(ChatFlow).findOneBy({
            id: req.params.id
        })
        if (!chatflow) {
            throw new InternalFlowiseError(StatusCodes.NOT_FOUND, `Chatflow ${req.params.id} not found`)
        }
        const isStreamingRequested = req.body.streaming || req.body.streaming === 'true'

        // Without the app login, any caller can send x-request-from: internal, so the allowed domains still apply
        if (!isRequestAuthenticated(res)) {
            const { isAllowed, errorMessage } = await validateChatflowOrigin(req, chatflow)
            if (!isAllowed) {
                if (isStreamingRequested) {
                    return res.status(StatusCodes.FORBIDDEN).send(errorMessage)
                }
                throw new InternalFlowiseError(StatusCodes.FORBIDDEN, errorMessage)
            }
        }

        if (isStreamingRequested) {
            createAndStreamInternalPrediction(req, res, next, chatflow)
            return
        } else {
            const apiResponse = await utilBuildChatflow(req, true, chatflow)
            if (apiResponse) return res.json(apiResponse)
        }
    } catch (error) {
        next(error)
    }
}

// Send input message and stream prediction result using SSE (Internal)
const createAndStreamInternalPrediction = async (req: Request, res: Response, next: NextFunction, chatflow: ChatFlow) => {
    const chatId = req.body.chatId
    const sseStreamer = getRunningExpressApp().sseStreamer

    try {
        sseStreamer.addClient(chatId, res)
        res.setHeader('Content-Type', 'text/event-stream')
        res.setHeader('Cache-Control', 'no-cache')
        res.setHeader('Connection', 'keep-alive')
        res.setHeader('X-Accel-Buffering', 'no') //nginx config: https://serverfault.com/a/801629
        res.flushHeaders()

        if (process.env.MODE === MODE.QUEUE) {
            getRunningExpressApp().redisSubscriber.subscribe(chatId)
        }

        const apiResponse = await utilBuildChatflow(req, true, chatflow)
        sseStreamer.streamMetadataEvent(apiResponse.chatId, apiResponse)
    } catch (error) {
        if (chatId) {
            sseStreamer.streamErrorEvent(chatId, getErrorMessage(error))
        }
        next(error)
    } finally {
        sseStreamer.removeClient(chatId)
    }
}
export default {
    createInternalPrediction
}
