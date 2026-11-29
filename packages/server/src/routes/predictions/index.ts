import express from 'express'
import predictionsController from '../../controllers/predictions'
import { getMulterStorage } from '../../utils'
import { authorizeChatflowAccess } from '../../utils/chatflowAccess'

const router = express.Router()

// CREATE
router.post(
    ['/', '/:id'],
    authorizeChatflowAccess('id'),
    getMulterStorage().array('files'),
    predictionsController.getRateLimiterMiddleware,
    predictionsController.createPrediction
)

export default router
