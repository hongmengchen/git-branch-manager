import React, { useEffect, useRef, useState } from 'react'
import * as pdfjs from 'pdfjs-dist'
import pdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
pdfjs.GlobalWorkerOptions.workerSrc = pdfWorker
export default function PdfPreview({ base64 }) {
  const canvas = useRef(null)
  const [doc, setDoc] = useState(null)
  const [page, setPage] = useState(1)
  const [failure, setFailure] = useState('')
  useEffect(() => {
    let active = true
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0))
    const task = pdfjs.getDocument({ data: bytes, isEvalSupported: false, useSystemFonts: true })
    task.promise.then(value => { if (active) setDoc(value) }).catch(() => { if (active) setFailure('PDF 无法打开，文件可能已损坏或需要密码。') })
    return () => { active = false; task.destroy() }
  }, [base64])
  useEffect(() => {
    if (!doc) return
    let cancelled = false, render
    doc.getPage(page).then(pdfPage => {
      if (cancelled) return
      const viewport = pdfPage.getViewport({ scale: 1.5 }), target = canvas.current
      target.width = Math.ceil(viewport.width); target.height = Math.ceil(viewport.height)
      render = pdfPage.render({ canvas: target, canvasContext: target.getContext('2d'), viewport })
      return render.promise
    }).catch(() => { if (!cancelled) setFailure('无法渲染此 PDF 页面。') })
    return () => { cancelled = true; render?.cancel() }
  }, [doc, page])
  return <div className="preview-container">{failure ? <div className="viewer-message">{failure}</div> : <>{doc ? <div className="preview-toolbar"><button disabled={page <= 1} onClick={() => setPage(page - 1)}>上一页</button><span>{page} / {doc.numPages}</span><button disabled={page >= doc.numPages} onClick={() => setPage(page + 1)}>下一页</button></div> : <div className="viewer-message">正在加载 PDF…</div>}<div className="preview-scroll"><canvas ref={canvas}/></div></>}</div>
}
