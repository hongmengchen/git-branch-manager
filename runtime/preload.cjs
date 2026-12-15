const {ipcRenderer,contextBridge}=require('electron')
contextBridge.exposeInMainWorld('host',{
  invoke:(action,id,value)=>ipcRenderer.invoke('host',action,id,value),
  watch:fn=>ipcRenderer.on('state',(_,state)=>fn(state))
})
