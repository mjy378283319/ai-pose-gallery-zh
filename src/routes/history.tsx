import { createFileRoute } from '@tanstack/react-router'
import { DownloadIcon, HardDriveDownloadIcon, LoaderCircleIcon, RefreshCwIcon, SearchIcon, SparklesIcon, TagIcon, Trash2Icon, XIcon } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { PageHeader } from '@/components/common/PageHeader'
import { ImageViewer } from '@/components/common/ImageViewer'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { toast } from '@/lib/notifications'
import { deleteNasGenerated, listNasGenerated, updateNasGeneratedMeta, type NasGeneratedItem } from '@/lib/nasGenerated'
import { useStudio } from '@/store/studioStore'
import type { GenerationHistoryItem, ImageProviderId } from '@/types/gallery'

export const Route = createFileRoute('/history')({
  staticData: { title: '生成历史' },
  component: HistoryPage,
})

function HistoryPage() {
  const { history, removeHistoryItem, clearHistory, migrateHistoryToNas, setCustomPrompt, updateHistoryTags, extractKeywords } = useStudio()
  const [query, setQuery] = useState('')
  const [activeTag, setActiveTag] = useState<string | null>(null)
  const [zoomUrl, setZoomUrl] = useState<string | null>(null)
  const [tagEdit, setTagEdit] = useState<GenerationHistoryItem | null>(null)
  const [tagDraft, setTagDraft] = useState('')
  const [extractingId, setExtractingId] = useState<string | null>(null)
  const [nasItems, setNasItems] = useState<NasGeneratedItem[]>([])
  const [nasLoading, setNasLoading] = useState(true)

  const loadNas = useCallback(async () => {
    setNasLoading(true)
    setNasItems(await listNasGenerated())
    setNasLoading(false)
  }, [])
  useEffect(() => { void loadNas() }, [loadNas])

  // 合并浏览器索引与 NAS 全量索引：按 nasName 去重，NAS 记录按文件名为 id。
  // 这样换浏览器/设备也能看到 NAS 上所有生成图。
  const allItems = useMemo(() => {
    const seen = new Set(history.map((h) => h.nasName).filter(Boolean) as string[])
    const nasOnly: GenerationHistoryItem[] = nasItems
      .filter((n) => !seen.has(n.name))
      .map((n) => ({
        id: `nas:${n.name}`,
        createdAt: n.createdAt,
        provider: (n.provider || 'comfyui') as ImageProviderId,
        model: n.model || 'ComfyUI',
        prompt: n.prompt || '',
        imageUrl: n.url,
        nasName: n.name,
        recipeSummary: n.recipeSummary || n.prompt.slice(0, 40) || 'NAS 生成图',
        tags: n.tags || [],
      }))
    return [...history, ...nasOnly].sort((a, b) => b.createdAt - a.createdAt)
  }, [history, nasItems])

  // 所有出现过的标签（去重）
  const allTags = useMemo(() => {
    const set = new Set<string>()
    allItems.forEach((h) => h.tags?.forEach((t) => set.add(t)))
    return Array.from(set).sort()
  }, [allItems])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return allItems.filter((h) => {
      if (activeTag && !h.tags?.includes(activeTag)) return false
      if (!q) return true
      return [h.recipeSummary, h.prompt, h.model, ...(h.tags || [])].some((s) => s?.toLowerCase().includes(q))
    })
  }, [allItems, query, activeTag])

  const openTagEdit = (item: GenerationHistoryItem) => {
    setTagEdit(item)
    setTagDraft((item.tags || []).join(', '))
  }
  const persistTags = (item: GenerationHistoryItem, tags: string[]) => {
    if (item.nasName && item.id.startsWith('nas:')) {
      void updateNasGeneratedMeta(item.nasName, { tags, prompt: item.prompt, recipeSummary: item.recipeSummary }).then((ok) => {
        if (!ok) return toast.error('NAS 标签保存失败')
        setNasItems((prev) => prev.map((n) => n.name === item.nasName ? { ...n, tags } : n))
        toast.success('关键词已保存到 NAS')
      })
    } else {
      updateHistoryTags(item.id, tags)
    }
  }
  const saveTags = () => {
    if (!tagEdit) return
    const tags = tagDraft.split(/[,，]/).map((s) => s.trim()).filter(Boolean)
    persistTags(tagEdit, Array.from(new Set(tags)))
    setTagEdit(null)
  }
  const autoExtract = async (item: GenerationHistoryItem) => {
    if (extractingId) return
    setExtractingId(item.id)
    try {
      const tags = await extractKeywords(item.imageUrl)
      if (!tags.length) { toast.error('没识别出关键词'); return }
      const merged = Array.from(new Set([...(item.tags || []), ...tags]))
      persistTags(item, merged)
      toast.success(`识别出 ${tags.length} 个关键词：${tags.slice(0, 5).join('、')}`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '识别失败')
    } finally {
      setExtractingId(null)
    }
  }
  const removeItem = (item: GenerationHistoryItem) => {
    if (item.nasName && item.id.startsWith('nas:')) {
      void deleteNasGenerated(item.nasName).then((ok) => {
        if (!ok) return toast.error('删除失败')
        setNasItems((prev) => prev.filter((n) => n.name !== item.nasName))
        toast.success('已删除该条 NAS 记录')
      })
    } else {
      removeHistoryItem(item.id)
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="生成历史"
        description={`共 ${allItems.length} 条（浏览器 ${history.length} · NAS ${nasItems.length}）。列表合并本机与 NAS 全量索引，换浏览器/设备也能看到 NAS 上所有生成图。可打标签、筛选、复用提示词、下载或删除。`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="ghost" size="sm" onClick={() => void loadNas()} title="重新读取 NAS 生成图索引">
              <RefreshCwIcon className="size-3.5" />
              刷新 NAS
            </Button>
            <div className="relative">
              <SearchIcon className="absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索说明/提示词/模型/标签"
                className="h-9 w-56 pl-8 text-xs"
              />
            </div>
            {history.some((h) => !h.nasName && h.imageUrl.startsWith('data:')) && (
              <Button variant="outline" size="sm" onClick={() => void migrateHistoryToNas()} title="把旧版存在浏览器里的图片传到 NAS，释放浏览器空间">
                <HardDriveDownloadIcon className="size-3.5" />
                迁移旧图到 NAS
              </Button>
            )}
            {history.length > 0 && (
              <Button variant="ghost" size="sm" onClick={clearHistory}>
                <Trash2Icon className="size-3.5" />
                清空全部
              </Button>
            )}
          </div>
        }
      />

      {/* 标签筛选条 */}
      {allTags.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 rounded-xl border bg-muted/30 px-3 py-2">
          <TagIcon className="size-3.5 text-muted-foreground" />
          <button
            type="button"
            onClick={() => setActiveTag(null)}
            className={`h-6 rounded-full border px-2 text-[11px] transition ${activeTag === null ? 'border-primary bg-primary text-primary-foreground' : 'bg-background hover:bg-accent'}`}
          >
            全部
          </button>
          {allTags.map((tag) => (
            <button
              key={tag}
              type="button"
              onClick={() => setActiveTag(activeTag === tag ? null : tag)}
              className={`h-6 rounded-full border px-2 text-[11px] transition ${activeTag === tag ? 'border-primary bg-primary text-primary-foreground' : 'bg-background hover:bg-accent'}`}
            >
              {tag}
            </button>
          ))}
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="flex min-h-56 flex-col items-center justify-center gap-2 rounded-2xl border border-dashed text-center text-muted-foreground">
          <span className="text-sm">{nasLoading ? '正在读取 NAS 索引…' : allItems.length === 0 ? '还没有生成记录' : '没有匹配的记录'}</span>
          <span className="text-xs">在「AI 角色合成台」生成图片后会自动保存在这里</span>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
          {filtered.map((h) => (
            <div key={h.id} className="group flex flex-col overflow-hidden rounded-2xl border bg-muted/20 p-2">
              <div className="relative aspect-3/4 overflow-hidden rounded-xl bg-muted">
                <button type="button" aria-label={`查看记录：${h.recipeSummary}`} onClick={() => setZoomUrl(h.imageUrl)} className="block h-full w-full cursor-zoom-in">
                  <img src={h.imageUrl} alt={h.recipeSummary} className="h-full w-full object-cover transition group-hover:scale-105" />
                  <span className="absolute bottom-1.5 left-1.5 max-w-[calc(100%-12px)] truncate rounded-md bg-black/70 px-1.5 py-0.5 font-mono text-[10px] text-white">{h.model}</span>
                  <span className={`absolute top-1.5 left-1.5 rounded-md px-1.5 py-0.5 text-[10px] ${h.nasName ? 'bg-emerald-600/85 text-white' : 'bg-amber-600/85 text-white'}`}>
                    {h.nasName ? 'NAS' : '浏览器'}
                  </span>
                </button>
                <button type="button" onClick={() => removeItem(h)} title="删除此记录" className="absolute top-1.5 right-1.5 rounded-full bg-black/65 p-1 text-white opacity-85 transition hover:bg-destructive hover:opacity-100">
                  <XIcon className="size-3" />
                </button>
              </div>
              <div className="mt-2 space-y-1 px-0.5">
                <div className="truncate text-xs font-medium" title={h.recipeSummary}>{h.recipeSummary}</div>
                <div className="font-mono text-[10px] text-muted-foreground">{new Date(h.createdAt).toLocaleString('zh-CN')}</div>
                {/* 关键词标签 */}
                <div className="flex flex-wrap items-center gap-1">
                  {(h.tags || []).map((t) => (
                    <button key={t} type="button" onClick={() => setActiveTag(t)} className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] text-primary transition hover:bg-primary/20">{t}</button>
                  ))}
                  <button type="button" onClick={() => openTagEdit(h)} title="编辑关键词" className="flex items-center gap-0.5 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground transition hover:bg-accent">
                    <TagIcon className="size-2.5" />
                    {h.tags?.length ? '编辑' : '加标签'}
                  </button>
                  <button type="button" disabled={extractingId === h.id} onClick={() => void autoExtract(h)} title="用 AI 识别图片自动生成关键词" className="flex items-center gap-0.5 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] text-primary transition hover:bg-primary/20 disabled:opacity-50">
                    {extractingId === h.id ? <LoaderCircleIcon className="size-2.5 animate-spin" /> : <SparklesIcon className="size-2.5" />}
                    {extractingId === h.id ? '识别中' : 'AI提取'}
                  </button>
                </div>
                <div className="grid grid-cols-2 gap-1 pt-0.5">
                  <button
                    type="button"
                    onClick={() => { setCustomPrompt(h.prompt); window.location.href = '/studio'; toast.success('已恢复该图提示词') }}
                    className="flex h-7 items-center justify-center rounded-lg bg-muted text-[11px] font-medium whitespace-nowrap transition hover:bg-muted/70"
                  >
                    复用词
                  </button>
                  <a href={h.imageUrl} download={`character-${h.id}.png`} className="flex h-7 items-center justify-center rounded-lg bg-primary/10 text-[11px] font-medium whitespace-nowrap text-primary transition hover:bg-primary/20">
                    <DownloadIcon className="mr-1 size-3" />
                    下载
                  </a>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      <ImageViewer imageUrl={zoomUrl || ''} open={Boolean(zoomUrl)} onOpenChange={(o) => !o && setZoomUrl(null)} />

      {/* 关键词编辑弹窗 */}
      <Dialog open={tagEdit !== null} onOpenChange={(o) => !o && setTagEdit(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="text-base">编辑关键词标签</DialogTitle>
          </DialogHeader>
          <p className="text-xs text-muted-foreground">用逗号分隔多个关键词，例如：狐耳, 巫女, 红色, 坐姿。之后可按标签筛选好图。</p>
          <Input
            value={tagDraft}
            onChange={(e) => setTagDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') saveTags() }}
            placeholder="狐耳, 巫女, 红色, 坐姿"
            className="text-sm"
            autoFocus
          />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setTagEdit(null)}>取消</Button>
            <Button size="sm" onClick={saveTags}>保存</Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
