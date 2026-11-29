import { Request, Response, NextFunction } from 'express'
import { RateLimiterManager } from '../../utils/rateLimit'
import chatflowsService from '../../services/chatflows'
import logger from '../../utils/logger'
import predictionsServices from '../../services/predictions'
import { InternalFlowiseError } from '../../errors/internalFlowiseError'
import { StatusCodes } from 'http-status-codes'
import { getRunningExpressApp } from '../../utils/getRunningExpressApp'
import { v4 as uuidv4 } from 'uuid'
import { getErrorMessage } from '../../errors/utils'
import { MODE } from '../../Interface'
import { ChatFlow } from '../../database/entities/ChatFlow'

// Send input message and get prediction result (External)
const createPrediction = async (req: Request, res: Response, next: NextFunction) => {
    try {
        if (typeof req.params === 'undefined' || !req.params.id) {
            throw new InternalFlowiseError(
                StatusCodes.PRECONDITION_FAILED,
                `Error: predictionsController.createPrediction - id not provided!`
            )
        }
        if (!req.body) {
            throw new InternalFlowiseError(
                StatusCodes.PRECONDITION_FAILED,
                `Error: predictionsController.createPrediction - body not provided!`
            )
        }
        const chatflow: ChatFlow | undefined = res.locals.chatflow
        if (!chatflow) {
            throw new InternalFlowiseError(StatusCodes.FORBIDDEN, 'This site is not allowed to access this chatbot')
        }
        logger.info(`[server]: Request originated from ${req.headers.origin || 'UNKNOWN ORIGIN'}`)
        const streamable = await chatflowsService.checkIfChatflowIsValidForStreaming(chatflow.id)
        const isStreamingRequested = req.body.streaming === 'true' || req.body.streaming === true
        if (streamable?.isStreaming && isStreamingRequested) {
            const sseStreamer = getRunningExpressApp().sseStreamer

            let chatId = req.body.chatId
            if (!req.body.chatId) {
                chatId = req.body.chatId ?? req.body.overrideConfig?.sessionId ?? uuidv4()
                req.body.chatId = chatId
            }
            try {
                sseStreamer.addExternalClient(chatId, res)
                res.setHeader('Content-Type', 'text/event-stream')
                res.setHeader('Cache-Control', 'no-cache')
                res.setHeader('Connection', 'keep-alive')
                res.setHeader('X-Accel-Buffering', 'no') //nginx config: https://serverfault.com/a/801629
                res.flushHeaders()

                if (process.env.MODE === MODE.QUEUE) {
                    getRunningExpressApp().redisSubscriber.subscribe(chatId)
                }

                const apiResponse = await predictionsServices.buildChatflow(req, chatflow)
                sseStreamer.streamMetadataEvent(apiResponse.chatId, apiResponse)
            } catch (error) {
                if (chatId) {
                    sseStreamer.streamErrorEvent(chatId, getErrorMessage(error))
                }
                next(error)
            } finally {
                sseStreamer.removeClient(chatId)
            }
        } else {
            const apiResponse = await predictionsServices.buildChatflow(req, chatflow)
            return res.json(apiResponse)
        }
    } catch (error) {
        next(error)
    }
}

const getRateLimiterMiddleware = async (req: Request, res: Response, next: NextFunction) => {
    try {
        return RateLimiterManager.getInstance().getRateLimiter()(req, res, next)
    } catch (error) {
        next(error)
    }
}

export default {
    createPrediction,
    getRateLimiterMiddleware
}
