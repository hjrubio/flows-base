const { src, dest, parallel } = require('gulp')

function copyIcons() {
    return src(['nodes/**/*.{jpg,png,svg}']).pipe(dest('dist/nodes'))
}

function copySandboxProcess() {
    return src(['src/pythonSandboxProcess.js']).pipe(dest('dist/src'))
}

exports.default = parallel(copyIcons, copySandboxProcess)
