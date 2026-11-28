import client from './client'

const preload = () => client.get('/nvidia-nim/preload')

const getToken = () => client.get('/nvidia-nim/get-token')

const downloadInstaller = () => client.get('/nvidia-nim/download-installer')

const pullImage = (body) => client.post('/nvidia-nim/pull-image', body)

const startContainer = (body) => client.post('/nvidia-nim/start-container', body)

const getImage = (body) => client.post('/nvidia-nim/get-image', body)

const getContainer = (body) => client.post('/nvidia-nim/get-container', body)

export default {
    preload,
    getToken,
    downloadInstaller,
    pullImage,
    startContainer,
    getImage,
    getContainer
}
