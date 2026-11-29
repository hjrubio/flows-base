import { Request, Response, NextFunction } from 'express'
import vectorsService from '../../services/vectors'
import { RateLimiterManager } from '../../utils/rateLimit'

const getRateLimiterMiddleware = async (req: Request, res: Response, next: NextFunction) => {
    try {
        return RateLimiterManager.getInstance().getRateLimiter()(req, res, next)
    } catch (error) {
        next(error)
    }
}

// Runs before multer so that nothing from an unauthorized request is written to storage
const authorizeUpsertMiddleware = (isInternal: boolean) => async (req: Request, res: Response, next: NextFunction) => {
    try {
        res.locals.upsertChatflow = await vectorsService.authorizeUpsert(req, isInternal)
        next()
    } catch (error) {
        next(error)
    }
}

const authorizeUpsert = authorizeUpsertMiddleware(false)

const authorizeInternalUpsert = authorizeUpsertMiddleware(true)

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
    authorizeUpsert,
    authorizeInternalUpsert,
    upsertVectorMiddleware,
    createInternalUpsert,
    getRateLimiterMiddleware
}
