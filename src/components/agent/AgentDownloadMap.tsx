import { useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { Globe2, MapPinned } from 'lucide-react';
import type { Locale } from '@/i18n';
import type { AgentDownloadGeography } from '@/lib/agentDownloadOverview';
import { WORLD_HEIGHT, WORLD_LAND, WORLD_WIDTH, projectWorld, visibleWorldCoordinate, worldCountryCode, worldFocusTransform } from '@/lib/worldDots';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import './agent-download-map.css';

type Props = { geography?: AgentDownloadGeography; language: Locale; loading?: boolean };
type Point = { id: string; images: number; latitude: number; longitude: number; x: number; y: number; label: string; coordinates: string };
const copy = (language: Locale, zh: string, en: string, es: string, ja: string) => ({ zh, en, es, ja }[language]);
const locales = { zh: 'zh-CN', en: 'en-US', es: 'es-ES', ja: 'ja-JP' };

export function AgentDownloadMap({ geography, language, loading = false }: Props) {
  const t = (zh: string, en: string, es: string, ja: string) => copy(language, zh, en, es, ja);
  const number = useMemo(() => new Intl.NumberFormat(locales[language]), [language]);
  const [selectedId, setSelectedId] = useState('');
  const [activeId, setActiveId] = useState('');
  const [rovingId, setRovingId] = useState('');
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const cells = useMemo(() => {
    const countryNames = typeof Intl.DisplayNames === 'function' ? new Intl.DisplayNames([locales[language]], { type: 'region' }) : null;
    const result: Point[] = [];
    const seen = new Set<string>();
    for (const cell of geography?.cells.slice(0, 256) || []) {
      if (seen.has(cell.id) || !Number.isSafeInteger(cell.images) || cell.images <= 0 || !visibleWorldCoordinate(cell.longitude, cell.latitude)) continue;
      seen.add(cell.id);
      const [x, y] = projectWorld(cell.longitude, cell.latitude);
      const code = worldCountryCode(cell.longitude, cell.latitude);
      const coordinates = `${cell.latitude.toFixed(2)}°, ${cell.longitude.toFixed(2)}°`;
      result.push({ ...cell, x, y, coordinates, label: cell.label?.trim() || (code ? countryNames?.of(code) : null) || coordinates });
    }
    return result;
  }, [geography, language]);
  const maximum = Math.max(1, ...cells.map(cell => cell.images));
  const selected = cells.find(cell => cell.id === selectedId);
  const active = cells.find(cell => cell.id === activeId) || selected;
  const transform = selected ? worldFocusTransform(selected.longitude, selected.latitude, true) : { scale: 1, tx: 0, ty: 0 };
  const position = (cell: Point) => ({ x: cell.x * transform.scale + transform.tx, y: cell.y * transform.scale + transform.ty });
  const visible = cells.filter(cell => { const point = position(cell); return point.x >= 0 && point.x <= WORLD_WIDTH && point.y >= 0 && point.y <= WORLD_HEIGHT; });
  const tabId = visible.some(cell => cell.id === rovingId) ? rovingId : visible[0]?.id;
  const outside = (geography?.cells || []).filter(cell => Number.isSafeInteger(cell.images) && cell.images > 0 && !visibleWorldCoordinate(cell.longitude, cell.latitude)).reduce((total, cell) => total + cell.images, 0);
  const description = (cell: Point) => `${cell.label} · ${number.format(cell.images)} ${cell.images === 1 ? t('张图像', 'image', 'imagen', '枚') : t('张图像', 'images', 'imágenes', '枚')}`;
  const reset = () => { setSelectedId(''); setActiveId(''); };
  const navigate = (event: KeyboardEvent<HTMLButtonElement>, cell: Point) => {
    if (!['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const index = visible.findIndex(item => item.id === cell.id);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? visible.length - 1 : (index + (event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1) + visible.length) % visible.length;
    const target = visible[next]; if (target) { setRovingId(target.id); refs.current[target.id]?.focus(); }
  };
  const empty = !loading && !cells.length;
  const summary = loading ? t('正在读取图像位置…', 'Reading image locations…', 'Leyendo ubicaciones…', '画像位置を読み込み中…') : active ? description(active) : empty ? t('暂无可显示的位置', 'No locations to display yet', 'Aún no hay ubicaciones', '表示できる位置はまだありません') : t('选择热点查看区域', 'Select a hotspot to inspect a region', 'Selecciona una zona para verla', '地点を選んで地域を確認');
  return <figure className="agent-download-map" data-agent-download-map aria-busy={loading} aria-label={t('下载图像分布地图', 'Downloaded image distribution map', 'Mapa de distribución de imágenes', 'ダウンロード画像の分布地図')}>
    <figcaption className="agent-download-map-heading"><span className="agent-download-map-title">{t('下载图像分布', 'Downloaded image distribution', 'Distribución de imágenes', 'ダウンロード画像の分布')}</span><span className="agent-download-map-count">{loading || !geography ? '—' : t(`已定位 ${number.format(geography.locatedImages)} 张`, `${number.format(geography.locatedImages)} located`, `${number.format(geography.locatedImages)} ubicadas`, `${number.format(geography.locatedImages)} 枚の位置を確認`)}</span><Button type="button" variant="ghost" size="sm" data-map-reset disabled={!selected} aria-label={t('返回世界视图', 'Reset world view', 'Restablecer vista del mundo', '世界表示に戻す')} onClick={reset}><Globe2 />{t('世界', 'World', 'Mundo', '世界')}</Button></figcaption>
    <div className="agent-download-map-viewport" data-map-viewport onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); reset(); } }}>
      <div className="agent-download-map-plane">
        <svg className="agent-download-map-svg" viewBox={`0 0 ${WORLD_WIDTH} ${WORLD_HEIGHT}`} aria-hidden="true"><g className="agent-download-map-transform" data-map-transform data-focus-id={selected?.id || ''} data-scale={transform.scale} style={{ transform: `translate(${transform.tx}px, ${transform.ty}px) scale(${transform.scale})` }}><path className="agent-download-map-land" data-map-land d={WORLD_LAND.d} /></g></svg>
        <TooltipProvider delayDuration={120}><div className="agent-download-map-hotspots" role="group" aria-label={t('已定位图像区域', 'Located image regions', 'Regiones con imágenes', '位置確認済みの画像地域')}>
          {cells.map(cell => {
            const point = position(cell), isVisible = point.x >= 0 && point.x <= WORLD_WIDTH && point.y >= 0 && point.y <= WORLD_HEIGHT;
            const intensity = Math.sqrt(cell.images / maximum);
            const style = { '--map-x': point.x / WORLD_WIDTH, '--map-y': point.y / WORLD_HEIGHT, visibility: isVisible ? 'visible' : 'hidden', '--map-intensity': `${55 + intensity * 45}%`, '--map-dot-size': `${6 + intensity * 7}px` } as CSSProperties;
            return <Tooltip key={cell.id}><TooltipTrigger asChild><Button type="button" variant="ghost" size="icon-sm" className="agent-download-map-hotspot" style={style} data-map-hotspot={cell.id} data-intensity={intensity.toFixed(3)} tabIndex={cell.id === tabId ? 0 : -1} aria-pressed={selected?.id === cell.id} aria-label={`${description(cell)} · ${cell.coordinates}`} ref={element => { refs.current[cell.id] = element; }} onPointerEnter={() => setActiveId(cell.id)} onPointerLeave={() => setActiveId(current => current === cell.id ? '' : current)} onFocus={() => { setActiveId(cell.id); setRovingId(cell.id); }} onBlur={() => setActiveId(current => current === cell.id ? '' : current)} onKeyDown={event => navigate(event, cell)} onClick={() => setSelectedId(current => current === cell.id ? '' : cell.id)}><span aria-hidden="true" /></Button></TooltipTrigger><TooltipContent side="top"><p>{description(cell)}<span className="block text-xs">{cell.coordinates}</span></p></TooltipContent></Tooltip>;
          })}
        </div></TooltipProvider>
      </div>
      {empty ? <div className="agent-download-map-empty" aria-hidden="true"><MapPinned /><span>{t('暂无可定位图像', 'No located images yet', 'Aún no hay imágenes ubicadas', '位置情報のある画像はまだありません')}</span></div> : null}
    </div>
    <div className="agent-download-map-footer"><span data-map-summary aria-live="polite">{summary}</span><span className="agent-download-map-legend"><span>{t('少', 'Low', 'Bajo', '少')}</span><span aria-hidden="true" className="agent-download-map-legend-ramp"><i /><i /><i /><i /></span><span>{t('多', 'High', 'Alto', '多')}</span></span></div>
    {geography?.unlocatedImages || outside || geography && !geography.complete ? <div className="agent-download-map-notes">{geography?.unlocatedImages ? <span data-map-unlocated>{t(`${number.format(geography.unlocatedImages)} 张未定位`, `${number.format(geography.unlocatedImages)} unlocated`, `${number.format(geography.unlocatedImages)} sin ubicación`, `${number.format(geography.unlocatedImages)} 枚は位置未確認`)}</span> : null}{outside ? <span data-map-outside>{t(`${number.format(outside)} 张位于地图显示范围外`, `${number.format(outside)} images outside this map extent`, `${number.format(outside)} imágenes fuera del mapa`, `${number.format(outside)} 枚は地図の表示範囲外`)}</span> : null}{geography && !geography.complete ? <span data-map-partial>{t('位置统计尚未完成', 'Location summary is incomplete', 'Resumen de ubicaciones incompleto', '位置の集計は未完了')}</span> : null}</div> : null}
  </figure>;
}
