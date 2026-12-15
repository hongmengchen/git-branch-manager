const {ipcRenderer,contextBridge}=require('electron')
contextBridge.exposeInMainWorld('desk',{
  invoke:(method,...args)=>ipcRenderer.invoke('plugin',method,...args),
  on:(event,handler)=>{
    const cb=(_,value)=>handler(value)
    ipcRenderer.on('tool:'+event,cb)
    return ()=>ipcRenderer.removeListener('tool:'+event,cb)
  }
})
window.addEventListener('DOMContentLoaded',()=>{
  const grip=document.createElement('div')
  const split=process.argv.find(arg=>arg.startsWith('--desk-split='))?.split('=')[1]
  if(!split)return
  const key='desk.sidebar'
  grip.setAttribute('aria-orientation','vertical')
  grip.setAttribute('role','separator')
  grip.setAttribute('aria-label','调整侧栏宽度')
  grip.tabIndex=0
  grip.style.cssText='position:fixed;top:0;bottom:0;width:6px;cursor:col-resize;z-index:10;touch-action:none'
  document.body.append(grip)
  function resize(value){
    const width=Math.max(215,Math.min(innerWidth*.45,Math.round(value)))
    document.documentElement.style.setProperty('--split',width+'px')
    grip.setAttribute('aria-valuenow',width)
    grip.style.left=(width-3)+'px'
    localStorage.setItem(key,width)
  }
  resize(+localStorage.getItem(key)||Number(split))
  grip.onpointerdown=e=>grip.setPointerCapture(e.pointerId)
  grip.onpointermove=e=>{if(grip.hasPointerCapture(e.pointerId))resize(e.clientX)}
  grip.onkeydown=e=>{if(['ArrowLeft','ArrowRight'].includes(e.key))resize(+localStorage.getItem(key)+(e.key==='ArrowLeft'?-12:12))}
  window.addEventListener('resize',()=>resize(+localStorage.getItem(key)))
})
