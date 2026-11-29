import { Request, Response, NextFunction } from 'express'
import vectorsService from '../../services/vectors'
import { RateLimiterManager } from '../../utils/rateLimit'
import { getAuthorizedUpsertChatflow } from '../../utils/upsertVector'

const getRateLimiterMiddleware = async (req: Request, res: Response, next: NextFunction) => {
    try {
        return RateLimiterManager.getInstance().getRateLimiter()(req, res, next)
    } catch (error) {
        next(error)
    }
}

const authorizeUpsert = (isInternal: boolean) => async (req: Request, res: Response, next: NextFunction) => {
    try {
        res.locals.upsertChatflow = await getAuthorizedUpsertChatflow(req, isInternal)
        next()
    } catch (error) {
        next(error)
    }
}

const authorizeUpsertMiddleware = authorizeUpsert(false)
const authorizeInternalUpsertMiddleware = authorizeUpsert(true)

const upsertVectorMiddleware = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const apiResponse = await vectorsService.upsertVectorMiddleware(req, res.locals.upsertChatflow)
        return res.json(apiResponse)
    } catch (error) {
        next(error)
    }
}

const createInternalUpsert = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const isInternal = true
        const apiResponse = await vectorsService.upsertVectorMiddleware(req, res.locals.upsertChatflow, isInternal)
        return res.json(apiResponse)
    } catch (error) {
        next(error)
    }
}

export default {
    authorizeUpsertMiddleware,
    authorizeInternalUpsertMiddleware,
    upsertVectorMiddleware,
    createInternalUpsert,
    getRateLimiterMiddleware
}
