import axios from 'axios'
import { baseURL } from '@/store/constant'

// Older versions kept the basic auth password here; drop it so it does not linger after upgrading.
localStorage.removeItem('password')

const apiClient = axios.create({
    baseURL: `${baseURL}/api/v1`,
    headers: {
        'Content-type': 'application/json',
        'x-request-from': 'internal'
    }
})

export default apiClient
