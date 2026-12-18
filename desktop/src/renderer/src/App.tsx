import { Paperclip } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { useEffect, useRef, useState } from 'react'
import { attachFiles, boot, newChat, saveSettings } from './lib/actions'
import { get, set, useApp } from './lib/store'
import { ChatPage } from './components/ChatPage'
import { ApprovalSheet, Lightbox, Palette, SettingsDialog, Toasts } from './components/Dialogs'
import { CompareDialog } from './components/Compare'
import { ProjectPage, ProjectsPage } from './components/Projects'
import { GalleryPage, ViewerHost } from './components/Gallery'
import { ComfyLabPage } from './components/ComfyLab'
import { SidePanel } from './components/SidePanel'
import { Sidebar } from './components/Sidebar'
import { LockScreen } from './components/Lock'
import { VaultProgressScreen } from './components/Vault'
import { api } from './lib/api'

export function App() {
  const ready = useApp((s) => s.ready)
  const locked = useApp((s) => s.locked)
  const vaultBusy = useApp((s) => s.vaultBusy)
  const view = useApp((s) => s.view)
  const sidebar = useApp((s) => s.settings?.sidebar ?? true)
  const maximized = useApp((s) => s.win.maximized)
  const [dragging, setDragging] = useState(false)
  const depth = useRef(0)

  useEffect(() => {
    boot()
    // автоблокировка считает время без действий в программе
    let last = 0
    const touch = () => {
      if (Date.now() - last < 10_000) return
      last = Date.now()
      api.lock.touch()
    }
    const events = ['pointermove', 'pointerdown', 'keydown', 'wheel'] as const
    events.forEach((e) => window.addEventListener(e, touch, { passive: true, capture: true }))
    return () => events.forEach((e) => window.removeEventListener(e, touch, { capture: true }))
  }, [])

  // горячие клавиши
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey
      if (!mod || get().locked || !get().ready) return
      const k = e.key.toLowerCase()
      if (k === 'n' || k === 'т') newChat()
      else if (k === 'k' || k === 'л') set({ palette: !get().palette })
      else if (k === 'b' || k === 'и') saveSettings({ sidebar: !get().settings?.sidebar })
      else if ((k === 'l' || k === 'д') && get().lockOn) api.lock.now()
      else if (k === ',' || k === 'б') set({ settingsOpen: true })
      else if (k === '`' || k === 'ё') set((s) => ({ view: { page: 'chat' }, panel: s.panel?.tab === 'terminal' ? null : { tab: 'terminal', artifact: s.panel?.artifact } }))
      else return
      e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // перетаскивание файлов в окно — прикрепить к сообщению
  const hasFiles = (e: React.DragEvent) => e.dataTransfer.types.includes('Files')
  const onDragEnter = (e: React.DragEvent) => {
    if (!hasFiles(e)) return
    depth.current++
    setDragging(true)
  }
  const onDragLeave = (e: React.DragEvent) => {
    if (!hasFiles(e)) return
    depth.current = Math.max(0, depth.current - 1)
    if (!depth.current) setDragging(false)
  }
  const onDrop = (e: React.DragEvent) => {
    if (!hasFiles(e)) return
    e.preventDefault()
    depth.current = 0
    setDragging(false)
    const files = [...e.dataTransfer.files]
    if (files.length) {
      if (get().view.page === 'projects') set({ view: { page: 'chat' } })
      attachFiles(files)
    }
  }

  if (vaultBusy) return <VaultProgressScreen p={vaultBusy} />
  if (locked) return <LockScreen />
  if (!ready) return <div className="app" />
  return (
    <div className={`app ${sidebar ? 'with-sidebar' : 'no-sidebar'} ${maximized ? 'maximized' : ''}`}
      onDragEnter={onDragEnter} onDragLeave={onDragLeave} onDragOver={(e) => hasFiles(e) && e.preventDefault()} onDrop={onDrop}>
      <Sidebar />
      <main className="panel">
        <div className="panel-row">
        <div className="panel-main">
        <AnimatePresence mode="wait" initial={false}>
          <motion.div key={view.page === 'project' ? 'project-' + view.projectId : view.page}
            style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.14 }}>
            {view.page === 'chat' && <ChatPage />}
            {view.page === 'projects' && <ProjectsPage />}
            {view.page === 'gallery' && <GalleryPage />}
            {view.page === 'comfy' && <ComfyLabPage />}
            {view.page === 'project' && <ProjectPage projectId={view.projectId} />}
          </motion.div>
        </AnimatePresence>
        </div>
        <AnimatePresence>{view.page === 'chat' && <SidePanel />}</AnimatePresence>
        </div>
        <AnimatePresence>
          {dragging && (
            <motion.div className="drop-zone" initial={{ opacity: 0, scale: 0.98 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }}>
              <div className="inner"><Paperclip size={28} /><div>Отпустите, чтобы прикрепить</div>
                <div style={{ fontSize: 13, fontWeight: 400, color: 'var(--muted)', marginTop: 4 }}>Файлы, папки, архивы, картинки</div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </main>
      <SettingsDialog />
      <ApprovalSheet />
      <Palette />
      <Lightbox />
      <Toasts />
      <CompareDialog />
      <ViewerHost />
    </div>
  )
}
