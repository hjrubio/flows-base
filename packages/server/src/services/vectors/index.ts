import { Request } from 'express'
import { StatusCodes } from 'http-status-codes'
import { authorizeUpsertVector, upsertVector } from '../../utils/upsertVector'
import { InternalFlowiseError } from '../../errors/internalFlowiseError'
import { getErrorMessage } from '../../errors/utils'
import { ChatFlow } from '../../database/entities/ChatFlow'

const authorizeUpsert = async (req: Request, isInternal: boolean = false): Promise<ChatFlow> => {
    return await authorizeUpsertVector(req, isInternal)
}

const upsertVectorMiddleware = async (req: Request, chatflow: ChatFlow, isInternal: boolean = false) => {
    try {
        return await upsertVector(req, chatflow, isInternal)
    } catch (error) {
        if (error instanceof InternalFlowiseError && error.statusCode === StatusCodes.UNAUTHORIZED) {
            throw error
        }
        throw new InternalFlowiseError(StatusCodes.INTERNAL_SERVER_ERROR, `Error: vectorsService.upsertVector - ${getErrorMessage(error)}`)
    }
}

export default {
    authorizeUpsert,
    upsertVectorMiddleware
}
