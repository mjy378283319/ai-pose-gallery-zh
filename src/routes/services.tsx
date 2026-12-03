import { createFileRoute } from '@tanstack/react-router'
import { ActivityIcon, CpuIcon, LoaderCircleIcon, PlayIcon, RefreshCwIcon, ServerIcon, SquareIcon, TriangleAlertIcon } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { PageHeader } from '@/components/common/PageHeader'
import { Button } from '@/components/ui/button'
import { toast } from '@/lib/notifications'

export const Route = createFileRoute('/services')({
  staticData: { title: '服务控制台' },
  component: ServicesPage,
})

type SvcState = 'on' | 'off' | 'ext' | 'paused' | 'unknown'
interface SvcStatus {
  comfyui: { state: SvcState; port: boolean; detail: unknown }
  bridge: { state: SvcState; remote: boolean }
}
interface LogLine { t: string; lvl: string; msg: string }

async function command(action: string): Promise<any> {
  const res = await fetch('/api/bridge/command', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`)
  return data
}

function StateBadge({ state, extra }: { state: SvcState; extra?: string }) {
  const map: Record<SvcState, { label: string; cls: string }> = {
    on: { label: '运行中', cls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400' },
    ext: { label: '运行中(外部)', cls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400' },
    off: { label: '已停止', cls: 'bg-muted text-muted-foreground' },
    paused: { label: '已暂停', cls: 'bg-amber-500/15 text-amber-600 dark:text-amber-400' },
    unknown: { label: '未知', cls: 'bg-muted text-muted-foreground' },
  }
  const m = map[state] || map.unknown
  return <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${m.cls}`}>{m.label}{extra ? ` · ${extra}` : ''}</span>
}

function ServiceRow({
  title, desc, state, extra, busy, onStart, onStop, onRestart,
}: {
  title: string; desc: string; state: SvcState; extra?: string; busy: boolean
  onStart?: () => void; onStop?: () => void; onRestart?: () => void
}) {
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-xl border bg-muted/20 p-3.5">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold">{title}</span>
          <StateBadge state={state} extra={extra} />
        </div>
        <p className="mt-0.5 text-xs text-muted-foreground">{desc}</p>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {onStart && <Button size="sm" disabled={busy} onClick={onStart}><PlayIcon className="size-3.5" />开启</Button>}
        {onRestart && <Button size="sm" variant="outline" disabled={busy} onClick={onRestart}><RefreshCwIcon className="size-3.5" />重启</Button>}
        {onStop && <Button size="sm" variant="destructive" disabled={busy} onClick={onStop}><SquareIcon className="size-3.5" />关闭</Button>}
      </div>
    </div>
  )
}

interface ComfyTarget {
  target: 'local' | 'remote'
  remote: string
  local: string
  bridge: boolean
}

function ServicesPage() {
  const [status, setStatus] = useState<SvcStatus | null>(null)
  const [logs, setLogs] = useState<LogLine[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [comfyTarget, setComfyTarget] = useState<ComfyTarget | null>(null)
  const [switching, setSwitching] = useState(false)

  const loadTarget = useCallback(async () => {
    try {
      const r = await fetch('/api/comfy/target')
      if (r.ok) setComfyTarget(await r.json())
    } catch { /* 忽略 */ }
  }, [])

  const switchTarget = async (target: 'local' | 'remote') => {
    if (target === comfyTarget?.target) return
    setSwitching(true)
    try {
      const r = await fetch('/api/comfy/target', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target }),
      })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(d?.error?.message || `HTTP ${r.status}`)
      setComfyTarget((prev) => prev ? { ...prev, target } : prev)
      toast.success(target === 'local' ? '已切换到本机 A3000m（ComfyUI 需已启动）' : '已切换到 B 房 4060')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '切换失败')
    } finally {
      setSwitching(false)
    }
  }

  const refresh = useCallback(async () => {
    try {
      const [s, l] = await Promise.all([command('status'), command('logs')])
      setStatus(s?.status || null)
      setLogs(Array.isArray(l?.logs) ? l.logs.slice(-80).reverse() : [])
      setError('')
    } catch (e) {
      setError(e instanceof Error ? e.message : '状态获取失败')
    }
  }, [])

  useEffect(() => {
    void refresh()
    void loadTarget()
    const t = setInterval(() => void refresh(), 5000)
    return () => clearInterval(t)
  }, [refresh, loadTarget])

  const run = async (action: string, label: string) => {
    setBusy(action)
    try {
      const r = await command(action)
      toast.success(r?.message || r?.result?.message || `${label} 完成`)
      await refresh()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : `${label} 失败`)
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="服务控制台"
        description="切换生图引擎（本机 A3000m / B 房 4060），并一处开关 B 房电脑的 ComfyUI / 桥接转发。"
        actions={<Button size="sm" variant="outline" onClick={() => void refresh()}><RefreshCwIcon className="size-3.5" />刷新</Button>}
      />

      {error && (
        <div className="flex items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
          <TriangleAlertIcon className="size-4" />
          {error}（B 房服务管理器未启动或远程断开）
        </div>
      )}

      {/* 生图引擎切换：独立于 bridge，bridge 离线也能切 */}
      <div className="rounded-xl border bg-muted/20 p-3.5">
        <div className="flex flex-wrap items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <CpuIcon className="size-4" />
              <span className="text-sm font-semibold">生图引擎</span>
              {comfyTarget && (
                <span className="rounded-full bg-primary/15 px-2.5 py-0.5 text-xs font-semibold text-primary">
                  当前：{comfyTarget.target === 'local' ? '本机 A3000m' : 'B 房 4060'}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              切到本机走 NAS 显卡（需 ComfyUI 容器已启动）；切回 B 房走桥接（frp 已删，桥接是 B 房唯一通道）。切换立即生效。
              <br />注意：生成图存 NAS 是浏览器直传应用接口，与这里选的通道无关；这里只决定「用哪张卡生图」。
            </p>
          </div>
          <div className="flex gap-1.5">
            <Button
              size="sm"
              variant={comfyTarget?.target === 'remote' ? 'default' : 'outline'}
              disabled={switching || !comfyTarget}
              onClick={() => void switchTarget('remote')}
            >
              <ServerIcon className="size-3.5" />B 房 4060
            </Button>
            <Button
              size="sm"
              variant={comfyTarget?.target === 'local' ? 'default' : 'outline'}
              disabled={switching || !comfyTarget}
              onClick={() => void switchTarget('local')}
            >
              <CpuIcon className="size-3.5" />本机 A3000m
            </Button>
          </div>
        </div>
        {comfyTarget && (
          <div className="mt-2 space-y-1.5 border-t pt-2">
            <div className={`flex items-start gap-2 rounded-lg px-2.5 py-2 text-xs ${
              comfyTarget.target === 'local' || (comfyTarget.target === 'remote' && (comfyTarget.bridge || comfyTarget.remote))
                ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                : 'bg-amber-500/10 text-amber-700 dark:text-amber-400'
            }`}>
              <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
              <span>
                {comfyTarget.target === 'local'
                  ? `通道：本机 GPU 直通 → ${comfyTarget.local}。需 NAS 上 ComfyUI 容器已启动。`
                  : comfyTarget.bridge
                    ? '通道：B 房桥接（B 房电脑主动出站轮询 NAS）。需在 B 房启动 ComfyUI-Console.exe 并开启桥接。'
                    : comfyTarget.remote
                      ? `通道：远端直连 → ${comfyTarget.remote}。需该地址从 NAS 可达。`
                      : '当前无可用通道：B 房桥接未启用、也未配置远端直连地址。请到 B 房开启桥接，或在配置里填 COMFYUI_URL；本机 A3000m 装好后可直接切到本机。'}
              </span>
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-0.5 font-mono text-[10px] text-muted-foreground">
              <span>remote → {comfyTarget.remote || 'bridge'}</span>
              <span>local → {comfyTarget.local}</span>
              <span>bridge {comfyTarget.bridge ? '已启用' : '未启用'}</span>
            </div>
          </div>
        )}
      </div>

      {!status && !error && (
        <div className="flex items-center justify-center gap-2 rounded-xl border py-12 text-sm text-muted-foreground">
          <LoaderCircleIcon className="size-4 animate-spin" />正在读取服务状态…
        </div>
      )}

      {status && (
        <div className="space-y-2.5">
          <ServiceRow
            title="ComfyUI (4060)"
            desc="生图引擎，监听 127.0.0.1:8188。开启/重启/关闭由本机控制器执行。"
            state={status.comfyui?.state || 'unknown'}
            extra={status.comfyui?.port ? '端口可达' : undefined}
            busy={busy !== null}
            onStart={() => void run('comfy_start', '开启 ComfyUI')}
            onRestart={() => void run('comfy_restart', '重启 ComfyUI')}
            onStop={() => void run('comfy_stop', '关闭 ComfyUI')}
          />
          <ServiceRow
            title="Bridge 任务转发"
            desc="手机→4060 的生图通道。暂停后进程仍在，可随时远程恢复；暂停期间生图请求会快速失败。"
            state={status.bridge?.state || 'unknown'}
            extra={status.bridge?.remote ? '已连接远程' : '远程离线'}
            busy={busy !== null}
            onStart={() => void run('agent_resume', '恢复桥接')}
            onStop={() => void run('agent_pause', '暂停桥接')}
          />
        </div>
      )}

      <div className="rounded-xl border">
        <div className="flex items-center gap-2 border-b px-3.5 py-2.5 text-sm font-semibold">
          <ActivityIcon className="size-4" />实时日志
        </div>
        <div className="max-h-72 overflow-y-auto p-3 font-mono text-[11px] leading-relaxed">
          {logs.length === 0 ? (
            <p className="text-muted-foreground">暂无日志</p>
          ) : logs.map((l, i) => (
            <div key={i} className="flex gap-2">
              <span className="shrink-0 text-muted-foreground/60">{l.t}</span>
              <span className={l.lvl === 'err' ? 'text-red-500' : l.lvl === 'warn' ? 'text-amber-500' : ''}>{l.msg}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
