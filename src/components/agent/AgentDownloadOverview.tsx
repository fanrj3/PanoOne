import { Fragment, Suspense, lazy, useMemo, useState } from 'react';
import { CircleAlert, FolderOpen, Image, Info, ListChecks, RefreshCw } from 'lucide-react';
import type { Locale } from '@/i18n';
import type { AgentDownloadOverviewData } from '@/lib/agentDownloadOverview';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemSeparator, ItemTitle } from '@/components/ui/item';
import { BandSkeleton as Skeleton, BusyIcon } from '../feedback/LoadingStates';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import './agent-download-overview.css';

const AgentDownloadMap = lazy(() => import('./AgentDownloadMap').then(module => ({ default: module.AgentDownloadMap })));

type Props = {
  data?: AgentDownloadOverviewData;
  language: Locale;
  loading?: boolean;
  error?: string;
  onRetry?(): void;
  onOpenOutput?(path: string): void | Promise<void>;
  onOpenActivity?(): void;
};
function words(language: Locale) { return (zh: string, en: string, es: string, ja: string) => ({ zh, en, es, ja }[language]); }

export function AgentDownloadOverview({ data, language, loading = false, error, onRetry, onOpenOutput, onOpenActivity }: Props) {
  const t = words(language);
  const locale = { zh: 'zh-CN', en: 'en-US', es: 'es-ES', ja: 'ja-JP' }[language];
  const number = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const decimal = useMemo(() => new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }), [locale]);
  const date = useMemo(() => new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }), [locale]);
  const [opening, setOpening] = useState('');
  const [actionError, setActionError] = useState(false);
  const pending = loading && !data;
  const unavailable = Boolean(error && !data);
  const notVerified = t('未核验', 'Not verified', 'Sin verificar', '未検証');
  const bytes = (value: number | null | undefined) => {
    if (value === null || value === undefined) return '—';
    let result = value, unit = 0;
    while (result >= 1024 && unit < 4) { result /= 1024; unit++; }
    return `${decimal.format(result)} ${['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit]}`;
  };
  const count = (value: number | null | undefined) => value === null || value === undefined ? '—' : number.format(value);
  const recordedStatus = (state: string) => ({
    complete: t('完成记录', 'Recorded complete', 'Finalizada en el registro', '完了の記録'), completed: t('完成记录', 'Recorded complete', 'Finalizada en el registro', '完了の記録'),
    running: t('运行记录', 'Recorded running', 'En curso en el registro', '実行中の記録'), inProgress: t('运行记录', 'Recorded running', 'En curso en el registro', '実行中の記録'),
    queued: t('排队记录', 'Recorded queued', 'En cola en el registro', '待機中の記録'), failed: t('失败记录', 'Recorded failed', 'Fallida en el registro', '失敗の記録'),
    completed_with_errors: t('部分失败记录', 'Recorded partial failure', 'Errores parciales en el registro', '一部失敗の記録'),
    error: t('失败记录', 'Recorded failed', 'Fallida en el registro', '失敗の記録'), cancelled: t('取消记录', 'Recorded cancelled', 'Cancelada en el registro', '中止の記録'),
  }[state] || t('本地产出', 'Local output', 'Resultado local', 'ローカルの成果'));
  async function openOutput(path: string) {
    if (!onOpenOutput || opening) return;
    setOpening(path); setActionError(false);
    try { await onOpenOutput(path); } catch { setActionError(true); } finally { setOpening(''); }
  }
  const statistic = (key: string, label: string, value: string, description: string) => <Tooltip key={key}>
    <TooltipTrigger asChild><div className="agent-download-stat" tabIndex={0} data-download-stat={key} aria-label={`${label}${t('：', ': ', ': ', '：')}${pending ? t('正在读取', 'Loading', 'Cargando', '読込中') : value}${t('。', '. ', '. ', '。')}${description}`}>
      <dt className="text-xs text-muted-foreground">{label}</dt><dd className="m-0 min-w-0 truncate text-sm font-medium tabular-nums">{pending ? <Skeleton className="h-5 w-16" /> : value}</dd>
    </div></TooltipTrigger><TooltipContent><p>{description}</p></TooltipContent>
  </Tooltip>;
  return <div className="agent-download-overview" data-agent-download-overview aria-busy={loading}>
    <TooltipProvider delayDuration={180}>
      {error ? <Alert variant="destructive" data-download-error><CircleAlert /><AlertTitle>{t('成果统计未完成', 'Output summary unavailable', 'Resumen de resultados no disponible', '成果の集計を完了できません')}</AlertTitle><AlertDescription>{t('请刷新重试，已下载的文件不受影响。', 'Refresh to retry. Downloaded files remain available.', 'Actualiza para reintentar. Los archivos descargados siguen disponibles.', '更新して再試行してください。ダウンロード済みファイルは保持されています。')}{onRetry ? <Button variant="outline" size="sm" onClick={onRetry}><RefreshCw />{t('重试', 'Retry', 'Reintentar', '再試行')}</Button> : null}</AlertDescription></Alert> : null}
      <div className="agent-download-distribution">
      <Suspense fallback={<Skeleton className="agent-download-map-placeholder" />}><AgentDownloadMap geography={unavailable ? undefined : data?.geography} language={language} loading={pending} /></Suspense>
      <dl className="agent-download-stats" aria-label={t('街景数据摘要', 'Street-view data summary', 'Resumen de datos de calle', '街路データの要約')}>
        {statistic('images', t('图像', 'Images', 'Imágenes', '画像'), count(unavailable ? null : data?.totals.images), t('按下载记录统计去重图像数；核验文件可检查磁盘中的当前文件。', 'Distinct image counts from download records. Verify files checks the current files on disk.', 'Imágenes únicas según los registros. Verificar archivos comprueba los archivos actuales.', '取得記録に基づく重複を除いた画像数です。ファイル検証で現在の保存状態を確認できます。'))}
        {statistic('bytes', t('图像大小', 'Image size', 'Tamaño de imágenes', '画像サイズ'), bytes(unavailable ? null : data?.totals.bytes), t('下载记录中保存的图像字节数；核验文件会更新当前文件统计。', 'Image bytes saved in download records. Verify files updates the current file totals.', 'Bytes guardados en los registros. Verificar archivos actualiza los totales.', '取得記録に保存された画像のバイト数です。ファイル検証で現在の集計を更新します。'))}
        {statistic('projects', t('项目', 'Projects', 'Proyectos', 'プロジェクト'), count(unavailable ? null : data?.totals.projects), t('当前工作区与已有记录中，包含有效 session.json 的 PanoOne 项目。', 'PanoOne projects with a valid session.json in the current workspace and known records.', 'Proyectos de PanoOne con session.json válido hallados en el espacio actual y en los registros.', '現在のワークスペースと記録内で、有効なsession.jsonを確認したPanoOneプロジェクトです。'))}
        {statistic('datasets', t('数据集', 'Datasets', 'Conjuntos de datos', 'データセット'), count(unavailable ? null : data?.totals.datasets), t('下载记录中的去重输出目录；同一目录不会重复累计。', 'Distinct output folders from download records. A folder is never counted twice.', 'Carpetas de salida únicas según los registros.', '取得記録に含まれる重複を除いた出力フォルダー数です。'))}
        {statistic('active', t('进行中记录', 'Active records', 'Registros activos', '進行中の記録'), data && !unavailable ? count(data.tasks.running + data.tasks.queued + (data.tasks.paused ?? 0)) : '—', t('任务记录中的运行、排队与暂停数量，不代表实时连接状态。', 'Running, queued and paused tasks in saved records, not live connection status.', 'Tareas en curso, en cola o pausadas según los registros; no es un estado en vivo.', '保存記録上の実行中・待機中・一時停止中のタスク数です。接続のリアルタイム状態ではありません。'))}
        {statistic('failed', t('失败记录', 'Failed records', 'Registros fallidos', '失敗の記録'), count(unavailable ? null : data?.tasks.failed), t('任务记录中的失败数量；可到活动页面检查与恢复。', 'Failed tasks in saved records. Check Activity for details and recovery.', 'Tareas fallidas en los registros. Revisa Actividad para recuperarlas.', '保存記録上の失敗タスク数です。詳細と復旧はアクティビティで確認できます。'))}
      </dl>
      </div>
      <p className="agent-download-note text-muted-foreground empty:sr-only" role="status">{data?.verification?.pending ? <><Spinner />{t('正在核验文件，完成后更新统计。', 'Verifying files; totals will update when complete.', 'Verificando archivos; los totales se actualizarán al terminar.', 'ファイルを検証中です。完了すると集計を更新します。')}</> : data?.verification?.checkedAt ? <>{t('上次文件核验', 'Last file verification', 'Última verificación', '前回のファイル検証')}{t('：', ': ', ': ', '：')}{new Date(data.verification.checkedAt).toLocaleString(locale)}</> : null}</p>
      <section className="agent-download-recent" aria-label={t('最近更新的产出', 'Recently updated outputs', 'Resultados actualizados recientemente', '最近更新された成果')}>
        <div className="agent-download-section-heading"><h3 className="m-0 text-sm font-medium">{t('最近更新', 'Recently updated', 'Actualizados recientemente', '最近の更新')}</h3>{onOpenActivity ? <Button variant="ghost" size="sm" onClick={onOpenActivity}><ListChecks />{t('查看活动', 'View activity', 'Ver actividad', 'アクティビティ')}</Button> : null}</div>
        {pending ? <div className="grid gap-3" data-download-loading>{[0, 1].map(index => <Skeleton key={index} className="h-12 w-full" />)}</div> : data?.recent.length && !unavailable ? <ItemGroup className="agent-download-output-list">
          {data.recent.slice(0, 2).map((output, index) => <Fragment key={output.id}>{index ? <ItemSeparator className="my-0" /> : null}<Item size="xs" className="agent-download-output px-0" role="listitem" data-download-output={output.id}>
            <ItemMedia variant="icon"><Image aria-hidden="true" /></ItemMedia><ItemContent className="min-w-0"><ItemTitle className="block w-full truncate" title={output.name}>{output.name || t('街景数据集', 'Street-view dataset', 'Datos de imágenes de calle', 'ストリートビューのデータ')}</ItemTitle><ItemDescription className="agent-download-output-description"><span>{output.images === null ? t('图像数未核验', 'Image count unverified', 'Imágenes sin verificar', '画像数は未検証') : t(`${count(output.images)} 张图像`, `${count(output.images)} ${output.images === 1 ? 'image' : 'images'}`, `${count(output.images)} ${output.images === 1 ? 'imagen' : 'imágenes'}`, `${count(output.images)} 枚`)}</span><span aria-hidden="true">·</span><span>{output.bytes === null ? t('大小未核验', 'Size unverified', 'Tamaño sin verificar', '容量は未検証') : bytes(output.bytes)}</span>{output.updatedAt !== null && Number.isFinite(output.updatedAt) ? <><span aria-hidden="true">·</span><time dateTime={new Date(output.updatedAt).toISOString()}>{date.format(new Date(output.updatedAt))}</time></> : null}</ItemDescription></ItemContent>
            <ItemActions className="agent-download-output-actions"><Tooltip><TooltipTrigger asChild><Badge variant="outline" className="agent-download-state" tabIndex={0}>{recordedStatus(output.state)}</Badge></TooltipTrigger><TooltipContent><p>{t('来源于已保存的任务记录；日期为文件最近更新时间。', 'From saved task records. The date is the last file modification time.', 'Según los registros guardados. La fecha es la última modificación del archivo.', '保存済みタスクの記録です。日付はファイルの最終更新日時です。')}</p></TooltipContent></Tooltip>
              {onOpenOutput && output.outputDir ? <Tooltip><TooltipTrigger asChild><Button variant="ghost" size="icon-sm" disabled={Boolean(opening)} aria-label={`${t('打开输出目录', 'Open output folder', 'Abrir carpeta de salida', '出力先を開く')}${t('：', ': ', ': ', '：')}${output.name}`} onClick={() => void openOutput(output.outputDir)}><BusyIcon busy={opening === output.outputDir}><FolderOpen /></BusyIcon></Button></TooltipTrigger><TooltipContent className="max-w-xs break-all"><p>{output.outputDir}</p></TooltipContent></Tooltip> : null}
            </ItemActions>
          </Item></Fragment>)}
        </ItemGroup> : <Empty className="agent-download-empty py-3"><EmptyHeader><EmptyTitle>{unavailable ? t('尚未读取产出', 'Outputs not loaded', 'Resultados no cargados', '成果は未読込です') : t('还没有已知产出', 'No known outputs yet', 'Aún no hay resultados conocidos', '既知の成果はまだありません')}</EmptyTitle><EmptyDescription className="text-xs">{t('可描述研究区域开始下载，或打开已有项目查看本地数据。', 'Describe a study area to download, or open an existing project to view local data.', 'Describe un área para descargar o abre un proyecto con datos locales.', '研究エリアを指定してダウンロードするか、既存のプロジェクトを開いてください。')}</EmptyDescription></EmptyHeader></Empty>}
      </section>
      {actionError ? <p className="agent-download-note text-destructive" role="alert">{t('无法打开目录，请确认文件仍存在后重试。', 'Could not open the folder. Check that it still exists and retry.', 'No se pudo abrir la carpeta. Comprueba que exista y reintenta.', 'フォルダーを開けません。存在を確認して再試行してください。')}</p> : null}
      {data && !data.complete ? <Tooltip><TooltipTrigger asChild><p className="agent-download-note text-muted-foreground" tabIndex={0} data-download-partial><Info className="size-3.5 shrink-0" aria-hidden="true" />{data.sources.unavailable ? t(`${number.format(data.sources.unavailable)} 个目录未核验，统计可能不完整。`, data.sources.unavailable === 1 ? '1 folder was not verified; totals may be incomplete.' : `${number.format(data.sources.unavailable)} folders were not verified; totals may be incomplete.`, data.sources.unavailable === 1 ? '1 carpeta sin verificar; el total puede estar incompleto.' : `${number.format(data.sources.unavailable)} carpetas sin verificar; el total puede estar incompleto.`, `${number.format(data.sources.unavailable)} 件のフォルダーが未検証のため、集計は不完全です。`) : t('部分记录未核验，统计可能不完整。', 'Some records are unverified; totals may be incomplete.', 'Algunos registros no se verificaron; el total puede estar incompleto.', '一部の記録が未検証のため、集計は不完全です。')}</p></TooltipTrigger><TooltipContent><p>{t('仅汇总当前工作区与已有记录能定位的本地产出。未核验项不估算数量或大小。', 'Only known local outputs from this workspace and saved records are included. Unverified counts and sizes are not estimated.', 'Solo incluye resultados locales conocidos del espacio actual y de los registros. No se estiman datos sin verificar.', '現在のワークスペースと記録から確認できる成果のみを集計し、未検証の数や容量は推定しません。')}{data.partialReasons.length ? ` (${number.format(data.partialReasons.length)} ${t('项未完成', 'incomplete checks', 'comprobaciones incompletas', '件の未完了確認')})` : ''}</p></TooltipContent></Tooltip> : null}
      {data?.refreshPartialReasons?.length ? <p className="agent-download-note text-muted-foreground" data-download-refresh-partial role="status"><Info className="size-3.5 shrink-0" aria-hidden="true" />{t('保留上次完整统计；本次核验未完成，请刷新重试。', 'Showing the previous complete summary. This check was incomplete; refresh to retry.', 'Se conserva el resumen completo anterior. La comprobación quedó incompleta; actualiza para reintentar.', '前回の完全な集計を表示しています。今回の確認は未完了です。更新して再試行してください。')}</p> : null}
      {!data && !loading && !error ? <p className="agent-download-note text-muted-foreground">{notVerified}</p> : null}
    </TooltipProvider>
  </div>;
}
