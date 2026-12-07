import { useQueryClient } from '@tanstack/react-query'
import { Link, useLocation } from '@tanstack/react-router'
import { CopyIcon, DicesIcon, LoaderCircleIcon, PersonStandingIcon, ShirtIcon, SparklesIcon, Trash2Icon, UserRoundIcon, XIcon } from 'lucide-react'
import { toast } from '@/lib/notifications'
import { costumesQuery, portraitsQuery, posesQuery } from '@/api/gallery'
import { poseThumbPath, referenceImageUrl } from '@/lib/recipeImages'
import { workflowIdentity } from '@/lib/comfyWorkflowParameters'
import { Button } from '@/components/ui/button'
import { buildRecipePrompt } from '@/services/aiGenerator'
import { useStudio } from '@/store/studioStore'

export function RecipeDock() {
  const { pathname } = useLocation()
  const { recipe, apiConfig, isGenerating, batchProgress, cancelBatch, setPortrait, setCostume, setPose, toggleRecipePoseDepth, clearRecipe, randomizeRecipe, startGeneration, updateApiConfig } = useStudio()
  const qc = useQueryClient()
  const extraCount = (recipe.extraImages || []).length
  const workflowImages = apiConfig.activeProvider === 'comfyui' && recipe.workflowImagesIdentity === workflowIdentity(apiConfig.comfyuiParams.workflowJson) ? Object.values(recipe.workflowImages || {}) : []
  const count = [recipe.portrait, recipe.costume, recipe.pose].filter(Boolean).length + extraCount + workflowImages.length

  // 在合成台、设置页、指南页隐藏底部悬浮栏，避免与页面内组件重复
  if (pathname.startsWith('/studio') || pathname.startsWith('/settings') || pathname.startsWith('/guide')) {
    return null
  }

  const handleRandom = async () => {
    const [posesRes, costumes, portraits] = await Promise.all([
      qc.ensureQueryData(posesQuery),
      qc.ensureQueryData(costumesQuery),
      qc.ensureQueryData(portraitsQuery),
    ])
    randomizeRecipe({
      poses: posesRes.items,
      costumes,
      portraits,
    })
  }

  const handleCopyPrompt = async () => {
    const text = buildRecipePrompt(recipe, apiConfig.stylePreset, workflowImages)
    await navigator.clipboard.writeText(text)
    toast.success('已复制提示词')
  }

  return (
    <div className="sticky bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-30 mx-auto mt-4 w-full max-w-5xl [@media(max-height:30rem)]:static">
      <div className="flex flex-col gap-2 rounded-2xl border border-border/80 bg-card/95 p-2 shadow-lg backdrop-blur-md @3xl/main:flex-row @3xl/main:items-center @3xl/main:justify-between sm:px-3.5 sm:py-2.5">
        <div className="grid min-w-0 max-w-full flex-1 grid-cols-3 gap-1.5 sm:gap-2">
          {/* Slot 1: Portrait */}
          <div className="relative flex min-w-0 flex-col items-start gap-1.5 rounded-lg bg-muted/70 p-1 @md/main:flex-row @md/main:items-center sm:gap-1.5 sm:p-1.5">
            {recipe.portrait ? (
              <>
                <img
                  src={referenceImageUrl(recipe.portrait.缩略图)}
                  alt={recipe.portrait.标题}
                  className="h-7 w-6 shrink-0 rounded object-cover sm:h-8 sm:w-7"
                />
                <div className="min-w-0 max-w-full flex-1">
                  <div className="truncate text-[11px] font-medium sm:text-xs">{recipe.portrait.发型名称}</div>
                </div>
                <button
                  type="button"
                  aria-label="清除人像参考图"
                  onClick={() => setPortrait(null)}
                  className="absolute top-1 right-1 shrink-0 rounded-full p-0.5 text-muted-foreground hover:text-foreground @md/main:static"
                >
                  <XIcon className="size-3" />
                </button>
              </>
            ) : (
              <Link to="/portraits" className="flex min-w-0 max-w-full flex-1 items-center gap-1.5 text-muted-foreground hover:text-foreground">
                <div className="flex h-7 w-6 shrink-0 items-center justify-center rounded bg-background/80 sm:h-8 sm:w-7">
                  <UserRoundIcon className="size-3" />
                </div>
                <span className="truncate text-[11px] sm:text-xs">人像</span>
              </Link>
            )}
          </div>

          {/* Slot 2: Costume */}
          <div className="relative flex min-w-0 flex-col items-start gap-1.5 rounded-lg bg-muted/70 p-1 @md/main:flex-row @md/main:items-center sm:gap-1.5 sm:p-1.5">
            {recipe.costume ? (
              <>
                <img
                  src={referenceImageUrl(recipe.costume.缩略图)}
                  alt={recipe.costume.服装名称}
                  className="h-7 w-6 shrink-0 rounded object-cover sm:h-8 sm:w-7"
                />
                <div className="min-w-0 max-w-full flex-1">
                  <div className="truncate text-[11px] font-medium sm:text-xs">{recipe.costume.服装名称}</div>
                </div>
                <button
                  type="button"
                  aria-label="清除服装参考图"
                  onClick={() => setCostume(null)}
                  className="absolute top-1 right-1 shrink-0 rounded-full p-0.5 text-muted-foreground hover:text-foreground @md/main:static"
                >
                  <XIcon className="size-3" />
                </button>
              </>
            ) : (
              <Link to="/costumes" className="flex min-w-0 max-w-full flex-1 items-center gap-1.5 text-muted-foreground hover:text-foreground">
                <div className="flex h-7 w-6 shrink-0 items-center justify-center rounded bg-background/80 sm:h-8 sm:w-7">
                  <ShirtIcon className="size-3" />
                </div>
                <span className="truncate text-[11px] sm:text-xs">服装</span>
              </Link>
            )}
          </div>

          {/* Slot 3: Pose */}
          <div className="relative flex min-w-0 flex-col items-start gap-1.5 rounded-lg bg-muted/70 p-1 @md/main:flex-row @md/main:items-center sm:gap-1.5 sm:p-1.5">
            {recipe.pose ? (
              <>
                <img
                  src={referenceImageUrl(poseThumbPath(recipe.pose))}
                  alt={recipe.pose.姿势名称}
                  className="h-7 w-6 shrink-0 rounded object-cover sm:h-8 sm:w-7"
                />
                <div className="min-w-0 max-w-full flex-1">
                  <div className="truncate text-[11px] font-medium sm:text-xs" title={recipe.pose.姿势名称}>{recipe.pose.姿势名称}</div>
                  {recipe.pose.source !== 'upload' && (
                    <button
                      type="button"
                      onClick={toggleRecipePoseDepth}
                      className="mt-0.5 inline-flex items-center gap-1 rounded bg-background/80 px-1 py-0.5 text-[10px] leading-none text-muted-foreground hover:text-foreground"
                    >
                      <span className={!recipe.pose.useDepth ? 'font-semibold text-foreground' : ''}>白模</span>
                      <span>/</span>
                      <span className={recipe.pose.useDepth ? 'font-semibold text-primary' : ''}>深度</span>
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  aria-label="清除姿势参考图"
                  onClick={() => setPose(null)}
                  className="absolute top-1 right-1 shrink-0 rounded-full p-0.5 text-muted-foreground hover:text-foreground @md/main:static"
                >
                  <XIcon className="size-3" />
                </button>
              </>
            ) : (
              <Link to="/poses" className="flex min-w-0 max-w-full flex-1 items-center gap-1.5 text-muted-foreground hover:text-foreground">
                <div className="flex h-7 w-6 shrink-0 items-center justify-center rounded bg-background/80 sm:h-8 sm:w-7">
                  <PersonStandingIcon className="size-3" />
                </div>
                <span className="truncate text-[11px] sm:text-xs">姿势</span>
              </Link>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <Button variant="outline" size="sm" className="h-8 px-2.5 text-xs" onClick={handleRandom}>
            <DicesIcon className="size-3" />
            随机
          </Button>
          {batchProgress ? (
            <button
              type="button"
              onClick={() => void cancelBatch()}
              className="flex items-center gap-2 rounded-lg border border-primary/40 bg-primary/10 px-2.5 py-1 hover:bg-destructive/10"
              title="批量任务在 NAS 后台运行，可关浏览器；点此停止"
            >
              <LoaderCircleIcon className="size-3.5 animate-spin text-primary" />
              <span className="text-[11px] text-muted-foreground">批量（点停止）</span>
              <span className="text-sm font-semibold tabular-nums text-primary">{batchProgress.done}</span>
              <span className="text-[11px] text-muted-foreground">/ {batchProgress.total}</span>
              <span className="h-1.5 w-14 overflow-hidden rounded-full bg-muted">
                <span className="block h-full rounded-full bg-primary transition-all" style={{ width: `${Math.round(batchProgress.done / Math.max(1, batchProgress.total) * 100)}%` }} />
              </span>
              {batchProgress.failed > 0 && <span className="text-[11px] text-destructive">失败 {batchProgress.failed}</span>}
            </button>
          ) : (
            <>
              <div className="flex items-center gap-0.5 rounded-lg border bg-background/60 p-0.5" title="生成数量">
                {[1, 2, 4, 8, 16, 32].map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => updateApiConfig({ imageCount: n })}
                    className={`h-6 min-w-6 rounded px-1 text-[10px] font-medium transition-colors ${
                      (apiConfig.imageCount || 1) === n
                        ? 'bg-primary text-primary-foreground'
                        : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                    }`}
                  >
                    {n}
                  </button>
                ))}
              </div>
              {count > 0 && (
                <>
                  <Button variant="outline" size="sm" className="h-8 px-2.5 text-xs" aria-label="复制提示词" onClick={handleCopyPrompt}>
                    <CopyIcon className="size-3" />
                    <span className="hidden md:inline">复制词</span>
                  </Button>
                  <Button variant="ghost" size="icon" className="size-8" aria-label="清空参考图" onClick={clearRecipe}>
                    <Trash2Icon className="size-3" />
                  </Button>
                </>
              )}
              <Button
                size="sm"
                className="h-8 px-3 text-xs"
                disabled={isGenerating}
                onClick={() => void startGeneration()}
                title="直接开始生成，无需跳转到合成台"
              >
                {isGenerating ? (
                  <>
                    <LoaderCircleIcon className="size-3 animate-spin" />
                    生成中…
                  </>
                ) : (
                  <>
                    <SparklesIcon className="size-3" />
                    合成 ({count})
                  </>
                )}
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
