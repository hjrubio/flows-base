export const WHITELIST_URLS = [
    '/api/v1/verify/apikey/',
    '/api/v1/chatflows/apikey/',
    '/api/v1/public-chatflows',
    '/api/v1/public-chatbotConfig',
    '/api/v1/prediction/',
    '/api/v1/vector/upsert/',
    '/api/v1/node-icon/',
    '/api/v1/components-credentials-icon/',
    '/api/v1/chatflows-streaming',
    '/api/v1/chatflows-uploads',
    '/api/v1/openai-assistants-file/download',
    '/api/v1/feedback',
    '/api/v1/get-upload-file',
    '/api/v1/ip',
    '/api/v1/ping',
    '/api/v1/version',
    '/api/v1/attachments',
    '/api/v1/metrics',
    '/api/v1/nvidia-nim'
]

// Matched on exact method and path (trailing slash allowed), unlike the prefix match used for WHITELIST_URLS
export const WHITELIST_METHOD_URLS: { method: string; url: string }[] = [{ method: 'POST', url: '/api/v1/leads' }]

export const isWhitelistedRequest = (method: string, reqPath: string): boolean => {
    if (WHITELIST_URLS.some((url) => reqPath.startsWith(url))) return true
    return WHITELIST_METHOD_URLS.some(
        ({ method: allowedMethod, url }) => method === allowedMethod && (reqPath === url || reqPath === `${url}/`)
    )
}

export const OMIT_QUEUE_JOB_DATA = ['componentNodes', 'appDataSource', 'sseStreamer', 'telemetry', 'cachePool']

export const INPUT_PARAMS_TYPE = [
    'asyncOptions',
    'options',
    'multiOptions',
    'datagrid',
    'string',
    'number',
    'boolean',
    'password',
    'json',
    'code',
    'date',
    'file',
    'folder',
    'tabs'
]
