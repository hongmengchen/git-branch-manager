import React,{useEffect,useState} from 'react'
import {createRoot} from 'react-dom/client'
import {Blocks,Settings2,Package,RefreshCw,Monitor,Sun,Moon,Check} from 'lucide-react'
import logo from '../assets/icon.svg'
import './ui.css'

const icons={plugins:Blocks,settings:Settings2}
const titles={plugins:'插件',settings:'设置'}
function Icon({id,tool}){
  const C=icons[id]||Package
  return tool?.art ? <img src={tool.art} alt="" width="26" height="26"/>:<C size={21} strokeWidth={1.7}/>
}
function ReleaseNotes({notes,open}){
  return <div style={{margin:'8px 0',lineHeight:1.6,overflowWrap:'anywhere'}}>
    <div style={{whiteSpace:'pre-wrap',maxHeight:210,overflowY:'auto',userSelect:'text'}} tabIndex={0}>
      {notes?.trim()?.replace(/^## +/gm,'').replace(/\r?\n\s*\r?\n/g,'\n')||'暂未获取到此版本的说明，可联网查看完整发布页。'}
    </div>
    {open&&<button style={{marginTop:6}} onClick={open}>完整发布说明 ↗</button>}
  </div>
}
function App(){
  const [s,set]=useState()
  const [error,fail]=useState('')
  useEffect(()=>{
    window.host.watch(set)
    window.host.invoke('state').then(set)
  },[])
  if(!s)return null
  document.title=s.name
  const {desk,active,tools,settings,working}=s
  const enabled=tools.filter(t=>t.enabled)
  const current=tools.find(t=>t.id===active)
  const center=['discover','plugins'].includes(active)
  async function run(action,id,value){
    fail('')
    try{await window.host.invoke(action,id,value)}
    catch(e){fail(e.message.split('Error: ').pop())}
  }
  function nav(id,title){
    const tool=tools.find(t=>t.id===id)
    const on=active===id || (id==='plugins'&&center)
    return <button key={id} disabled={!!working} aria-pressed={on} title={title||titles[id]} onClick={()=>run('select',id)}>
      <Icon id={id} tool={tool}/><span>{titles[id]||tool?.contributes?.label||title}</span>{id==='settings'&&s.update==='ready'&&<i/>}</button>
  }
  return <div className={desk?'desk':'solo'}>
    {desk?<nav><img className="product" src={logo} title={s.name} alt={s.name}/><hr/>{enabled.map(t=>nav(t.id,t.name))}<div className="space"/>{nav('plugins')}{nav('settings')}</nav>:
      <header><img src={logo} width="22" alt=""/><strong>{s.name}</strong><div className="space"/><button onClick={()=>run('select',current?'settings':tools[0].id)}><Settings2 size={16}/>{current?'设置':'返回工具'}</button></header>}
    <main>
      {center&&<article>
        <div className="row"><h1>插件管理</h1><div className="space"/><button disabled={!!working} onClick={()=>run('discover')}><RefreshCw size={15}/>{working==='discover'?'正在获取目录…':'检查更新'}</button></div>
        <div className="tabs">{['plugins','discover'].map((id,i)=><button key={id} aria-pressed={active===id} disabled={!!working} onClick={async()=>{await run('select',id);if(i)run('discover')}}>{i?'发现':'已安装'}</button>)}</div>
        {tools.filter(t=>active==='discover'||t.current).map(t=><section key={t.id}>
          <b className="app-icon"><Icon id={t.id} tool={t}/></b><div className="text"><strong>{t.name}</strong> <code>v{t.current||t.version}</code>
          <p>{t.description}</p>{t.error&&<p role="alert">{t.error}</p>}</div>
          <div className="space"/>
          {t.current&&<small>{t.error?'启动异常':t.enabled?'已启用':'已停用'}</small>}
          {(!t.current||t.newer)&&<button disabled={!!working} className="primary" onClick={()=>run('install',t.id)}>{t.current?'更新至 '+t.version:'安装'}</button>}
          {t.current&&<><button disabled={!!working} onClick={()=>run(t.enabled?'disable':'enable',t.id)}>{t.enabled?'停用':'启用'}</button>
            <button disabled={!!working} onClick={()=>confirm('卸载 '+t.name+'？保留工具配置和本地数据。')&&run('remove',t.id)}>卸载</button></>}
        </section>)}
        {active==='plugins'&&!tools.some(t=>t.current)&&<p>还没有安装插件，请前往「发现」添加工具。</p>}
        <p>{working==='install'?'正在校验并加载插件…':'官方目录 · hongmengchen / harness-desk'}</p>
      </article>}
      {active==='settings'&&<article>
        <h1>设置</h1><h2>个性化</h2>
        <section><strong>外观</strong><div className="space"/>
          {[[Monitor,'system','跟随系统'],[Sun,'light','浅色'],[Moon,'dark','深色']].map(([C,key,label])=>
            <button key={key} aria-pressed={settings.theme===key} onClick={()=>run('setting','theme',key)}><C size={16}/>{label}</button>)}</section>
        <h2>应用更新</h2><section><div><strong>{s.name} <code>v{s.version}{s.availableVersion?' → v'+s.availableVersion:''}</code></strong><p>{s.updateText||'从 GitHub Releases 检查正式版本'}</p>{s.availableVersion&&<ReleaseNotes notes={s.appNotes} open={()=>run('release','git-branch-manager',s.availableVersion)}/>} </div><div className="space"/>
          <button className="primary" disabled={['checking','downloading'].includes(s.update)} onClick={()=>run('update')}>{({ready:'重启更新',available:'下载更新'})[s.update]||'检查更新'}</button></section>
        {['autoDownload','onExit','autoInstall'].map((key,i)=><section key={key}><label><input type="checkbox" checked={settings.updates[key]??(key==='onExit')} onChange={e=>run('setting',key,e.target.checked)}/>{['发现新版本时自动下载','退出应用时安装已下载的更新','窗口隐藏且空闲 5 分钟后自动更新并重启'][i]}</label></section>)}
      </article>}
      {!center&&active!=='settings'&&<div className="empty"><Icon id={active}/>{current?.error||'正在加载…'}{current?.error&&<button onClick={()=>run('select',active)}>重试</button>}</div>}
      {error&&<aside role="alert">{error}</aside>}
    </main>
    <footer><Check size={13}/>{desk?enabled.length+' 个插件已启用':s.name+'  v'+s.version}<div className="space"/>{enabled.some(t=>t.contributes?.schedule)&&s.running+' 个定时任务运行中'}</footer>
  </div>
}
createRoot(document.getElementById('root')).render(<App/>)
