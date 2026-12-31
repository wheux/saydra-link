import {ipcRenderer} from 'electron'
ipcRenderer.on('study:action', (_event,action:string) => {
  document.getElementById('study-'+action)?.click()
})
