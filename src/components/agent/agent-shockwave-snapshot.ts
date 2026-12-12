/** One bounded, local-only DOM snapshot for the optional shockwave lens.
 * Adapted from the supplied ui-design/page-snapshot demo. SVG drawing styles,
 * local font faces, form values, clipped scroll positions and simple generated
 * content are retained. A failed capture is cosmetic: callers use the overlay.
 */
export type AgentShockwaveSnapshot = { page: HTMLCanvasElement; lines: HTMLCanvasElement; width: number; height: number; scale: number };

const MAX_NODES = 1_500;
const MAX_MARKUP = 8 * 1024 * 1024;
const MAX_RESOURCE = 2 * 1024 * 1024;
const PROPERTIES = (`display position top right bottom left z-index float width height min-width min-height max-width max-height box-sizing aspect-ratio
margin-top margin-right margin-bottom margin-left padding-top padding-right padding-bottom padding-left
border-top-width border-top-style border-top-color border-right-width border-right-style border-right-color border-bottom-width border-bottom-style border-bottom-color border-left-width border-left-style border-left-color
border-top-left-radius border-top-right-radius border-bottom-right-radius border-bottom-left-radius corner-shape
background-color background-image background-size background-position background-repeat background-clip background-origin
color font-family font-size font-weight font-style font-stretch font-variant font-variant-numeric font-variant-ligatures font-variation-settings font-feature-settings font-kerning letter-spacing line-height text-align text-transform text-decoration-line text-decoration-color text-underline-offset text-indent white-space word-break overflow-wrap text-overflow vertical-align opacity box-shadow text-shadow filter backdrop-filter transform transform-origin
flex-direction flex-wrap justify-content align-items align-content align-self flex-grow flex-shrink flex-basis order gap row-gap column-gap
grid-template-columns grid-template-rows grid-auto-flow grid-auto-columns grid-auto-rows grid-column grid-row visibility list-style object-fit object-position isolation mix-blend-mode direction unicode-bidi overflow-x overflow-y scrollbar-gutter scrollbar-width scrollbar-color
fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-dasharray stroke-dashoffset vector-effect clip-path paint-order mask-image mask-size mask-repeat mask-position`).split(/\s+/);

const check = (signal: AbortSignal) => { if (signal.aborted) throw new DOMException('Snapshot cancelled', 'AbortError'); };
const sameOrigin = (value: string) => { const url = new URL(value, document.baseURI); if (url.origin !== location.origin) throw new Error('Nonlocal snapshot resource'); return url; };

async function dataUrl(url: string, signal: AbortSignal): Promise<string> {
  if (url.startsWith('data:')) { if (url.length > MAX_RESOURCE * 1.5) throw new Error('Large snapshot resource'); return url; }
  const response = await fetch(sameOrigin(url), { signal, credentials: 'same-origin' });
  if (!response.ok || Number(response.headers.get('content-length')) > MAX_RESOURCE) throw new Error('Snapshot resource unavailable');
  const bytes = new Uint8Array(await response.arrayBuffer()); check(signal);
  if (bytes.length > MAX_RESOURCE) throw new Error('Large snapshot resource');
  let binary = ''; for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return `data:${response.headers.get('content-type')?.split(';')[0] || 'application/octet-stream'};base64,${btoa(binary)}`;
}

type FontUse = Map<string, Set<number>>;
const familyName = (value: string) => value.trim().replace(/^['"]|['"]$/g, '').toLowerCase();
function glyphsMatch(range: string, glyphs: Set<number>) {
  if (!range) return true;
  return range.split(',').some(part => {
    const match = /^U\+([\dA-F?]+)(?:-([\dA-F]+))?$/i.exec(part.trim()); if (!match) return false;
    const low = parseInt(match[1].replace(/\?/g, '0'), 16), high = parseInt(match[2] || match[1].replace(/\?/g, 'F'), 16);
    return [...glyphs].some(point => point >= low && point <= high);
  });
}
let fontCache: { key: string; css: string } | undefined;
async function localFonts(signal: AbortSignal, used: FontUse, text: string): Promise<string> {
  const faces: string[] = [];
  const glyphs = new Set([...text].map(character => character.codePointAt(0)!));
  const visit = (rules: CSSRuleList) => { for (const rule of rules) {
    if (rule.type === CSSRule.FONT_FACE_RULE) {
      const face = rule as CSSFontFaceRule, weights = used.get(familyName(face.style.fontFamily)); if (!weights) continue;
      const limits = face.style.fontWeight === 'normal' ? [400] : face.style.fontWeight === 'bold' ? [700] : face.style.fontWeight.split(/\s+/).map(Number);
      const low = limits[0] || 400, high = limits[1] || low;
      if ([...weights].some(weight => weight >= low && weight <= high) && glyphsMatch(face.style.getPropertyValue('unicode-range'), glyphs)) faces.push(rule.cssText);
    }
    else if ('cssRules' in rule) { try { visit((rule as CSSGroupingRule).cssRules); } catch { /* unrelated cross-origin sheet */ } }
  } };
  for (const sheet of document.styleSheets) { try { visit(sheet.cssRules); } catch { /* external fonts are deliberately not fetched */ } }
  const key = faces.join('\n'); if (fontCache?.key === key) return fontCache.css;
  if (faces.length > 12) throw new Error('Snapshot font budget');
  let total = 0;
  const css = (await Promise.all(faces.map(async face => {
    const matches = [...face.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/g)]; let result = face;
    for (const match of matches) { const embedded = await dataUrl(match[2], signal); total += embedded.length; if (total > MAX_RESOURCE * 2) throw new Error('Snapshot font budget'); result = result.replace(match[0], `url("${embedded}")`); }
    return result;
  }))).join('\n');
  check(signal); fontCache = { key, css }; return css;
}

function copyStyle(source: CSSStyleDeclaration, target: HTMLElement | SVGElement) {
  for (const key of PROPERTIES) { const value = source.getPropertyValue(key); if (value) target.style.setProperty(key, value); }
  target.style.setProperty('animation', 'none'); target.style.setProperty('transition', 'none'); target.style.setProperty('caret-color', 'transparent');
}

function generated(source: Element, kind: '::before' | '::after'): HTMLElement | undefined {
  const css = getComputedStyle(source, kind), content = css.content;
  if (!content || content === 'none' || content === 'normal' || css.display === 'none') return;
  const span = document.createElement('span'); copyStyle(css, span); span.setAttribute('aria-hidden', 'true');
  if (content !== '""' && content !== "''") { try { span.textContent = JSON.parse(content); } catch { return; } }
  return span;
}

function cloneVisible(root: HTMLElement, signal: AbortSignal, deadline: number) {
  let nodes = 0; const resources: { source: string; target: Element }[] = [], fonts: FontUse = new Map();
  const clone = (source: Element): Element => {
    if (++nodes > MAX_NODES || performance.now() > deadline) throw new Error('Snapshot DOM budget'); check(signal);
    const target = source.cloneNode(false) as HTMLElement | SVGElement;
    const css = getComputedStyle(source); copyStyle(css, target);
    if (source.matches('[data-shockwave-exclude], [data-agent-shockwave], script, iframe, object, embed') || css.display === 'none' || css.visibility === 'hidden') { target.style.visibility = 'hidden'; return target; }
    for (const family of css.fontFamily.split(',')) { const key = familyName(family), weights = fonts.get(key) || new Set<number>(); weights.add(parseInt(css.fontWeight) || (css.fontWeight === 'bold' ? 700 : 400)); fonts.set(key, weights); }
    if (source instanceof HTMLCanvasElement || source instanceof HTMLVideoElement || css.backdropFilter && css.backdropFilter !== 'none') throw new Error('Snapshot needs live rendering');
    for (const attribute of [...target.attributes]) if (/^on/i.test(attribute.name)) target.removeAttribute(attribute.name);
    if (source instanceof HTMLImageElement) resources.push({ source: source.currentSrc || source.src, target });
    if (source instanceof HTMLInputElement) { target.setAttribute('value', source.value); if (source.checked) target.setAttribute('checked', ''); else target.removeAttribute('checked'); }
    if (source instanceof HTMLTextAreaElement) target.textContent = source.value;
    else {
      for (const child of source.childNodes) {
        if (child instanceof Element) target.appendChild(clone(child));
        else if (child.nodeType === Node.TEXT_NODE) target.appendChild(child.cloneNode());
      }
    }
    if (source instanceof HTMLSelectElement) [...target.querySelectorAll('option')].forEach((option, i) => { if (source.options[i]?.selected) option.setAttribute('selected', ''); else option.removeAttribute('selected'); });
    if (!(source instanceof SVGElement)) {
      const before = generated(source, '::before'), after = generated(source, '::after');
      if (before) target.insertBefore(before, target.firstChild); if (after) target.appendChild(after);
    }
    if (source.scrollTop || source.scrollLeft) {
      target.style.overflow = 'hidden';
      for (const child of [...target.children]) if (child instanceof HTMLElement || child instanceof SVGElement) {
        child.style.transform = `translate(${-source.scrollLeft}px, ${-source.scrollTop}px) ${child.style.transform === 'none' ? '' : child.style.transform}`;
      }
    }
    return target;
  };
  return { clone: clone(root) as HTMLElement, resources, fonts };
}

function lineClone(page: HTMLElement) {
  const clone = page.cloneNode(true) as HTMLElement;
  for (const element of [clone, ...clone.querySelectorAll<HTMLElement | SVGElement>('*')]) {
    element.style.background = 'transparent'; element.style.backgroundImage = 'none'; element.style.boxShadow = 'none'; element.style.textShadow = 'none'; element.style.filter = 'none'; element.style.color = 'transparent'; element.style.setProperty('-webkit-text-fill-color', 'transparent');
    if (element.matches('svg,img,canvas,video,picture')) { element.style.visibility = 'hidden'; continue; }
    for (const side of ['top', 'right', 'bottom', 'left']) if (parseFloat(element.style.getPropertyValue(`border-${side}-width`)) > 0 && element.style.getPropertyValue(`border-${side}-style`) !== 'none') element.style.setProperty(`border-${side}-color`, 'white');
    const height = parseFloat(element.style.height); if (height > 0 && height <= 2 && parseFloat(element.style.width) > 8) element.style.background = 'white';
  }
  return clone;
}

async function rasterize(clone: HTMLElement, css: string, width: number, height: number, scale: number, background: string, signal: AbortSignal): Promise<HTMLCanvasElement> {
  const holder = document.createElement('div'); holder.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
  holder.style.cssText = `position:relative;width:${width}px;height:${height}px;overflow:hidden;background:${background}`;
  const style = document.createElement('style'); style.textContent = css; holder.append(style, clone);
  const serialized = new XMLSerializer().serializeToString(holder);
  if (serialized.length > MAX_MARKUP) throw new Error('Snapshot serialization budget');
  const source = `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(width * scale)}" height="${Math.round(height * scale)}" viewBox="0 0 ${width} ${height}"><foreignObject width="100%" height="100%">${serialized}</foreignObject></svg>`;
  const image = new Image(); image.decoding = 'async';
  await new Promise<void>((resolve, reject) => {
    const abort = () => { cleanup(); image.src = ''; reject(new DOMException('Snapshot cancelled', 'AbortError')); };
    const cleanup = () => { image.onload = null; image.onerror = null; signal.removeEventListener('abort', abort); };
    image.onload = () => { cleanup(); resolve(); }; image.onerror = () => { cleanup(); reject(new Error('Snapshot decode failed')); };
    signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) { abort(); return; }
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(source);
  });
  check(signal); const canvas = document.createElement('canvas'); canvas.width = Math.round(width * scale); canvas.height = Math.round(height * scale);
  const context = canvas.getContext('2d'); if (!context) throw new Error('Snapshot canvas unavailable');
  try { context.drawImage(image, 0, 0); context.getImageData(0, 0, 1, 1); return canvas; }
  catch (error) { canvas.width = canvas.height = 0; throw error; }
}

export async function captureAgentShockwave(area: HTMLElement, scale: number, signal: AbortSignal): Promise<AgentShockwaveSnapshot> {
  const deadline = performance.now() + 120, rect = area.getBoundingClientRect();
  if (!rect.width || !rect.height || rect.width * rect.height * scale * scale > 3_000_000) throw new Error('Snapshot pixel budget');
  const { clone, resources, fonts } = cloneVisible(area, signal, deadline);
  clone.style.position = 'relative'; clone.style.inset = 'auto'; clone.style.top = 'auto'; clone.style.left = 'auto'; clone.style.margin = '0'; clone.style.width = `${rect.width}px`; clone.style.height = `${rect.height}px`; clone.style.transform = 'none'; clone.style.overflow = 'hidden';
  const lines = lineClone(clone);
  const [css] = await Promise.all([localFonts(signal, fonts, clone.textContent || ''), ...resources.map(async resource => {
    const embedded = await dataUrl(resource.source, signal); resource.target.setAttribute('src', embedded); resource.target.removeAttribute('srcset');
  })]); check(signal);
  let background = getComputedStyle(area).backgroundColor;
  let ancestor: HTMLElement | null = area;
  while ((!background || background === 'transparent' || background === 'rgba(0, 0, 0, 0)') && (ancestor = ancestor.parentElement)) background = getComputedStyle(ancestor).backgroundColor;
  if (!background || background === 'transparent' || background === 'rgba(0, 0, 0, 0)') background = getComputedStyle(document.documentElement).getPropertyValue('--background').trim() || 'Canvas';
  const captured = await Promise.allSettled([rasterize(clone, css, rect.width, rect.height, scale, background, signal), rasterize(lines, '', rect.width, rect.height, scale, 'black', signal)]);
  const failed = captured.find(result => result.status === 'rejected');
  if (failed || signal.aborted) {
    for (const result of captured) if (result.status === 'fulfilled') result.value.width = result.value.height = 0;
    if (failed?.status === 'rejected') throw failed.reason;
    check(signal);
  }
  const [page, lineImage] = captured.map(result => (result as PromiseFulfilledResult<HTMLCanvasElement>).value);
  return { page, lines: lineImage, width: rect.width, height: rect.height, scale };
}
