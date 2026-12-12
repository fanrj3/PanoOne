import { captureAgentShockwave, type AgentShockwaveSnapshot } from './agent-shockwave-snapshot';

type Options = { area: HTMLElement; origin: HTMLElement; signal?: AbortSignal };
type RGB = [number, number, number];
const active = new WeakMap<HTMLElement, Promise<void>>();
const VERTEX = `#version 300 es
in vec2 position;
void main(){gl_Position=vec4(position,0.,1.);}`;
// Lens, color split, line glints and the edge bevel follow the supplied demo.
// All coordinates are CSS pixels; one pass samples the single frozen image.
const FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D page;
uniform sampler2D lines;
uniform vec2 size;
uniform vec2 center;
uniform vec2 pixelSize;
uniform float radius;
uniform float strength;
uniform float ringWidth;
uniform float dark;
uniform float overlay;
uniform vec3 rings[4];
out vec4 outputColor;
void main(){
 vec2 p=vec2(gl_FragCoord.x,pixelSize.y-gl_FragCoord.y)*size/pixelSize;
 vec2 d=p-center;float dist=length(d);float x=(dist-radius)/ringWidth;
 vec3 ring=vec3(0.);float weights=0.;
 for(int i=0;i<4;i++){float q=(x-(float(i)-1.5))/.8;float w=exp(-q*q);ring+=rings[i]*w;weights+=w;}
 ring/=max(weights,.0001);float q=x*.5;float alpha=clamp(strength*exp(-1.1*q*q),0.,1.);
 if(overlay>.5){float a=alpha*(dark>.5?.42:.24);outputColor=vec4(ring*a,a);return;}
 vec2 dir=dist>.001?d/dist:vec2(0.,-1.);
 float edge=min(min(p.x,size.x-p.x),size.y-p.y);
 float z=x*.75;float push=7.*2.33*z*exp(-z*z)*strength*smoothstep(0.,56.,edge);
 float side=1.-min(1.,min(p.x,size.x-p.x)/60.);float bottom=1.-min(1.,(size.y-p.y)/60.);
 vec2 bevel=vec2((p.x<size.x*.5?1.:-1.)*10.*side*side,-10.*bottom*bottom)*alpha;
 vec2 base=p+bevel;
 vec3 original=vec3(texture(page,(base-dir*push*1.08)/size).r,texture(page,(base-dir*push)/size).g,texture(page,(base-dir*push*.92)/size).b);
 float line=texture(lines,(base-dir*push)/size).r;
 original=mix(original,mix(ring,vec3(1.),.2),clamp(line*strength*exp(-1.4*q*q)*(dark>.5?.14:.30),0.,1.));
 original=mix(original,mix(ring,vec3(1.),.45),clamp(exp(-edge/7.)*alpha*.55,0.,1.));
 vec3 result=dark>.5?vec3(1.)-(vec3(1.)-original)*(vec3(1.)-min(vec3(1.),ring*alpha*.45)):mix(original,ring,alpha*.24)+ring*alpha*.048;
 outputColor=vec4(clamp(result,0.,1.),1.);
}`;

function color(value: string, fallback: RGB): RGB {
  const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
  const context = canvas.getContext('2d', { willReadFrequently: true }); if (!context) return fallback;
  context.fillStyle = `rgb(${fallback.join(' ')})`; try { context.fillStyle = value; } catch { /* retain known theme fallback */ }
  context.fillRect(0, 0, 1, 1); const pixel = context.getImageData(0, 0, 1, 1).data;
  canvas.width = canvas.height = 0; return [pixel[0], pixel[1], pixel[2]];
}
const mix = (a: RGB, b: RGB, amount: number): RGB => a.map((channel, i) => channel + (b[i] - channel) * amount) as RGB;
function theme(area: HTMLElement) {
  const css = getComputedStyle(area), root = document.documentElement;
  const dark = root.dataset.theme === 'dark' || root.dataset.theme !== 'light' && (root.classList.contains('dark') || matchMedia('(prefers-color-scheme: dark)').matches);
  const primary = color(css.getPropertyValue('--primary'), dark ? [170, 192, 145] : [92, 112, 70]);
  const foreground = color(css.getPropertyValue('--foreground'), dark ? [220, 220, 210] : [50, 55, 50]);
  const soft = mix(primary, dark ? [255, 255, 255] : [255, 255, 240], dark ? .34 : .22);
  // Four related theme shades, instead of introducing an unrelated fixed palette.
  const rings = [mix(primary, foreground, .10), primary, soft, mix(soft, foreground, dark ? .28 : .10)];
  return { dark, rings };
}

type Renderer = { paint(radius: number, strength: number, palette: ReturnType<typeof theme>, full: boolean): void; dispose(): void };
function webgl(canvas: HTMLCanvasElement, snapshot: AgentShockwaveSnapshot | undefined, width: number, height: number): Renderer | undefined {
  let context: WebGL2RenderingContext | null;
  try { context = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, powerPreference: 'low-power' }); } catch { return; }
  const gl = context; if (!gl) return;
  const shaders: WebGLShader[] = [], textures: WebGLTexture[] = []; let program: WebGLProgram | null = null, buffer: WebGLBuffer | null = null;
  const dispose = () => { for (const item of textures) gl.deleteTexture(item); for (const item of shaders) gl.deleteShader(item); if (buffer) gl.deleteBuffer(buffer); if (program) gl.deleteProgram(program); gl.getExtension('WEBGL_lose_context')?.loseContext(); };
  try {
    const shader = (type: number, source: string) => { const result = gl.createShader(type); if (!result) throw new Error('Shader unavailable'); shaders.push(result); gl.shaderSource(result, source); gl.compileShader(result); if (!gl.getShaderParameter(result, gl.COMPILE_STATUS)) throw new Error('Shader unavailable'); return result; };
    program = gl.createProgram(); if (!program) throw new Error('Program unavailable');
    gl.attachShader(program, shader(gl.VERTEX_SHADER, VERTEX)); gl.attachShader(program, shader(gl.FRAGMENT_SHADER, FRAGMENT)); gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Program unavailable'); gl.useProgram(program);
    buffer = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buffer); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const attribute = gl.getAttribLocation(program, 'position'); gl.enableVertexAttribArray(attribute); gl.vertexAttribPointer(attribute, 2, gl.FLOAT, false, 0, 0);
    [snapshot?.page, snapshot?.lines].forEach((source, index) => {
      const texture = gl.createTexture(); if (!texture) throw new Error('Texture unavailable'); textures.push(texture); gl.activeTexture(gl.TEXTURE0 + index); gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      if (source) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    });
    if (gl.getError() !== gl.NO_ERROR) throw new Error('Texture upload unavailable');
    const uniform = (name: string) => gl.getUniformLocation(program!, name);
    const uniforms = Object.fromEntries(['page', 'lines', 'size', 'pixelSize', 'center', 'radius', 'strength', 'ringWidth', 'dark', 'overlay', 'rings[0]'].map(name => [name, uniform(name)]));
    gl.uniform1i(uniforms.page, 0); gl.uniform1i(uniforms.lines, 1); gl.uniform2f(uniforms.size, width, height); gl.uniform2f(uniforms.pixelSize, canvas.width, canvas.height); gl.uniform1f(uniforms.ringWidth, 110); gl.viewport(0, 0, canvas.width, canvas.height);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    return {
      paint(radius, strength, palette, full) {
        gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
        gl.uniform2f(uniforms.center, Number(canvas.dataset.centerX), height + 650); gl.uniform1f(uniforms.radius, radius); gl.uniform1f(uniforms.strength, strength); gl.uniform1f(uniforms.dark, palette.dark ? 1 : 0); gl.uniform1f(uniforms.overlay, full ? 0 : 1);
        gl.uniform3fv(uniforms['rings[0]'], new Float32Array(palette.rings.flat().map(channel => channel / 255))); gl.drawArrays(gl.TRIANGLES, 0, 3);
      }, dispose,
    };
  } catch { dispose(); return; }
}

function simple(canvas: HTMLCanvasElement, width: number, height: number): Renderer | undefined {
  const context = canvas.getContext('2d'); if (!context) return;
  const scaleX = canvas.width / width, scaleY = canvas.height / height;
  return { paint(radius, strength, palette) {
    context.setTransform(scaleX, 0, 0, scaleY, 0, 0); context.clearRect(0, 0, width, height);
    const gradient = context.createRadialGradient(Number(canvas.dataset.centerX), height + 650, Math.max(0, radius - 385), Number(canvas.dataset.centerX), height + 650, radius + 385);
    for (let i = 0; i <= 32; i++) {
      const x = -3.5 + i / 32 * 7, weights = palette.rings.map((_, index) => Math.exp(-Math.pow((x - (index - 1.5)) / .8, 2))), sum = weights.reduce((a, b) => a + b, 0);
      const rgb = palette.rings[0].map((_, channel) => palette.rings.reduce((value, ring, index) => value + ring[channel] * weights[index], 0) / sum);
      const alpha = strength * Math.exp(-1.1 * Math.pow(x / 2, 2)) * (palette.dark ? .42 : .24);
      gradient.addColorStop(i / 32, `rgba(${rgb.map(Math.round).join(',')},${alpha})`);
    }
    context.fillStyle = gradient; context.fillRect(0, 0, width, height);
  }, dispose() { canvas.width = canvas.height = 0; } };
}

async function run({ area, origin, signal }: Options): Promise<void> {
  if (signal?.aborted || document.hidden || !area.isConnected || !origin.isConnected) return;
  const bounds = area.getBoundingClientRect(); if (bounds.width < 1 || bounds.height < 1) return;
  const width = bounds.width, height = bounds.height;
  const scale = Math.max(.5, Math.min(devicePixelRatio || 1, 1.5, Math.sqrt(3_000_000 / (width * height))));
  const controller = new AbortController(), cleanups: (() => void)[] = [];
  let snapshot: AgentShockwaveSnapshot | undefined, actual: HTMLCanvasElement | undefined, renderer: Renderer | undefined;
  let raf = 0, fadeTimer: ReturnType<typeof setTimeout> | undefined, resolveAnimation: (() => void) | undefined, stopped = false;
  const releaseSnapshot = () => { if (snapshot) { snapshot.page.width = snapshot.page.height = snapshot.lines.width = snapshot.lines.height = 0; snapshot = undefined; } };
  const cleanup = () => {
    if (!stopped) {
      stopped = true; controller.abort(); cancelAnimationFrame(raf); clearTimeout(fadeTimer);
      for (const remove of cleanups.splice(0).reverse()) { try { remove(); } catch { /* keep releasing the remaining resources */ } }
      try { renderer?.dispose(); } catch { /* a lost graphics context must still release the DOM */ }
      renderer = undefined;
      if (actual) { actual.width = actual.height = 0; actual.remove(); }
      delete area.dataset.agentShockwave;
    }
    releaseSnapshot(); resolveAnimation?.();
  };
  const abort = () => controller.abort();
  try {
    controller.signal.addEventListener('abort', cleanup, { once: true }); cleanups.push(() => controller.signal.removeEventListener('abort', cleanup));
    signal?.addEventListener('abort', abort, { once: true }); cleanups.push(() => signal?.removeEventListener('abort', abort));
    const visibility = () => { if (document.hidden) abort(); }; document.addEventListener('visibilitychange', visibility); cleanups.push(() => document.removeEventListener('visibilitychange', visibility));
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const meaningful = (record: MutationRecord) => {
      const target = record.target instanceof Element ? record.target : record.target.parentElement;
      return !!target && !target.closest('[data-shockwave-exclude], [data-agent-shockwave-canvas]') && !(target === area && record.attributeName === 'data-agent-shockwave');
    };
    let captureDirty = false;
    const preparing = new MutationObserver(records => { if (records.some(meaningful)) captureDirty = true; });
    preparing.observe(area, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['style', 'class', 'src', 'value', 'data-state'] }); cleanups.push(() => preparing.disconnect());
    const captureScroll = () => { captureDirty = true; }; area.addEventListener('scroll', captureScroll, true); cleanups.push(() => area.removeEventListener('scroll', captureScroll, true));
    if (!reduced) {
      const capture = new AbortController(), forward = () => capture.abort(); controller.signal.addEventListener('abort', forward, { once: true });
      const timeout = setTimeout(() => capture.abort(), 320);
      try { snapshot = await captureAgentShockwave(area, scale, capture.signal); } catch { /* bounded transparent overlay fallback */ }
      finally { clearTimeout(timeout); controller.signal.removeEventListener('abort', forward); capture.abort(); }
    }
    if (preparing.takeRecords().some(meaningful)) captureDirty = true;
    preparing.disconnect(); area.removeEventListener('scroll', captureScroll, true);
    const capturedBounds = area.getBoundingClientRect();
    if (captureDirty || Math.abs(capturedBounds.width - width) > .5 || Math.abs(capturedBounds.height - height) > .5) releaseSnapshot();
    if (stopped || controller.signal.aborted || !area.isConnected) return;
    const canvas = document.createElement('canvas'); actual = canvas; canvas.width = Math.round(width * scale); canvas.height = Math.round(height * scale);
    canvas.setAttribute('aria-hidden', 'true'); canvas.setAttribute('data-agent-shockwave-canvas', '');
    Object.assign(canvas.style, { position: 'absolute', inset: '0', width: `${width}px`, height: `${height}px`, pointerEvents: 'none', zIndex: '2', borderRadius: 'inherit', clipPath: 'inset(0 round var(--agent-shockwave-radius, 0px))' });
    const input = origin.getBoundingClientRect(); canvas.dataset.centerX = String(input.left + input.width / 2 - bounds.left);
    const captured = !!snapshot;
    renderer = webgl(canvas, snapshot, width, height); const fullAvailable = captured && !!renderer;
    // texImage2D copied the pixels; release both CPU images immediately.
    releaseSnapshot();
    // A canvas cannot switch context types after WebGL creation.
    if (!renderer) { canvas.width = canvas.height = 0; actual = canvas.cloneNode() as HTMLCanvasElement; actual.width = Math.round(width * scale); actual.height = Math.round(height * scale); renderer = simple(actual, width, height); }
    if (!renderer) return;
    let full = fullAvailable && !reduced; area.dataset.agentShockwave = reduced ? 'reduced' : full ? 'full' : 'overlay';
    actual.dataset.mode = area.dataset.agentShockwave; area.appendChild(actual);
    let palette = theme(area), changes = false;
    const useOverlay = () => { if (full) { full = false; area.dataset.agentShockwave = 'overlay'; actual!.dataset.mode = 'overlay'; } };
    const scroll = () => useOverlay(); area.addEventListener('scroll', scroll, true); cleanups.push(() => area.removeEventListener('scroll', scroll, true));
    const mutation = new MutationObserver(records => { if (records.some(meaningful)) changes = true; });
    mutation.observe(area, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['style', 'class', 'src', 'value', 'data-state'] }); cleanups.push(() => mutation.disconnect());
    const themeChange = new MutationObserver(() => { try { palette = theme(area); useOverlay(); } catch { cleanup(); } });
    themeChange.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'data-palette', 'data-flavor', 'data-contrast'] }); cleanups.push(() => themeChange.disconnect());
    const resize = new ResizeObserver(() => { const current = area.getBoundingClientRect(); if (Math.abs(current.width - width) > .5 || Math.abs(current.height - height) > .5) abort(); }); resize.observe(area); cleanups.push(() => resize.disconnect());
    const contextLost = (event: Event) => { event.preventDefault(); cleanup(); }; actual.addEventListener('webglcontextlost', contextLost); cleanups.push(() => actual?.removeEventListener('webglcontextlost', contextLost));
    const start = performance.now(), duration = reduced ? 600 : 1000;
    const grow = Math.max(800, Math.hypot(width / 2, height + 650) - 650 + 160);
    await new Promise<void>(resolve => {
      resolveAnimation = resolve;
      if (stopped) { resolve(); return; }
      const draw = (now: number) => {
        try {
          if (stopped || controller.signal.aborted || !area.isConnected || document.hidden) { cleanup(); return; }
          if (changes) { useOverlay(); changes = false; }
          const t = Math.min(1, Math.max(0, (now - start) / duration));
          const radius = reduced ? 650 + grow * .45 : 650 + grow * (1 - Math.pow(2, -9 * t)) / (1 - Math.pow(2, -9));
          const strength = reduced ? .5 * Math.sin(Math.PI * t) : Math.min(1, t / .03) * (1 - Math.pow(t, 2.2));
          actual!.style.mixBlendMode = full || !palette.dark ? 'normal' : 'screen'; renderer!.paint(radius, strength, palette, full);
          if (t >= 1) { actual!.style.transition = 'opacity 100ms linear'; actual!.style.opacity = '0'; fadeTimer = setTimeout(cleanup, 110); return; }
          raf = requestAnimationFrame(draw);
        } catch { cleanup(); }
      };
      raf = requestAnimationFrame(draw);
    });
  } finally { cleanup(); }
}

/** One cosmetic effect per area at a time. Focus, input and native requests are
 * never blocked. All resources/observers and the Canvas are released at rest. */
export function playAgentShockwave(options: Options): Promise<void> {
  const existing = active.get(options.area); if (existing) return existing;
  const task = run(options).catch(() => { /* visual enhancement must not break chat */ }).finally(() => { if (active.get(options.area) === task) active.delete(options.area); });
  active.set(options.area, task); return task;
}
