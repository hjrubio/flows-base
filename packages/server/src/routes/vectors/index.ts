import express from 'express'
import vectorsController from '../../controllers/vectors'
import { getMulterStorage } from '../../utils'
import { authorizeChatflowAccess } from '../../utils/chatflowAccess'

const router = express.Router()

// CREATE
router.post(
    ['/upsert/', '/upsert/:id'],
    authorizeChatflowAccess('id'),
    getMulterStorage().array('files'),
    vectorsController.getRateLimiterMiddleware,
    vectorsController.upsertVectorMiddleware
)
router.post(['/internal-upsert/', '/internal-upsert/:id'], getMulterStorage().array('files'), vectorsController.createInternalUpsert)

export default router
