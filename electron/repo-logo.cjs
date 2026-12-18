const fs=require('node:fs/promises')
const path=require('node:path')

const limit=512*1024
const extensions=['svg','png','webp','jpg','jpeg','gif','ico']
const locations=['logo','assets/logo','public/logo','src/assets/logo','docs/logo',
  'icon','assets/icon','public/icon','src/assets/icon','docs/icon','public/favicon','favicon']
function inside(root,file){
  const relative=path.relative(root,file)
  return relative!== '..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative)
}

function mimeFor(file,bytes){
  const ext=path.extname(file).toLowerCase()
  if(ext==='.png'&&bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return 'image/png'
  if((ext==='.jpg'||ext==='.jpeg')&&bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff)return 'image/jpeg'
  if(ext==='.webp'&&bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP')return 'image/webp'
  if(ext==='.gif'&&/^GIF8[79]a$/.test(bytes.toString('ascii',0,6)))return 'image/gif'
  if(ext==='.ico'&&bytes.subarray(0,4).equals(Buffer.from([0,0,1,0])))return 'image/x-icon'
  if(ext==='.svg'){
    const text=bytes.toString('utf8').replace(/^\uFEFF/,'')
    if(!/^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg(?:\s|>)/i.test(text)||
      /<!doctype|<!entity|<\s*(?:script|foreignObject|iframe|object|embed)\b|\son\w+\s*=|@import/i.test(text))return null
    const safeRef=value=>/^\s*(?:#|data:image\/(?:png|jpeg|webp|gif);base64,)/i.test(value)
    for(const match of text.matchAll(/(?:\b|:)href\s*=\s*(['"])(.*?)\1/gi))if(!safeRef(match[2]))return null
    for(const match of text.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/gi))if(!safeRef(match[2]))return null
    return 'image/svg+xml'
  }
  return null
}

async function readLogo(file){
  if(typeof file!=='string'||!path.isAbsolute(file)||file.includes('\0'))throw Error('请选择本地图片。')
  let handle
  try{
    handle=await fs.open(file,'r')
    const stat=await handle.stat()
    if(!stat.isFile()||stat.size<1||stat.size>limit)throw Error('Logo 图片须非空且不超过 512 KB。')
    const buffer=Buffer.alloc(limit+1),{bytesRead}=await handle.read(buffer,0,buffer.length,0)
    if(bytesRead>limit)throw Error('Logo 图片须非空且不超过 512 KB。')
    const bytes=buffer.subarray(0,bytesRead),mime=mimeFor(file,bytes)
    if(!mime)throw Error('Logo 格式无效或包含不支持的内容。')
    return `data:${mime};base64,${bytes.toString('base64')}`
  }finally{await handle?.close()}
}

async function repoLogo(repo){
  let customUnavailable=false
  if(repo.logoPath){
    try{return {path:repo.path,source:'custom',url:await readLogo(repo.logoPath)}}
    catch{customUnavailable=true}
  }
  try{
    const root=await fs.realpath(repo.path),listings=new Map()
    for(const location of locations){
      const dir=path.dirname(location),base=path.basename(location)
      if(!listings.has(dir)){
        try{
          const folder=await fs.realpath(path.join(root,dir))
          if(!inside(root,folder))throw Error('outside repository')
          const files=await fs.readdir(folder)
          listings.set(dir,{folder,names:new Map(files.sort().map(name=>[name.toLowerCase(),name]))})
        }catch{listings.set(dir,null)}
      }
      const entry=listings.get(dir)
      if(!entry)continue
      for(const ext of extensions){
        const name=entry.names.get(`${base}.${ext}`)
        if(!name)continue
        try{
          const file=await fs.realpath(path.join(entry.folder,name))
          if(!inside(root,file))continue
          return {path:repo.path,source:'auto',url:await readLogo(file),customUnavailable}
        }catch{}
      }
    }
  }catch{}
  return {path:repo.path,source:'none',url:null,customUnavailable}
}
module.exports={readLogo,repoLogo}
