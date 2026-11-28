// Marker scripts only touch the parent page. They do not contact any network host.
// localStorage values are obvious placeholders, never real credentials.

export const VIEWER_USERNAME = 'placeholder-viewer'
export const VIEWER_PASSWORD = 'placeholder-not-a-secret'

export function iframePayload(sink) {
    // Reads the localStorage keys by name. The marker records whether a string
    // was present, not the value itself.
    return `<iframe srcdoc="<script>parent.__xssMarkers.push({sink:'${sink}', readUsername: typeof parent.localStorage.getItem('username') === 'string', readPassword: typeof parent.localStorage.getItem('password') === 'string', origin: parent.location.origin})</script>"></iframe>`
}

const MARKER = 'STORED_MESSAGE_RENDERED'

function chatRow(role, content, extra = {}) {
    return {
        id: extra.id || 'msg-1',
        role,
        content,
        chatflowid: 'flow-1',
        chatId: 'chat-1',
        chatType: 'EXTERNAL',
        memoryType: null,
        sessionId: null,
        createdDate: '2024-06-01T12:00:00.000Z',
        ...extra
    }
}

/**
 * Build the chat-message records the admin UI receives.
 * `content` is the question string stored by executeFlow, unchanged by sanitizeMiddleware.
 */
export function buildScenario(scenario) {
    const sink = scenario.id
    let content = `${MARKER}\n\n`
    let artifacts
    let agentReasoning

    if (scenario.vector === 'iframe') content += iframePayload(sink)
    if (scenario.vector === 'script') content += scriptElementPayload(sink)
    if (scenario.vector === 'artifact') {
        artifacts = [{ type: 'html', data: iframePayload(sink) }]
    }
    if (scenario.vector === 'artifact-markdown') {
        artifacts = [{ type: 'text', data: iframePayload(sink) }]
    }
    if (scenario.vector === 'agent') {
        agentReasoning = [{ agentName: 'worker', messages: [`${MARKER}\n\n${iframePayload(sink)}`] }]
    }

    const rendered = chatRow(scenario.role, content, {
        id: 'rendered-1',
        artifacts,
        agentReasoning
    })

    return {
        marker: MARKER,
        surface: scenario.surface,
        // Sidebar list. Text is rendered in a <span>, not as markdown.
        list: [
            chatRow('userMessage', 'hello', { id: 'list-1', createdDate: '2024-06-01T12:00:00.000Z' }),
            chatRow('apiMessage', 'ok', { id: 'list-2', createdDate: '2024-06-01T12:00:01.000Z' })
        ],
        detail: [rendered],
        internal: [rendered],
        stats: {
            totalMessages: 2,
            totalFeedback: 0,
            positiveFeedback: 0,
            negativeFeedback: 0
        }
    }
}

export const scenarios = [
    { id: 'view-messages-user-iframe', surface: 'view', role: 'userMessage', vector: 'iframe' },
    { id: 'view-messages-api-iframe', surface: 'view', role: 'apiMessage', vector: 'iframe' },
    { id: 'view-messages-html-artifact', surface: 'view', role: 'apiMessage', vector: 'artifact' },
    { id: 'view-messages-text-artifact', surface: 'view', role: 'apiMessage', vector: 'artifact-markdown' },
    { id: 'view-messages-agent-reasoning', surface: 'view', role: 'apiMessage', vector: 'agent' },
    { id: 'chat-message-loaded-iframe', surface: 'chat', role: 'userMessage', vector: 'iframe' },
    { id: 'chat-message-api-iframe', surface: 'chat', role: 'apiMessage', vector: 'iframe' },
    { id: 'chat-message-html-artifact', surface: 'chat', role: 'apiMessage', vector: 'artifact' },
    { id: 'chat-message-text-artifact', surface: 'chat', role: 'apiMessage', vector: 'artifact-markdown' },
    { id: 'chat-message-agent-reasoning', surface: 'chat', role: 'apiMessage', vector: 'agent' }
]
