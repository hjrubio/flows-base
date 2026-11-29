import express from 'express'
import predictionsController from '../../controllers/predictions'
import { authorizeChatflowExecution } from '../../middlewares/authorizeChatflow'
import { getMulterStorage } from '../../utils'

const router = express.Router()

// CREATE
router.post(
    ['/', '/:id'],
    authorizeChatflowExecution,
    getMulterStorage().array('files'),
    predictionsController.getRateLimiterMiddleware,
    predictionsController.createPrediction
)

export default router
