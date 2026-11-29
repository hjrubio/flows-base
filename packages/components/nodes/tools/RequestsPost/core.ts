import { Tool } from '@langchain/core/tools'
import fetch, { Response } from 'node-fetch'
import { fetchPublicUrl } from '../../../src/httpSecurity'

export const desc = `Use this when you want to POST to a website.
Input should be a json string with two keys: "url" and "data".
The value of "url" should be a string, and the value of "data" should be a dictionary of 
key-value pairs you want to POST to the url as a JSON body.
Be careful to always use double quotes for strings in the json string
The output will be the text response of the POST request.`

export interface Headers {
    [key: string]: string
}

export interface Body {
    [key: string]: any
}

export interface RequestParameters {
    headers?: Headers
    body?: Body
    url?: string
    description?: string
    maxOutputLength?: number
}

export class RequestsPostTool extends Tool {
    name = 'requests_post'
    url = ''
    description = desc
    maxOutputLength = Infinity
    headers = {}
    body = {}

    constructor(args?: RequestParameters) {
        super()
        this.url = args?.url ?? this.url
        this.headers = args?.headers ?? this.headers
        this.body = args?.body ?? this.body
        this.description = args?.description ?? this.description
        this.maxOutputLength = args?.maxOutputLength ?? this.maxOutputLength
    }

    /** @ignore */
    async _call(input: string) {
        try {
            let res: Response
            if (Object.keys(this.body).length || this.url) {
                const inputUrl = this.url
                const inputBody = Object.keys(this.body).length ? this.body : {}

                if (process.env.DEBUG === 'true') console.info(`Making POST API call to ${inputUrl} with body ${JSON.stringify(inputBody)}`)

                res = await fetch(inputUrl, {
                    method: 'POST',
                    headers: this.headers,
                    body: JSON.stringify(inputBody)
                })
            } else {
                const { url, data } = JSON.parse(input)

                if (process.env.DEBUG === 'true') console.info(`Making POST API call to ${url} with body ${JSON.stringify(data)}`)

                // The URL comes from the model, so the configured headers are not sent to it
                res = await fetchPublicUrl(url, {
                    method: 'POST',
                    body: JSON.stringify(data)
                })
            }

            const text = await res.text()
            return text.slice(0, this.maxOutputLength)
        } catch (error) {
            return `${error}`
        }
    }
}
