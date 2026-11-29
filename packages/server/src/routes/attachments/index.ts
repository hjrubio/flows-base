import express from 'express'
import attachmentsController from '../../controllers/attachments'
import { getMulterStorage } from '../../utils'
import { authorizeChatflowAccess } from '../../utils/chatflowAccess'

const router = express.Router()

// CREATE
router.post(
    '/:chatflowId/:chatId',
    authorizeChatflowAccess('chatflowId', 'chatId'),
    getMulterStorage().array('files'),
    attachmentsController.createAttachment
)

export default router
