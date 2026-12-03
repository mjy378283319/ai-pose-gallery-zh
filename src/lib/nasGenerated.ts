// 生成图落盘 NAS：浏览器只保留 /userdata/generated/img/<name> 轻量 URL，
// 图片本体与配方快照都写在 NAS 挂载卷的 userdata/generated 目录。
export interface NasGeneratedItem {
  name: string
  url: string
  createdAt: number
  prompt: string
  model: string
  provider: string
  recipeSummary: string
  tags: string[]
  size: number
}

export interface NasGeneratedMeta {
  prompt?: string
  model?: string
  provider?: string
  recipeSummary?: string
  tags?: string[]
  createdAt?: number
}

async function jsonOrNull<T>(res: Response): Promise<T | null> {
  try { return (await res.json()) as T } catch { return null }
}

export async function saveGeneratedToNas(
  dataUrl: string,
  meta: NasGeneratedMeta,
  snapshot?: unknown,
): Promise<NasGeneratedItem | null> {
  if (!dataUrl.startsWith('data:image/')) return null
  try {
    const res = await fetch('/userdata/generated/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: dataUrl, meta, snapshot }),
    })
    if (!res.ok) return null
    const out = await jsonOrNull<{ ok?: boolean } & NasGeneratedItem>(res)
    return out?.ok && out.name && out.url ? out : null
  } catch {
    return null
  }
}

export async function listNasGenerated(): Promise<NasGeneratedItem[]> {
  try {
    const res = await fetch('/userdata/generated/list')
    if (!res.ok) return []
    const out = await jsonOrNull<{ ok?: boolean; items?: NasGeneratedItem[] }>(res)
    return Array.isArray(out?.items) ? out.items : []
  } catch {
    return []
  }
}

export async function deleteNasGenerated(name: string): Promise<boolean> {
  try {
    const res = await fetch(`/userdata/generated?name=${encodeURIComponent(name)}`, { method: 'DELETE' })
    return res.ok
  } catch {
    return false
  }
}

export async function updateNasGeneratedMeta(name: string, meta: NasGeneratedMeta): Promise<boolean> {
  try {
    const res = await fetch('/userdata/generated/meta', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, meta }),
    })
    return res.ok
  } catch {
    return false
  }
}
