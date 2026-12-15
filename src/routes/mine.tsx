import { createFileRoute } from '@tanstack/react-router'
import { ArrowDownIcon, ArrowUpIcon, CheckIcon, ClockIcon, CopyIcon, EyeIcon, EyeOffIcon, FileTextIcon, FolderOpenIcon, ListPlusIcon, LoaderCircleIcon, PencilIcon, PersonStandingIcon, PlusIcon, RefreshCwIcon, SearchIcon, ShirtIcon, SparklesIcon, Trash2Icon, UserRoundIcon, XIcon } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { PageHeader } from '@/components/common/PageHeader'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Switch } from '@/components/ui/switch'
import { toast } from '@/lib/notifications'
import { uploadedReferences } from '@/lib/recipeImages'
import { useStudio } from '@/store/studioStore'

export const Route = createFileRoute('/mine')({
  staticData: { title: '我的素材' },
  component: MinePage,
})

interface MineItem {
  kind?: 'image' | 'text'
  name: string
  label?: string
  url: string | null
  imageName?: string | null
  imageNames?: string[]
  urls?: string[]
  caption: string
  originalText?: string
  optimizedText?: string
  optimized?: boolean
  optimizedAt?: string
  size: number
  mtime: string
}

type SortOrder = 'desc' | 'asc'

function formatSize(bytes: number) {
  if (!bytes) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function toBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = String(reader.result || '')
      resolve(result.slice(result.indexOf(',') + 1))
    }
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}

// 生成记录的 imageUrl 是 data:image/... (base64)，转成 File 以便复用现有上传链路。
async function dataUrlToFile(dataUrl: string, nameHint: string): Promise<File> {
  const res = await fetch(dataUrl)
  const blob = await res.blob()
  const ext = (blob.type.split('/')[1] || 'png').split(';')[0].replace('jpeg', 'jpg')
  return new File([blob], `${nameHint}.${ext}`, { type: blob.type || 'image/png' })
}

// 网页图片网址 → 服务端代理下载 → File（浏览器跨域取不到二进制）
async function urlToFile(url: string): Promise<File> {
  const res = await fetch('/userdata/fetch-url', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  })
  const out = (await res.json()) as { ok?: boolean; name?: string; data?: string; error?: { message?: string } }
  if (!res.ok || !out.ok || !out.data || !out.name) throw new Error(out.error?.message || '拉取图片失败')
  const ext = out.name.split('.').pop()?.toLowerCase() || 'png'
  const mime = `image/${ext === 'jpg' ? 'jpeg' : ext}`
  return dataUrlToFile(`data:${mime};base64,${out.data}`, out.name.replace(/\.[^.]+$/, ''))
}

// 从拖拽事件中提取网页图片 URL
function droppedImageUrl(dt: DataTransfer): string {
  const uri = dt.getData('text/uri-list') || dt.getData('text/plain') || ''
  const first = uri.split('\n').map((s) => s.trim()).find((s) => /^https?:\/\//i.test(s))
  if (first) return first
  const html = dt.getData('text/html') || ''
  const m = /<img[^>]+src=["']([^"']+)["']/i.exec(html)
  if (m && /^https?:\/\//i.test(m[1])) return m[1]
  return ''
}

// 编辑弹窗状态：item=正在编辑的素材；imageFiles=新加的图片；removedImages=要删除的旧配图
interface EditState {
  item: MineItem
  title: string
  text: string
  originalText: string
  optimized: boolean
  imageFiles: File[]
  removedImages: string[]
}

function MinePage() {
  const { addExtraImage, setCustomPrompt, setPortrait, setCostume, setPose, history, startBatchTextGeneration, isGenerating, batchProgress } = useStudio()
  const [items, setItems] = useState<MineItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [sortOrder, setSortOrder] = useState<SortOrder>(() => localStorage.getItem('mine-sort-order') === 'asc' ? 'asc' : 'desc')
  const [onlyOptimized, setOnlyOptimized] = useState(false)
  const [showImages, setShowImages] = useState(() => localStorage.getItem('mine-show-images') !== '0')
  const [added, setAdded] = useState<Set<string>>(new Set())
  const [edit, setEdit] = useState<EditState | null>(null)
  const [savingEdit, setSavingEdit] = useState(false)
  const [editUrl, setEditUrl] = useState('')
  const [addingEditUrl, setAddingEditUrl] = useState(false)
  // 批量添加关键词：每行一个，逐条保存为文字素材
  const [showBatchAdd, setShowBatchAdd] = useState(false)
  const [batchLines, setBatchLines] = useState('')
  const [savingBatch, setSavingBatch] = useState(false)
  // 批量选词模式：开启后点素材卡片即选中，选满后一键批量文生图
  const [batchPickMode, setBatchPickMode] = useState(false)
  const [batchPicked, setBatchPicked] = useState<Set<string>>(new Set())
  const [batchPickCopies, setBatchPickCopies] = useState(1)

  const pickablePrompts = useMemo(() => items
    .filter((item) => (item.kind === 'text' || (item.caption && !item.url)))
    .map((item) => ({
      name: item.name,
      title: item.label || item.name.replace(/\.[^.]+$/, ''),
      text: (item.optimized ? item.optimizedText || item.caption : item.caption || '').trim(),
    }))
    .filter((x) => x.text.length > 0), [items])

  const toggleBatchPick = (item: MineItem) => {
    setBatchPicked((prev) => {
      const next = new Set(prev)
      if (next.has(item.name)) next.delete(item.name)
      else next.add(item.name)
      return next
    })
  }

  const runPickedBatch = () => {
    const prompts = pickablePrompts.filter((x) => batchPicked.has(x.name)).map((x) => x.text)
    if (!prompts.length) return toast.info('先点选要生成的提示词')
    void startBatchTextGeneration(prompts, batchPickCopies)
    toast.success(`已提交 ${Math.min(1000, prompts.length * batchPickCopies)} 张，进度见页面顶部/底部悬浮栏`)
    setBatchPickMode(false)
    setBatchPicked(new Set())
  }
  // 从生成记录选配图（编辑弹窗换图用）
  const [pickerFor, setPickerFor] = useState<'edit' | null>(null)
  const editImageRef = useRef<HTMLInputElement>(null)

  const load = async () => {
    setLoading(true)
    setError('')
    try {
      const res = await fetch('/userdata/list', { cache: 'no-store' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = (await res.json()) as { ok?: boolean; items?: MineItem[]; error?: string }
      if (!data.ok && data.error) throw new Error(data.error)
      setItems(data.items || [])
    } catch (e) {
      setError(e instanceof Error ? e.message : '读取失败')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    let matched = q
      ? items.filter((i) => `${i.name} ${i.label || ''} ${i.caption} ${i.originalText || ''} ${i.optimizedText || ''}`.toLowerCase().includes(q))
      : items
    if (onlyOptimized) matched = matched.filter((i) => i.optimized)
    return [...matched].sort((a, b) => {
      const ta = Date.parse(a.mtime) || 0
      const tb = Date.parse(b.mtime) || 0
      const diff = sortOrder === 'desc' ? tb - ta : ta - tb
      return diff || a.name.localeCompare(b.name, 'zh-CN')
    })
  }, [items, query, sortOrder, onlyOptimized])

  const toggleSortOrder = () => {
    const next: SortOrder = sortOrder === 'desc' ? 'asc' : 'desc'
    setSortOrder(next)
    localStorage.setItem('mine-sort-order', next)
  }

  // 批量添加关键词：每行一条，标题自动用「关键词 + 时间 + 序号」，避免覆盖
  const saveBatchKeywords = async () => {
    const lines = batchLines.split('\n').map((s) => s.trim()).filter(Boolean)
    if (!lines.length) return toast.info('请先输入关键词，每行一个')
    setSavingBatch(true)
    const stamp = new Date().toISOString().slice(0, 16).replace('T', '-').replace(':', '')
    let ok = 0
    const failed: string[] = []
    try {
      for (let i = 0; i < lines.length; i++) {
        const name = `关键词 ${stamp}-${String(i + 1).padStart(2, '0')}`
        try {
          const res = await fetch('/userdata/text', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, text: lines[i] }),
          })
          const out = (await res.json()) as { ok?: boolean; error?: { message?: string } }
          if (!res.ok || !out.ok) throw new Error(out.error?.message || '保存失败')
          ok++
        } catch (e) {
          failed.push(`${i + 1}: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
      await load()
      if (ok) toast.success(`已添加 ${ok}/${lines.length} 条关键词到素材`)
      if (failed.length) toast.error(`失败 ${failed.length} 条：${failed.slice(0, 3).join(' / ')}`)
      if (ok) { setBatchLines(''); setShowBatchAdd(false) }
    } finally {
      setSavingBatch(false)
    }
  }

  // 统一的素材编辑：标题 + 文字 + 可选换图/加图
  const openEdit = (item: MineItem) => {
    const originalText = item.originalText || item.caption
    const optimizedText = item.optimizedText || item.caption
    setEdit({
      item,
      title: item.label || item.name.replace(/\.[^.]+$/, ''),
      text: item.optimized ? optimizedText : item.caption,
      originalText,
      optimized: Boolean(item.optimized),
      imageFiles: [],
      removedImages: [],
    })
  }

  const saveEdit = async () => {
    if (!edit) return
    if (!edit.text && !edit.imageFiles.length && !edit.item.url) return toast.info('内容为空')
    setSavingEdit(true)
    try {
      const isText = edit.item.kind === 'text'
      const oldName = edit.item.name
      const newTitle = edit.title.trim()
      let finalName = oldName
      let finalUrl = edit.item.url

      // 1) 标题变了 -> 重命名（图片项 / 文字项）
      const oldTitle = isText ? (edit.item.label || oldName.replace(/\.txt$/i, '')) : oldName.replace(/\.[^.]+$/, '')
      if (newTitle && newTitle !== oldTitle) {
        const r = await fetch('/userdata/rename', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: isText ? 'text' : 'image', from: oldName, to: newTitle }),
        })
        const o = (await r.json()) as { ok?: boolean; name?: string; url?: string | null; error?: { message?: string } }
        if (!r.ok || !o.ok) throw new Error(o.error?.message || '重命名失败')
        finalName = o.name || finalName
        finalUrl = o.url ?? finalUrl
      }

      // 2) 删除被移除的旧配图
      for (const imgName of edit.removedImages) {
        await fetch(`/userdata/image?name=${encodeURIComponent(imgName)}`, { method: 'DELETE' }).catch(() => {})
      }

      // 3) 加图：文字项图名 = <标题>__N（N 从现有配图数+1 开始，避让被删的序号）
      if (isText) {
        const baseTitle = newTitle || oldTitle
        const keptCount = (edit.item.imageNames || []).filter((n) => !edit.removedImages.includes(n)).length
        for (let i = 0; i < edit.imageFiles.length; i++) {
          const f = edit.imageFiles[i]
          const ext = f.name.replace(/^.*\./, '').toLowerCase() || 'png'
          const seq = keptCount + i
          const imgName = `${baseTitle}${seq === 0 ? '' : `__${seq + 1}`}.${ext}`
          const data = await toBase64(f)
          const r = await fetch('/userdata/upload', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: imgName, data, caption: '' }),
          })
          const o = (await r.json()) as { ok?: boolean; error?: { message?: string } }
          if (!r.ok || !o.ok) throw new Error(o.error?.message || `第 ${i + 1} 张配图保存失败`)
          if (seq === 0) finalUrl = `/userdata/img/${encodeURIComponent(imgName)}`
        }
      } else if (edit.imageFiles[0]) {
        // 图片项：保持原文件名覆盖
        const data = await toBase64(edit.imageFiles[0])
        const r = await fetch('/userdata/upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: finalName, data, caption: '' }),
        })
        const o = (await r.json()) as { ok?: boolean; error?: { message?: string } }
        if (!r.ok || !o.ok) throw new Error(o.error?.message || '图片保存失败')
      }

      // 3) 保存文字：图片项走 caption，文字项走 text（用最终 name）
      const textVal = edit.text.trim()
      if (isText) {
        const r = await fetch('/userdata/text', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: finalName.replace(/\.txt$/i, ''), text: textVal }),
        })
        const o = (await r.json()) as { ok?: boolean; error?: { message?: string } }
        if (!r.ok || !o.ok) throw new Error(o.error?.message || '文字保存失败')
      } else {
        const r = await fetch('/userdata/caption', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: finalName, caption: textVal }),
        })
        const o = (await r.json()) as { ok?: boolean; error?: { message?: string } }
        if (!r.ok || !o.ok) throw new Error(o.error?.message || '说明保存失败')
      }

      // 4) 优化元数据：原词始终保留；caption/text 用优化版，便于直接生成。
      const mr = await fetch('/userdata/meta', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: isText ? 'text' : 'image',
          name: finalName,
          optimized: edit.optimized,
          originalText: edit.originalText,
          optimizedText: textVal,
        }),
      })
      const mo = (await mr.json()) as { ok?: boolean; error?: { message?: string } }
      if (!mr.ok || !mo.ok) throw new Error(mo.error?.message || '优化标记保存失败')

      toast.success('已保存')
      setEdit(null)
      void load()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '保存失败')
    } finally {
      setSavingEdit(false)
    }
  }

  // 直接添加文字（可同时附图）

  // 从生成记录选一张图作为编辑弹窗的换图：转成 File 复用保存链路。
  const pickGenerated = async (url: string) => {
    try {
      const file = await dataUrlToFile(url, `生成图_${Date.now()}`)
      setEdit((prev) => prev ? { ...prev, imageFiles: [...prev.imageFiles, file] } : prev)
      setPickerFor(null)
      toast.success('已选为配图，保存后生效')
    } catch {
      toast.error('读取生成图失败')
    }
  }

  // 编辑弹窗：贴网页图片 URL 或把网页图片拖进来，服务端代理下载后作为新配图
  const addEditUrlImage = async (raw: string) => {
    const url = raw.trim()
    if (!/^https?:\/\//i.test(url)) return toast.error('请粘贴 http/https 开头的图片网址')
    if (!edit) return
    setAddingEditUrl(true)
    try {
      const file = await urlToFile(url)
      setEdit((prev) => prev ? { ...prev, imageFiles: prev.item.kind === 'text' ? [...prev.imageFiles, file] : [file] } : prev)
      setEditUrl('')
      toast.success('已拉取图片，保存后生效')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '拉取图片失败')
    } finally {
      setAddingEditUrl(false)
    }
  }

  const deleteTextItem = async (item: MineItem) => {
    if (!window.confirm(`确定删除这条图文吗？\n\n${item.label || item.name}\n\n此操作不可恢复。`)) return
    const res = await fetch(`/userdata/text?name=${encodeURIComponent(item.name)}`, { method: 'DELETE' })
    const out = (await res.json()) as { ok?: boolean; error?: { message?: string } }
    if (!res.ok || !out.ok) return toast.error(out.error?.message || '删除失败')
    // 所有关联配图一并删除（服务端已删，这里 best-effort 兜底兼容旧镜像）
    for (const img of item.imageNames || (item.imageName ? [item.imageName] : [])) {
      void fetch(`/userdata/image?name=${encodeURIComponent(img)}`, { method: 'DELETE' })
    }
    toast.success('已删除')
    void load()
  }

  const deleteImageItem = async (item: MineItem) => {
    const target = item.imageName || item.name
    if (!window.confirm(`确定删除这张图片吗？\n\n${target}\n\n此操作不可恢复。`)) return
    const res = await fetch(`/userdata/image?name=${encodeURIComponent(target)}`, { method: 'DELETE' })
    const out = (await res.json()) as { ok?: boolean; error?: { message?: string } }
    if (!res.ok || !out.ok) return toast.error(out.error?.message || '删除失败')
    toast.success('图片已删除')
    setAdded((prev) => { const n = new Set(prev); n.delete(item.name); return n })
    void load()
  }

  const add = (item: MineItem) => {
    if (!item.url) return toast.info('这条素材没有图片，请点「提示词」')
    addExtraImage({ name: item.caption || item.label || item.name, url: item.url })
    setAdded((prev) => new Set(prev).add(item.name))
    toast.success(`已加入配方：${item.caption || item.label || item.name}`)
  }

  const useText = (item: MineItem) => {
    if (!item.caption) return toast.info('这条素材没有文字')
    setCustomPrompt(item.caption)
    toast.success('文字已填入合成台提示词')
  }

  // 把自己的图片一键设为三栏主槽位（头像/服装/姿势），无需每次重新上传
  const setAsSlot = (item: MineItem, slot: 'portrait' | 'costume' | 'pose') => {
    const url = item.url
    if (!url) return toast.info('这条素材没有图片')
    const name = item.caption || item.label || item.name.replace(/\.[^.]+$/, '')
    const items = uploadedReferences(name, url, 0, 0, item.size)
    if (slot === 'portrait') setPortrait(items.portrait)
    if (slot === 'costume') setCostume(items.costume)
    if (slot === 'pose') setPose(items.pose)
    const label = slot === 'portrait' ? '头像' : slot === 'costume' ? '服装' : '姿势'
    toast.success(`已设为「${label}」参考图，去合成台即可使用`)
  }

  const copyText = async (item: MineItem) => {
    if (!item.caption) return toast.info('这条素材没有文字')
    await navigator.clipboard.writeText(item.caption)
    toast.success('文字已复制')
  }

  return (
    <>
      <PageHeader
        title="我的素材"
        description="图片与文字都存 NAS 挂载目录，更新镜像不丢失。点卡片上的铅笔可改标题、说明并更换图片。"
        actions={
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-1.5">
              <Switch
                checked={batchPickMode}
                onCheckedChange={(v) => { setBatchPickMode(v); if (!v) setBatchPicked(new Set()) }}
                title="开启后点素材卡片即选中提示词"
              />
              <button
                type="button"
                onClick={() => { setBatchPickMode((v) => !v); setBatchPicked(new Set()) }}
                className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
              >
                <ListPlusIcon className="size-3.5" />
                批量选词
                {batchPickMode && <span className="rounded-full bg-primary px-1.5 py-0.5 text-[10px] font-semibold text-primary-foreground">已选 {batchPicked.size}</span>}
              </button>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => { const next = !showImages; setShowImages(next); localStorage.setItem('mine-show-images', next ? '1' : '0') }}
                className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
                title={showImages ? '隐藏图片（只显示文件名/文字）' : '显示图片'}
              >
                {showImages ? <EyeIcon className="size-3.5" /> : <EyeOffIcon className="size-3.5" />}
                显示图片
              </button>
              <Switch checked={showImages} onCheckedChange={(v) => { setShowImages(v); localStorage.setItem('mine-show-images', v ? '1' : '0') }} />
            </div>
            <Button variant="outline" size="sm" onClick={() => setShowBatchAdd(true)} title="每行一个关键词，一次批量添加为文字素材">
              <ListPlusIcon className="size-3.5" />
              批量添加关键词
            </Button>
            <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
              <RefreshCwIcon className="size-3.5" />
              刷新
            </Button>
          </div>
        }
      />


      {batchProgress && (
        <div className="sticky top-2 z-20 mt-4 flex flex-wrap items-center gap-2 rounded-xl border border-primary/40 bg-card/95 px-3 py-2 shadow-md backdrop-blur">
          <LoaderCircleIcon className="size-4 animate-spin text-primary" />
          <span className="text-xs font-medium">批量生成中</span>
          <span className="text-sm font-semibold text-primary">{batchProgress.done} / {batchProgress.total}</span>
          <span className="text-xs text-muted-foreground">张</span>
          {batchProgress.failed > 0 && <span className="text-xs text-destructive">失败 {batchProgress.failed}</span>}
          <span className="ml-auto h-1.5 w-24 overflow-hidden rounded-full bg-muted">
            <span className="block h-full rounded-full bg-primary transition-all" style={{ width: `${Math.round(batchProgress.done / Math.max(1, batchProgress.total) * 100)}%` }} />
          </span>
        </div>
      )}

      <div className="mt-5 flex items-center gap-2">
        <div className="relative flex-1">
          <SearchIcon className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索文件名或文字" className="h-11 pl-9" />
        </div>
        <Button
          variant={onlyOptimized ? 'default' : 'outline'}
          size="sm"
          className="h-11 shrink-0 px-3"
          title="只看标记为已优化的素材"
          onClick={() => setOnlyOptimized((v) => !v)}
        >
          <SparklesIcon className="size-4" />
          只看已优化
        </Button>
        <Button
          variant="outline"
          size="sm"
          className="h-11 shrink-0 px-3"
          title="按文件时间排序，点击切换最新/最早"
          onClick={toggleSortOrder}
        >
          <ClockIcon className="size-4" />
          {sortOrder === 'desc' ? '最新添加' : '最早添加'}
          {sortOrder === 'desc' ? <ArrowDownIcon className="size-3.5" /> : <ArrowUpIcon className="size-3.5" />}
        </Button>
        <span className="shrink-0 text-xs text-muted-foreground">{filtered.length} / {items.length} 项</span>
      </div>

      {batchPickMode && (
        <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-primary/30 bg-primary/5 px-3 py-2">
          <span className="text-xs text-foreground">
            批量选词已开启：点下方文字素材卡片即选中（已选 <strong className="text-primary">{batchPicked.size}</strong> 条）
          </span>
          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-muted-foreground">每条</span>
            {[1, 2, 4, 8].map((n) => (
              <Button key={n} size="sm" variant={batchPickCopies === n ? 'default' : 'outline'} onClick={() => setBatchPickCopies(n)}>{n}</Button>
            ))}
            <span className="mr-1 text-[11px] text-muted-foreground">份</span>
            <Button size="sm" variant="ghost" onClick={() => setBatchPicked(new Set())}>清空</Button>
            <Button size="sm" variant="outline" onClick={() => setBatchPicked(new Set(pickablePrompts.map((x) => x.name)))}>全选（{pickablePrompts.length}）</Button>
            <Button size="sm" disabled={isGenerating || batchPicked.size === 0} onClick={runPickedBatch}>
              <ListPlusIcon className="mr-1 size-3.5" />
              批量生成 {Math.min(1000, batchPicked.size * batchPickCopies)} 张
            </Button>
          </div>
        </div>
      )}

      {error && (
        <div className="mt-4 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
          读取失败：{error}
          <div className="mt-1 text-xs text-muted-foreground">确认容器挂载了可写的 /app/userdata 目录。</div>
        </div>
      )}

      {!error && !loading && items.length === 0 && (
        <div className="mt-6 rounded-2xl border border-dashed p-10 text-center">
          <FolderOpenIcon className="mx-auto size-10 text-muted-foreground" />
          <div className="mt-3 font-medium">还没有自己的素材</div>
          <div className="mt-1 text-xs text-muted-foreground">在上方上传图片或添加文字；也可把文件放到 NAS 的 userdata 目录。</div>
        </div>
      )}

      {loading && <div className="mt-6 text-sm text-muted-foreground">读取中…</div>}

      {filtered.length > 0 && (
        <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
          {filtered.map((item) => {
            const isText = item.kind === 'text'
            const hasImg = Boolean(item.url)
            const imgCount = isText ? (item.imageNames?.length || (item.url ? 1 : 0)) : 0
            const pickable = pickablePrompts.some((x) => x.name === item.name)
            const picked = batchPicked.has(item.name)
            return (
              <div
                key={item.name}
                onClick={batchPickMode && pickable ? () => toggleBatchPick(item) : undefined}
                className={`overflow-hidden rounded-xl border bg-card ${batchPickMode && pickable ? 'cursor-pointer transition hover:ring-2 hover:ring-primary' : ''} ${picked ? 'ring-2 ring-primary' : ''}`}
              >
                {batchPickMode && pickable && (
                  <div className={`flex items-center gap-1 px-2.5 py-1 text-[11px] ${picked ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground'}`}>
                    {picked ? <CheckIcon className="size-3" /> : <PlusIcon className="size-3" />}
                    {picked ? '已选中' : '点击选中'}
                  </div>
                )}
                {showImages && hasImg ? (
                  <div className="relative aspect-square bg-muted/60">
                    <img src={item.url || undefined} alt={item.caption || item.label || item.name} loading="lazy" className="size-full object-contain" />
                    {isText && <span className="absolute top-1 left-1 rounded bg-primary/80 px-1.5 py-0.5 text-[10px] text-primary-foreground">图文{imgCount > 1 ? ` · ${imgCount}图` : ''}</span>}
                    {item.optimized && <span className="absolute top-1 right-1 rounded bg-emerald-600/85 px-1.5 py-0.5 text-[10px] text-white">已优化</span>}
                    {!isText && <div className="absolute right-1 bottom-1 rounded bg-black/60 px-1.5 py-0.5 text-[10px] text-white">{formatSize(item.size)}</div>}
                  </div>
                ) : (
                  <div className="flex min-h-20 items-start gap-2 bg-muted/40 p-2.5">
                    {hasImg ? <EyeOffIcon className="mt-0.5 size-5 shrink-0 text-muted-foreground" /> : <FileTextIcon className="mt-0.5 size-5 shrink-0 text-muted-foreground" />}
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-medium">{item.label || item.name}</div>
                      <div className="mt-1 line-clamp-4 whitespace-pre-wrap text-[11px] text-muted-foreground">{item.caption || (hasImg ? '（图片已隐藏）' : '（空）')}</div>
                    </div>
                  </div>
                )}
                <div className="space-y-2 p-2.5">
                  {!isText && <div className="line-clamp-2 min-h-8 text-xs" title={item.caption || item.name}>{item.caption || <span className="text-muted-foreground">{item.name}</span>}</div>}
                  {isText && hasImg && <div className="truncate text-xs font-medium">{item.label || item.name}</div>}
                  {item.optimized && !hasImg && <span className="w-fit rounded bg-emerald-600/15 px-1.5 py-0.5 text-[10px] text-emerald-600 dark:text-emerald-400">已优化</span>}
                  <div className="flex flex-wrap gap-1" onClick={batchPickMode ? (e) => e.stopPropagation() : undefined}>
                    {(hasImg || isText) && (
                      <Button size="sm" className="flex-1 px-2" onClick={() => isText ? useText(item) : add(item)}>
                        {isText ? <><FileTextIcon className="size-3.5" />提示词</> : added.has(item.name) ? <><CheckIcon className="size-3.5" />已加</> : <><PlusIcon className="size-3.5" />加入配方</>}
                      </Button>
                    )}
                    {(hasImg || isText) && (
                      <>
                        <Button size="sm" variant="outline" className="px-2" title="设为头像参考图（三栏主槽位）" onClick={() => setAsSlot(item, 'portrait')}>
                          <UserRoundIcon className="size-3.5" />
                        </Button>
                        <Button size="sm" variant="outline" className="px-2" title="设为服装参考图（三栏主槽位）" onClick={() => setAsSlot(item, 'costume')}>
                          <ShirtIcon className="size-3.5" />
                        </Button>
                        <Button size="sm" variant="outline" className="px-2" title="设为姿势参考图（三栏主槽位）" onClick={() => setAsSlot(item, 'pose')}>
                          <PersonStandingIcon className="size-3.5" />
                        </Button>
                      </>
                    )}
                    <Button size="sm" variant="outline" className="px-2" title="编辑标题/文字/图片" onClick={() => openEdit(item)}>
                      <PencilIcon className="size-3.5" />
                    </Button>
                    {item.caption && !isText && (
                      <Button size="sm" variant="outline" className="px-2" title="文字填入提示词" onClick={() => useText(item)}>提示词</Button>
                    )}
                    {item.caption && (
                      <Button size="sm" variant="ghost" className="px-2" title="复制文字" onClick={() => void copyText(item)}>
                        <CopyIcon className="size-3.5" />
                      </Button>
                    )}
                    {isText ? (
                      <Button size="sm" variant="ghost" className="px-2 text-destructive" title="删除图文" onClick={() => void deleteTextItem(item)}>
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    ) : (
                      <Button size="sm" variant="ghost" className="px-2 text-destructive" title="删除图片" onClick={() => void deleteImageItem(item)}>
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* 统一编辑弹窗 */}
      {edit && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={() => setEdit(null)}>
          <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-2xl border bg-card p-6 shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-semibold">编辑素材</h2>
              <button type="button" onClick={() => setEdit(null)} className="rounded-lg p-1.5 text-muted-foreground hover:bg-accent"><XIcon className="size-5" /></button>
            </div>
            <div className="mt-5 space-y-5">
              {/* 标题 */}
              <div>
                <label className="mb-1.5 block text-sm font-medium">标题</label>
                <Input value={edit.title} onChange={(e) => setEdit({ ...edit, title: e.target.value })} className="h-11" placeholder="给这条素材起个名字" />
                <p className="mt-1 text-xs text-muted-foreground">图片项改名会同时改文件名；文字项改名会同时改配图名。</p>
              </div>

              {/* 已优化标记：保留原词，当前文字作为优化版 */}
              <div className="flex items-center justify-between rounded-xl border bg-muted/20 p-3">
                <div>
                  <div className="flex items-center gap-2 text-sm font-medium">
                    <SparklesIcon className="size-4" />
                    标记为已优化
                  </div>
                  <p className="mt-0.5 text-xs text-muted-foreground">开启后保留原词，当前文字作为优化版；搜索可同时搜到两者。</p>
                </div>
                <Switch
                  checked={edit.optimized}
                  onCheckedChange={(v) => setEdit((prev) => prev ? { ...prev, optimized: v } : prev)}
                />
              </div>

              {/* 图片 + 换图/加图 */}
              <div>
                <label className="mb-1.5 block text-sm font-medium">{edit.item.kind === 'text' ? '配图（可选，不限张数）' : '图片'}</label>
                <div className="grid gap-3 sm:grid-cols-[200px_minmax(0,1fr)]">
                  <div
                    className="flex min-h-36 items-center justify-center overflow-hidden rounded-xl border bg-muted/30"
                    onDragOver={(e: DragEvent<HTMLDivElement>) => { if (e.dataTransfer.types.includes('text/uri-list') || e.dataTransfer.types.includes('text/html') || e.dataTransfer.types.includes('Files')) e.preventDefault() }}
                    onDrop={(e: DragEvent<HTMLDivElement>) => {
                      const file = Array.from(e.dataTransfer.files || []).find((f) => f.type.startsWith('image/'))
                      if (file) {
                        e.preventDefault()
                        setEdit((prev) => prev ? { ...prev, imageFiles: prev.item.kind === 'text' ? [...prev.imageFiles, file] : [file] } : prev)
                        toast.success('已添加图片，保存后生效')
                        return
                      }
                      const url = droppedImageUrl(e.dataTransfer)
                      if (url) { e.preventDefault(); void addEditUrlImage(url) }
                    }}
                  >
                    {edit.item.kind === 'text' ? (
                      <span className="p-3 text-center text-xs text-muted-foreground">
                        {edit.item.url ? `${(edit.item.imageNames?.length || 1)} 张现有配图\n（下方管理）` : '暂无配图'}
                      </span>
                    ) : edit.imageFiles[0] ? (
                      <img src={URL.createObjectURL(edit.imageFiles[0])} alt="新图预览" className="h-40 w-full object-contain" />
                    ) : edit.item.url ? (
                      <img src={edit.item.url} alt="当前图片" className="h-40 w-full object-contain" />
                    ) : (
                      <span className="text-xs text-muted-foreground">暂无图片</span>
                    )}
                  </div>
                  <div className="flex flex-col justify-center gap-2">
                    <input
                      ref={editImageRef}
                      type="file"
                      accept="image/*"
                      multiple={edit.item.kind === 'text'}
                      onChange={(e) => {
                        const added = Array.from(e.target.files || [])
                        setEdit({ ...edit, imageFiles: edit.item.kind === 'text' ? [...edit.imageFiles, ...added] : added.slice(0, 1) })
                        e.target.value = ''
                      }}
                      className="block w-full text-xs text-muted-foreground file:mr-2 file:rounded-lg file:border-0 file:bg-secondary file:px-3 file:py-2 file:text-xs"
                    />
                    <div className="flex items-center gap-1.5">
                      <Input
                        value={editUrl}
                        onChange={(e) => setEditUrl(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter') void addEditUrlImage(editUrl) }}
                        placeholder="粘贴网页图片网址"
                        className="h-8 flex-1 text-xs"
                      />
                      <Button type="button" size="sm" variant="outline" disabled={addingEditUrl || !editUrl.trim()} onClick={() => void addEditUrlImage(editUrl)}>
                        {addingEditUrl ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <PlusIcon className="size-3.5" />}
                        加图
                      </Button>
                    </div>
                    <Button type="button" size="sm" variant="outline" onClick={() => setPickerFor('edit')}>
                      <SparklesIcon className="size-3.5" />
                      从生成记录选图（可多次选）
                    </Button>
                    <p className="text-xs text-muted-foreground">{edit.item.kind === 'text' ? '可上传/贴网址/拖入网页图片/从生成记录选图，多次添加，保存后一起入库；点 × 移除旧图或新加图。' : '可上传本地图片、贴网页图片网址或拖入网页图片替换当前图片（保存后生效）。'}</p>
                  </div>
                </div>
                {edit.item.kind === 'text' && (
                  <div className="mt-2 flex flex-wrap gap-2">
                    {(edit.item.imageNames || []).map((n) => {
                      const removed = edit.removedImages.includes(n)
                      return (
                        <div key={n} className={`relative h-16 w-16 overflow-hidden rounded-lg border ${removed ? 'opacity-30' : ''}`}>
                          <img src={`/userdata/img/${encodeURIComponent(n)}`} alt={n} className="size-full object-cover" />
                          <button type="button" title={removed ? '撤销移除' : '移除此图'} onClick={() => setEdit({ ...edit, removedImages: removed ? edit.removedImages.filter((x) => x !== n) : [...edit.removedImages, n] })} className="absolute top-0.5 right-0.5 rounded bg-black/60 p-0.5 text-white"><XIcon className="size-3" /></button>
                        </div>
                      )
                    })}
                    {edit.imageFiles.map((f, i) => (
                      <div key={`new-${i}`} className="relative h-16 w-16 overflow-hidden rounded-lg border border-primary">
                        <img src={URL.createObjectURL(f)} alt={`新图 ${i + 1}`} className="size-full object-cover" />
                        <span className="absolute bottom-0 left-0 rounded bg-primary/80 px-1 text-[9px] text-white">新</span>
                        <button type="button" title="移除新图" onClick={() => setEdit({ ...edit, imageFiles: edit.imageFiles.filter((_, j) => j !== i) })} className="absolute top-0.5 right-0.5 rounded bg-black/60 p-0.5 text-white"><XIcon className="size-3" /></button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 文字 / 说明 */}
              {edit.optimized && (
                <div>
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <label className="text-sm font-medium">原始关键词（保留）</label>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs"
                      onClick={() => setEdit({ ...edit, text: edit.originalText })}
                    >
                      用原词覆盖当前
                    </Button>
                  </div>
                  <textarea
                    value={edit.originalText}
                    readOnly
                    rows={4}
                    className="w-full resize-y rounded-lg border bg-muted/30 p-3 text-sm leading-relaxed text-muted-foreground"
                  />
                  <p className="mt-1 text-xs text-muted-foreground">原词只读保留；下方写优化版，不会覆盖原词。</p>
                </div>
              )}
              <div>
                <label className="mb-1.5 block text-sm font-medium">
                  {edit.optimized ? '优化后文字（用于提示词/搜索）' : edit.item.kind === 'text' ? '文字内容' : '图片说明'}
                </label>
                <textarea
                  value={edit.text}
                  onChange={(e) => setEdit({ ...edit, text: e.target.value })}
                  rows={8}
                  className="w-full resize-y rounded-lg border bg-background p-3 text-sm leading-relaxed"
                  placeholder={edit.item.kind === 'text' ? '输入或粘贴文字' : '输入这张图片的文字说明'}
                />
              </div>
            </div>

            <div className="mt-6 flex justify-end gap-2 border-t pt-4">
              <Button variant="outline" size="lg" onClick={() => setEdit(null)}>取消</Button>
              <Button size="lg" onClick={() => void saveEdit()} disabled={savingEdit}>
                {savingEdit ? '保存中…' : '保存修改'}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* 从生成记录选配图 */}
      {pickerFor && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4" onClick={() => setPickerFor(null)}>
          <div className="max-h-[86vh] w-full max-w-3xl overflow-y-auto rounded-2xl border bg-card p-6 shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-lg font-semibold">从生成记录选配图</h2>
                <p className="mt-1 text-xs text-muted-foreground">点一张即可选为配图（最多显示 30 条生成记录）</p>
              </div>
              <button type="button" onClick={() => setPickerFor(null)} className="rounded-lg p-1.5 text-muted-foreground hover:bg-accent"><XIcon className="size-5" /></button>
            </div>
            {history.length === 0 ? (
              <div className="mt-8 flex flex-col items-center gap-2 py-10 text-muted-foreground">
                <SparklesIcon className="size-8" />
                <p className="text-sm">还没有生成记录。先在「AI 角色合成台」生成图片后再来选。</p>
              </div>
            ) : (
              <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
                {history.map((h) => (
                  <button
                    key={h.id}
                    type="button"
                    onClick={() => void pickGenerated(h.imageUrl)}
                    className="group overflow-hidden rounded-xl border text-left transition hover:ring-2 hover:ring-primary"
                    title={h.prompt}
                  >
                    <img src={h.imageUrl} alt="生成记录" className="h-32 w-full object-contain" />
                    <div className="p-1.5 text-[10px] text-muted-foreground">
                      {new Date(h.createdAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      <Dialog open={showBatchAdd} onOpenChange={(o) => !savingBatch && setShowBatchAdd(o)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>批量添加关键词</DialogTitle>
          </DialogHeader>
          <p className="text-xs text-muted-foreground">
            每行一个关键词/提示词，一次保存到 NAS 素材库。保存后可在「我的素材」编辑标题、加配图、标记已优化；也可在「批量文生图」里从素材导入。
          </p>
          <Textarea
            value={batchLines}
            onChange={(e) => setBatchLines(e.target.value)}
            rows={14}
            className="font-mono text-xs leading-relaxed"
            placeholder={'写实风格柴犬\n赛博朋克东京夜景\n白色瓷杯静物摄影'}
          />
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">共 {batchLines.split('\n').map((s) => s.trim()).filter(Boolean).length} 条</span>
            <div className="flex gap-2">
              <Button variant="ghost" size="sm" onClick={() => setBatchLines('')} disabled={savingBatch}>清空</Button>
              <Button size="sm" disabled={savingBatch || !batchLines.trim()} onClick={() => void saveBatchKeywords()}>
                <ListPlusIcon className="mr-1 size-3.5" />
                {savingBatch ? '保存中…' : '批量保存'}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}
