import { buildScenario } from '../payloads.js'

const feedbackApi = {
    getStatsFromChatflow: async () => ({ data: buildScenario(window.__SCENARIO).stats })
}

export default feedbackApi
