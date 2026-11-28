import client from './client'

const login = (username, password) => client.post('/auth/login', { username, password })

const logout = () => client.post('/auth/logout')

export default {
    login,
    logout
}
