import express from 'express'
import vectorsController from '../../controllers/vectors'
import { getMulterStorage } from '../../utils'

const router = express.Router()

// CREATE
router.post(
    ['/upsert/', '/upsert/:id'],
    vectorsController.getRateLimiterMiddleware,
    vectorsController.authorizeUpsert,
    getMulterStorage().array('files'),
    vectorsController.upsertVectorMiddleware
)
router.post(
    ['/internal-upsert/', '/internal-upsert/:id'],
    vectorsController.authorizeInternalUpsert,
    getMulterStorage().array('files'),
    vectorsController.createInternalUpsert
)

export default router
