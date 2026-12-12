import { useEffect, useRef, useState } from 'react';
import type { Locale } from '@/i18n';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Progress } from '@/components/ui/progress';
import { Spinner } from '@/components/ui/spinner';
import { appCloseElapsed, cancelAppClose, confirmAppClose, useDesktopClose } from '@/lib/desktopClose';
import './desktop-close-dialog.css';

export function DesktopCloseDialog({ language, windowLabel }: { language: Locale; windowLabel: 'main' | 'start' }) {
  const state = useDesktopClose();
  const open = state.status !== 'idle' && state.windowLabel === windowLabel;
  const saving = state.status === 'saving';
  const failed = state.status === 'error';
  const canCancel = !saving && (!failed || state.stage === 'confirm');
  const cancelRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [elapsed, setElapsed] = useState(0);
  const t = (zh: string, en: string, es: string, ja: string) => ({ zh, en, es, ja }[language]);
  useEffect(() => {
    if (!open || !saving) { setElapsed(state.elapsedMs); return; }
    setElapsed(appCloseElapsed());
    const timer = window.setInterval(() => setElapsed(appCloseElapsed()), 250);
    return () => window.clearInterval(timer);
  }, [open, saving, state.elapsedMs, state.revision]);
  useEffect(() => {
    if (!open) return;
    document.documentElement.setAttribute('data-app-close-open', '');
    return () => document.documentElement.removeAttribute('data-app-close-open');
  }, [open]);
  useEffect(() => {
    if (open && (saving || !canCancel)) contentRef.current?.focus();
  }, [open, saving, canCancel]);
  const stage = {
    confirm: t('保存未发送的草稿', 'Saving unsent drafts', 'Guardando borradores', '未送信の下書きを保存中'),
    downloads: t('保存下载进度', 'Saving download progress', 'Guardando el progreso de descarga', 'ダウンロード状況を保存中'),
    runtime: t('关闭本地服务', 'Closing local services', 'Cerrando servicios locales', 'ローカルサービスを終了中'),
    diagnostics: t('保存诊断记录', 'Saving diagnostics', 'Guardando diagnósticos', '診断記録を保存中'),
    done: t('保存完成，正在关闭', 'Saved. Closing PanoOne', 'Guardado. Cerrando PanoOne', '保存が完了しました。終了中'),
  }[state.stage];
  const completed = Math.min(Math.max(0, state.completedSteps), Math.max(0, state.totalSteps));
  const progress = state.totalSteps > 0 ? completed / state.totalSteps * 100 : 0;
  return <AlertDialog open={open} onOpenChange={next => { if (!next && canCancel) void cancelAppClose(); }}>
    <AlertDialogContent ref={contentRef} className="desktop-close-dialog" data-app-close-dialog={state.status} data-app-close-stage={state.stage}
      onOpenAutoFocus={event => { event.preventDefault(); (cancelRef.current || contentRef.current)?.focus(); }}
      onEscapeKeyDown={event => { if (!canCancel) event.preventDefault(); }} aria-busy={saving}>
      <AlertDialogHeader>
        <AlertDialogTitle>{saving ? t('正在保存并关闭', 'Saving and closing', 'Guardando y cerrando', '保存して終了しています') : failed ? t('未能完成保存', 'Saving could not finish', 'No se pudo terminar de guardar', '保存を完了できませんでした') : t('关闭 PanoOne？', 'Close PanoOne?', '¿Cerrar PanoOne?', 'PanoOne を終了しますか？')}</AlertDialogTitle>
        <AlertDialogDescription>{saving
          ? t('请稍候，保存完成后窗口会自动关闭。', 'The window will close when saving finishes.', 'La ventana se cerrará al terminar de guardar.', '保存が完了すると自動的にウィンドウが閉じます。')
          : failed ? t('窗口保持打开。请重试；若仍失败，请检查磁盘空间和应用数据目录的访问权限。', 'The window is still open. Retry; if it fails again, check free disk space and access to the app data folder.', 'La ventana sigue abierta. Reintenta; si vuelve a fallar, revisa el espacio libre y los permisos de datos de la aplicación.', 'ウィンドウは開いたままです。再試行し、解決しない場合は空き容量とアプリデータへのアクセス権を確認してください。')
          : t('关闭前将保存草稿、下载进度和诊断记录，并停止本地服务。', 'PanoOne saves drafts, download progress and diagnostics, then stops local services before it closes.', 'Se guardarán borradores, progreso y diagnósticos, y se detendrán los servicios locales.', '下書き、ダウンロード状況、診断記録を保存し、ローカルサービスを停止します。')}</AlertDialogDescription>
      </AlertDialogHeader>
      {saving ? <div className="desktop-close-progress">
        <div className="desktop-close-stage" role="status" aria-live="polite" aria-atomic="true"><Spinner aria-hidden="true" /><span>{stage}</span></div>
        <Progress value={progress} aria-label={stage} data-app-close-progress={completed} />
        <div className="desktop-close-measure"><span>{t(`已完成 ${completed} / ${state.totalSteps} 步`, `${completed} / ${state.totalSteps} steps complete`, `${completed} / ${state.totalSteps} pasos completados`, `${completed} / ${state.totalSteps} ステップ完了`)}</span><span data-app-close-elapsed="" aria-live="off">{t(`已用 ${Math.floor(elapsed / 1000)} 秒`, `${Math.floor(elapsed / 1000)}s elapsed`, `${Math.floor(elapsed / 1000)} s transcurridos`, `${Math.floor(elapsed / 1000)} 秒経過`)}</span></div>
      </div> : failed ? <div className="desktop-close-error" role="alert">
        <p>{t('保存尚未完成，可以重新尝试。', 'Saving is incomplete. You can try again.', 'El guardado no ha terminado. Puedes reintentarlo.', '保存は未完了です。再試行できます。')}</p>
        {/* The reason itself, so the person can act on it (a full disk, a locked file) instead of retrying blind. */}
        {state.error ? <p className="desktop-close-error-detail">{state.error}</p> : null}
      </div> : null}
      {!saving && <AlertDialogFooter>
        {canCancel && <AlertDialogCancel ref={cancelRef} data-app-close-cancel="" onClick={event => { event.preventDefault(); void cancelAppClose(); }}>{t('取消', 'Cancel', 'Cancelar', 'キャンセル')}</AlertDialogCancel>}
        <AlertDialogAction data-app-close-confirm="" onClick={event => { event.preventDefault(); void confirmAppClose(); }}>{failed ? t('重试保存并关闭', 'Retry saving and close', 'Reintentar y cerrar', '再試行して終了') : t('保存并关闭', 'Save and close', 'Guardar y cerrar', '保存して終了')}</AlertDialogAction>
      </AlertDialogFooter>}
    </AlertDialogContent>
  </AlertDialog>;
}
