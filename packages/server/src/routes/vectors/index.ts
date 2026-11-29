import express from 'express'
import vectorsController from '../../controllers/vectors'
import { getMulterStorage } from '../../utils'

const router = express.Router()

// CREATE
router.post(
    ['/upsert/', '/upsert/:id'],
    vectorsController.authorizeUpsertMiddleware,
    getMulterStorage().array('files'),
    vectorsController.getRateLimiterMiddleware,
    vectorsController.upsertVectorMiddleware
)
router.post(
    ['/internal-upsert/', '/internal-upsert/:id'],
    vectorsController.authorizeInternalUpsertMiddleware,
    getMulterStorage().array('files'),
    vectorsController.createInternalUpsert
)

export default router
