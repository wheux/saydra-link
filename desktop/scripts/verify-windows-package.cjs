const path = require('node:path')
const { listPackage } = require('@electron/asar')

module.exports = function verifyWindowsPackage({ electronPlatformName, appOutDir }) {
  if (electronPlatformName !== 'win32') return
  const archive = path.join(appOutDir, 'resources', 'app.asar')
  const files = listPackage(archive).map(file => file.replaceAll('\\', '/'))
  // get-windows imports this optional dependency unconditionally on Windows.
  if (!files.some(file => file.endsWith('/node_modules/@mapbox/node-pre-gyp/package.json'))) {
    throw new Error('Missing @mapbox/node-pre-gyp. Rebuild with a physical node_modules directory.')
  }
}
