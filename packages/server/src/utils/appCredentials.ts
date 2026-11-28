import { randomBytes } from 'crypto'
import fs from 'fs'
import path from 'path'
import { getUserHome } from '.'

export interface IAppCredentials {
    username: string
    password: string
    /** Path of the generated credentials file, set only when the credentials were not provided by the environment */
    generatedPath?: string
}

const GENERATED_USERNAME = 'admin'

export const getGeneratedAppCredentialsPath = (): string => {
    return process.env.SECRETKEY_PATH
        ? path.join(process.env.SECRETKEY_PATH, 'app-credentials.json')
        : path.join(getUserHome(), '.flowise', 'app-credentials.json')
}

const readGeneratedAppCredentials = async (filePath: string): Promise<IAppCredentials> => {
    const parsed = JSON.parse(await fs.promises.readFile(filePath, 'utf8'))
    if (!parsed || typeof parsed.username !== 'string' || !parsed.username || typeof parsed.password !== 'string' || !parsed.password) {
        throw new Error(`Invalid app credentials file at ${filePath}. Delete it to generate new credentials.`)
    }
    return { username: parsed.username, password: parsed.password, generatedPath: filePath }
}

/**
 * Returns the credentials that protect the UI and the internal API.
 * Uses FLOWISE_USERNAME and FLOWISE_PASSWORD when both are set; otherwise loads, or creates on first start,
 * a random username/password pair in a file readable only by the server's user, so the API is never left open.
 * @returns {Promise<IAppCredentials>}
 */
export const getAppCredentials = async (): Promise<IAppCredentials> => {
    if (process.env.FLOWISE_USERNAME && process.env.FLOWISE_PASSWORD) {
        return { username: process.env.FLOWISE_USERNAME, password: process.env.FLOWISE_PASSWORD }
    }

    const filePath = getGeneratedAppCredentialsPath()
    try {
        return await readGeneratedAppCredentials(filePath)
    } catch (error: any) {
        if (error.code !== 'ENOENT') throw error
    }

    const credentials = { username: GENERATED_USERNAME, password: randomBytes(24).toString('base64url') }
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true })
    try {
        await fs.promises.writeFile(filePath, JSON.stringify(credentials), { mode: 0o600, flag: 'wx' })
    } catch (error: any) {
        if (error.code !== 'EEXIST') throw error
    }
    return await readGeneratedAppCredentials(filePath)
}
