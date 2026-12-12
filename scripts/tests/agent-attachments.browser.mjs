// Real Agent composer/store/history; only native dialog, file import and agent IPC
// are mocked. No real agent, model, controller or download is started.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createAgentFixtureServer } from './agent-browser-fixture.mjs';
import { agentBoundarySource } from './agent-chat-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/agent-attachments'); mkdirSync(output, { recursive: true });
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
let boundary = agentBoundarySource.replace('qa.mcpStatus=', `qa.attachments={};qa.dialogPaths=[];qa.importError='';qa.holdImport=false;qa.nativeSources={};qa.mcpStatus=`)
  .replace("if(command!=='agent_request')", `if(command==='agent_import_attachment'){
   if(qa.importError)throw new Error(qa.importError);
   if(qa.holdImport)await new Promise(resolve=>{qa.releaseImport=()=>{qa.holdImport=false;resolve(null)}});
   const r=args.request,source=r.path?qa.nativeSources[r.path]:null;
   if(r.path&&!source)throw new Error('agent_attachment_unreadable');
   const encoded=source?.dataBase64||r.dataBase64,bytes=Uint8Array.from(atob(encoded),(c:string)=>c.charCodeAt(0));
   const hash=await crypto.subtle.digest('SHA-256',bytes),id=Array.from(new Uint8Array(hash)).map((n:any)=>n.toString(16).padStart(2,'0')).join('');
   const name=(source?.name||r.name||'attachment').split(/[\\\\/]/).pop(),image=bytes[0]===137&&bytes[1]===80;
   const result={id,name,mimeType:image?'image/png':'application/octet-stream',kind:image?'image':'file',size:bytes.length,path:'C:/QA/private/attachments/'+id+'/blob',...(image?{previewDataUrl:'data:image/png;base64,${png}'}:{})};
   qa.attachments[id] ||= result;return clone(qa.attachments[id]);
  }
 if(command!=='agent_request')`)
  .replace("text:r.text,status:'complete'", "text:r.text,attachments:(r.attachments||[]).map((v:any)=>{const a=qa.attachments[v.id];if(!a)throw new Error('attachment_not_found');const {path,...display}=a;return display}),status:'complete'");
boundary += `
export async function open(options:any){qa.calls.push({command:'dialog_open',args:options});return clone(qa.dialogPaths)}
export function getCurrentWebview(){return {onDragDropEvent:async(listener:any)=>{qa.nativeDrop=(paths:any,position:any)=>listener({payload:{type:'drop',paths,position}});return ()=>{}}}}
`;
writeFileSync(path.join(output, 'fixture-mocks.ts'), boundary);
writeFileSync(path.join(output, 'fixture.html'), '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>');
writeFileSync(path.join(output, 'fixture.tsx'), `import React from'react';import{createRoot}from'react-dom/client';import'./fixture-mocks';import{AppThemeProvider,usePalettePreferences}from'../../src/components/AppThemeProvider';import{useTheme}from'next-themes';import{AgentChatView}from'../../src/views/AgentChatView';import{useAgentChat}from'../../src/lib/agentChat';
function Fixture(){window.__agentState=useAgentChat();const{setTheme}=useTheme();const{setPalette}=usePalettePreferences();window.__appearance=(mode)=>{setPalette('everforest');setTheme(mode)};return <main data-agent-workspace style={{height:'100dvh',padding:16,overflow:'hidden'}}><AgentChatView language="zh" workspaceContext={{workspaceRoot:'D:/研究/工作区'}}/></main>}createRoot(document.getElementById('root')).render(<AppThemeProvider><Fixture/></AppThemeProvider>);`);
const mockFile = path.join(output, 'fixture-mocks.ts');
const invokeFile = path.join(root, 'src/lib/invoke').replaceAll('\\', '/');
const server = await createAgentFixtureServer({ root, optimizeDeps: { entries: ['.integration/agent-attachments/fixture.html'] },
  plugins: [{ name: 'attachment-native-boundary', resolveId(source, importer) {
    if (['@tauri-apps/api/event', '@tauri-apps/plugin-dialog', '@tauri-apps/api/webview', '@/lib/invoke', '@/lib/invoke.ts'].includes(source) || source.replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invokeFile) return mockFile;
    if (importer && source.startsWith('.') && path.resolve(path.dirname(importer.split('?')[0]), source).replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invokeFile) return mockFile;
  } }], server: { host: '127.0.0.1', port: 1467 } });
const executablePath = process.env.PANOON_BROWSER_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync); assert(executablePath);
const checks = [], errors = [], metrics = []; let browser, page, passed = false;
const record = text => { checks.push(text); console.log('PASS ' + text); };
const draft = () => page.locator('#agent-draft');
const attachments = () => page.locator('[data-agent-attachment]');
const send = () => page.getByRole('button', { name: '发送消息', exact: true });
const calls = action => page.evaluate(action => window.__agentQA.calls.filter(call => call.args?.request?.action === action), action);
const screenshot = name => page.screenshot({ path: path.join(output, name + '.png'), fullPage: true, animations: 'disabled' });
async function chooseNative(entries) {
  await page.evaluate(entries => { const qa = window.__agentQA; qa.dialogPaths = entries.map(item => item.path); for (const item of entries) qa.nativeSources[item.path] = item; }, entries);
  // The new-conversation pill reveals attachment/model actions on activation.
  if (await page.locator('[data-composer-intro="collapsed"]').count()) await draft().click();
  await page.getByRole('button', { name: '添加图片或文件', exact: true }).click();
}
async function inputFiles(type, files, text = '') {
  await draft().evaluate((input, { type, files, text }) => {
    const data = new DataTransfer();
    for (const file of files) data.items.add(new File([Uint8Array.from(atob(file.dataBase64), c => c.charCodeAt(0))], file.name, { type: file.mimeType || 'application/octet-stream' }));
    if (text) data.setData('text/plain', text);
    const event = type === 'paste' ? new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }) : new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data });
    input.dispatchEvent(event);
  }, { type, files, text });
}
async function switchSession(id) {
  await page.getByRole('button', { name: '会话列表', exact: true }).click();
  await page.locator(`[data-agent-session-id="${id}"]`).click();
  await page.locator('[data-agent-sessions]').waitFor({ state: 'hidden' });
}
const source = (name, content, image = false) => ({ path: 'D:/用户选择/' + name, name, dataBase64: image ? Buffer.concat([Buffer.from(png, 'base64'), Buffer.from(content)]).toString('base64') : Buffer.from(content).toString('base64') });
try {
  await server.listen(); browser = await chromium.launch({ executablePath, headless: true });
  page = await browser.newPage({ viewport: { width: 1280, height: 820 }, reducedMotion: 'reduce' }); page.setDefaultTimeout(12000);
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('http://127.0.0.1:1467/.integration/agent-attachments/fixture.html'); await draft().waitFor();
  await page.waitForFunction(() => window.__agentState.ready && window.__agentState.candidates.length && !!window.__agentQA.nativeDrop);
  const firstImage = source('研究区域.png', 'first', true), firstFile = source('街景编号.txt', 'pano-001\npano-002');
  await chooseNative([firstImage, firstFile]); await attachments().nth(1).waitFor();
  assert.equal(await attachments().count(), 2); assert.equal(await attachments().locator('img').count(), 1);
  assert.equal(await attachments().getByText('D:/用户选择/', { exact: false }).count(), 0);
  await page.getByRole('button', { name: '移除附件: 街景编号.txt', exact: true }).click(); assert.equal(await attachments().count(), 1);
  const dialog = await page.evaluate(() => window.__agentQA.calls.find(call => call.command === 'dialog_open')); assert.deepEqual(dialog.args, { multiple: true, directory: false });
  record('Native multi-file selection uses real attachment previews, compact labels and per-file removal without showing source paths');

  await draft().fill('查看区域'); await draft().evaluate(input => input.setSelectionRange(2, 2));
  const pasted = { name: '粘贴截图.png', dataBase64: Buffer.concat([Buffer.from(png, 'base64'), Buffer.from('pasted')]).toString('base64'), mimeType: 'image/png' };
  await inputFiles('paste', [pasted], '这张'); await attachments().nth(1).waitFor();
  assert.equal(await draft().inputValue(), '查看这张区域');
  const pastedImport = await page.evaluate(() => window.__agentQA.calls.filter(call => call.command === 'agent_import_attachment').at(-1));
  assert.equal(pastedImport.args.request.name, '粘贴截图.png'); assert.equal(pastedImport.args.request.dataBase64, pasted.dataBase64); assert.equal(pastedImport.args.request.path, undefined);
  await inputFiles('drop', [{ name: '拖入清单.csv', dataBase64: Buffer.from('panoid,city\n1,Quito').toString('base64') }]); await attachments().nth(2).waitFor();
  assert.equal(await attachments().count(), 3); record('Clipboard preserves selected text insertion and imports real FileReader bytes; DOM drag and drop adds ordinary files');

  await inputFiles('paste', [pasted]); await page.waitForFunction(() => window.__agentQA.calls.filter(call => call.command === 'agent_import_attachment').length >= 5); assert.equal(await attachments().count(), 3);
  await page.evaluate(() => { window.__agentQA.importError = 'agent_attachment_unreadable'; }); await chooseNative([source('不能读取.txt', 'bad')]);
  await page.getByRole('button', { name: '错误详情', exact: true }).waitFor(); assert.equal(await attachments().count(), 3); assert.equal(await draft().inputValue(), '查看这张区域');
  await page.evaluate(() => { window.__agentQA.importError = ''; });
  await page.getByRole('button', { name: '移除附件: 粘贴截图.png', exact: true }).click(); await page.getByRole('button', { name: '移除附件: 拖入清单.csv', exact: true }).click();
  await page.evaluate(() => { window.__agentQA.sendError = 'agent_runtime_disconnected'; });
  await send().click(); await page.getByRole('button', { name: '错误详情', exact: true }).waitFor();
  const reserved = (await calls('create')).at(-1); const reservedId = await page.evaluate(() => sessionStorage.getItem('panoone.agent.selected'));
  assert.equal((await calls('create')).length, 1); assert.equal(reserved.args.request.agentId, 'codex'); assert.ok(reservedId);
  assert.equal(await draft().inputValue(), '查看这张区域'); assert.equal(await attachments().count(), 1);
  const migrated = await page.evaluate(id => ({ text: window.__agentState.drafts[id], files: window.__agentState.draftAttachments[id], oldText: window.__agentState.drafts['new-codex'], oldFiles: window.__agentState.draftAttachments['new-codex'] }), reservedId);
  assert.equal(migrated.text, '查看这张区域'); assert.equal(migrated.files.length, 1); assert.equal(migrated.oldText, undefined); assert.equal(migrated.oldFiles, undefined);
  await page.evaluate(() => { window.__agentQA.sendError = ''; }); await draft().fill('');
  record('A first-send failure selects its single created session and migrates text and attachment drafts for retry without an extra empty conversation');
  assert.equal(await send().isEnabled(), true); await send().click(); await page.getByRole('button', { name: '停止回复', exact: true }).waitFor();
  const firstSend = (await calls('send')).at(-1).args.request; assert.equal(firstSend.text, ''); assert.equal(firstSend.attachments.length, 1); assert.deepEqual(Object.keys(firstSend.attachments[0]), ['id']); assert.match(firstSend.attachments[0].id, /^[a-f0-9]{64}$/);
  assert.equal((await calls('create')).length, 1); assert.equal(firstSend.sessionId, reservedId); assert.equal(firstSend.attachments[0].id, migrated.files[0].id);
  const a = firstSend.sessionId; await page.locator('[data-message-attachment="' + firstSend.attachments[0].id + '"]').waitFor();
  assert.equal(await attachments().count(), 0); await page.evaluate(id => window.__agentQA.finish(id, '已检查图片。'), a);
  record('Duplicate content stays deduplicated, failed imports preserve the draft, and attachment-only send carries IDs with visible history');

  const aFile = source('A会话草稿.txt', 'A draft'); await chooseNative([aFile]); await attachments().waitFor(); await draft().fill('会话 A 草稿');
  await page.locator('[data-agent-toolbar]').getByRole('button', { name: '新建对话', exact: true }).click(); assert.equal(await attachments().count(), 0); assert.equal(await draft().inputValue(), '');
  await draft().fill('建立第二个研究对话'); await send().click(); await page.getByRole('button', { name: '停止回复', exact: true }).waitFor(); const b = (await calls('send')).at(-1).args.request.sessionId;
  await page.evaluate(id => window.__agentQA.finish(id, '第二个会话已建立。'), b); await inputFiles('paste', [pasted]); await attachments().waitFor(); await draft().fill('会话 B 草稿');
  await switchSession(a); assert.equal(await draft().inputValue(), '会话 A 草稿'); assert.equal(await attachments().getByText('A会话草稿.txt', { exact: true }).count(), 1);
  await page.evaluate(() => { window.__agentQA.holdImport = true; }); await chooseNative([source('延迟导入.txt', 'held import')]);
  await page.waitForFunction(() => !!window.__agentQA.releaseImport); await switchSession(b); assert.equal(await draft().inputValue(), '会话 B 草稿');
  await page.evaluate(() => window.__agentQA.releaseImport()); await page.waitForFunction(id => window.__agentState.draftAttachments[id]?.length === 2, a);
  assert.equal(await attachments().count(), 1); assert.equal(await attachments().getByText('粘贴截图.png', { exact: true }).count(), 1);
  await switchSession(a); assert.equal(await attachments().count(), 2); await switchSession(b);
  record('Text and attachment drafts stay isolated by conversation, including a native import completed after switching to another conversation');

  await page.evaluate(() => { window.__agentQA.sendError = 'agent_runtime_disconnected'; }); await send().click();
  await page.getByRole('button', { name: '错误详情', exact: true }).waitFor(); assert.equal(await draft().inputValue(), '会话 B 草稿'); assert.equal(await attachments().count(), 1);
  await page.evaluate(() => { window.__agentQA.sendError = ''; }); await send().click(); await page.getByRole('button', { name: '停止回复', exact: true }).waitFor();
  assert.equal(await draft().inputValue(), ''); assert.equal(await attachments().count(), 0); assert.equal(await page.locator('[data-message-attachment]').count(), 1);
  await page.evaluate(id => window.__agentQA.finish(id, '图片已读取。'), b); await switchSession(a); assert.equal(await attachments().count(), 2); assert.equal(await draft().inputValue(), '会话 A 草稿');
  record('A failed send keeps text and attachments for retry; success clears only the sent draft and leaves other conversation drafts intact');

  await page.getByRole('button', { name: '会话列表', exact: true }).click(); await page.getByRole('combobox', { name: '选择本机 Agent', exact: true }).click(); await page.getByRole('option', { name: 'DSH', exact: true }).click();
  await page.locator('[data-agent-sessions]').waitFor({ state: 'hidden' }); await chooseNative([source('DSH图片.png', 'dsh', true)]); await attachments().waitFor();
  await page.getByText('DSH 当前以本地文件路径接收图片，能否读取取决于客户端能力。', { exact: true }).waitFor();
  const nativeFile = source('桌面拖入.txt', 'native drop'); await page.evaluate(file => { window.__agentQA.nativeSources[file.path] = file; }, nativeFile);
  await page.evaluate(file => window.__agentQA.nativeDrop([file.path], { x: -200, y: -200 }), nativeFile); assert.equal(await attachments().count(), 1);
  await page.locator('[data-agent-chat]').evaluate((element, file) => { const rect = element.getBoundingClientRect(); const scale = devicePixelRatio || 1; window.__agentQA.nativeDrop([file.path], { x: (rect.left + 30) * scale, y: (rect.top + 100) * scale }); }, nativeFile);
  await attachments().nth(1).waitFor(); assert.equal(await attachments().count(), 2);
  record('DSH shows the truthful local-path capability note, and native desktop drop accepts only paths dropped inside the Agent view');

  for (const [width, height, mode] of [[1280, 820, 'dark'], [390, 844, 'light']]) {
    await page.setViewportSize({ width, height }); await page.evaluate(mode => window.__appearance(mode), mode); await page.waitForFunction(mode => document.documentElement.dataset.theme === mode, mode); await page.evaluate(() => document.fonts.ready);
    const boxes = await page.locator('.agent-composer').evaluate(element => { const r = element.getBoundingClientRect(); return { bottom: r.bottom, right: r.right, width: document.documentElement.scrollWidth, viewport: innerWidth }; });
    metrics.push({ width, height, mode, ...boxes }); assert(boxes.width <= width + 1); assert(boxes.right <= width + 1); assert(boxes.bottom <= height + 1); await screenshot('attachments-' + width + '-' + mode);
  }
  record('Attachment previews, the compact composer and capability note fit dark desktop and light 390px layouts');
  assert.deepEqual(errors, []); passed = true;
} catch (error) {
  errors.push({ message: error.message, stack: error.stack }); await screenshot('failure').catch(() => {}); throw error;
} finally {
  writeFileSync(path.join(output, 'report.json'), JSON.stringify({ passed, checks, errors, metrics, realModelCalls: 0, downloads: 0 }, null, 2)); console.log(JSON.stringify({ passed, checks, errors, output }, null, 2));
  await browser?.close(); await server.close();
}
