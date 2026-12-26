// Settings and MCP subpage regression. This uses the real views, shadcn
// primitives and theme provider; only desktop IPC is a local deterministic
// fixture. No agent process, model, MCP service or download is started.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { EXPECTED_TOOLS } from '../../mcp/test/fixtures/tool-names.mjs';
import { createAgentFixtureServer as createServer } from './agent-browser-fixture.mjs';
import { agentBoundarySource } from './agent-chat-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = path.join(root, '.integration/agent-subpages');
mkdirSync(output, { recursive: true });
writeFileSync(path.join(output, 'fixture.html'), '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>');
writeFileSync(path.join(output, 'fixture-mocks.ts'), agentBoundarySource.replace("if(command==='get_mcp_integration_status')return clone(qa.mcpStatus);", "if(command==='get_mcp_integration_status'){if(qa.mcpError)throw new Error(qa.mcpError);if(q.has('mcppending')&&!qa.mcpReleased)return await new Promise(resolve=>{qa.releaseMcp=()=>{qa.mcpReleased=true;resolve(clone(qa.mcpStatus))}});return clone(qa.mcpStatus)}"));
writeFileSync(path.join(output, 'fixture.tsx'), `import React,{useState} from 'react';import{createRoot}from'react-dom/client';import'./fixture-mocks';import{AppThemeProvider}from'../../src/components/AppThemeProvider';import{AIIntegrationView}from'../../src/views/AIIntegrationView';import'../../src/styles.css';function Fixture(){const[language,setLanguage]=useState('en');window.__agentLanguage=setLanguage;return <AppThemeProvider><main style={{height:'100dvh',display:'flex',minWidth:0,overflow:'hidden'}}><AIIntegrationView language={language}/></main></AppThemeProvider>}createRoot(document.getElementById('root')).render(<Fixture/>);`);
const invokeFile = path.resolve(root, 'src/lib/invoke').replaceAll('\\', '/');
const server = await createServer({ root, cacheDir: path.join(output, 'vite-cache'), logLevel: 'error', optimizeDeps: { entries: ['.integration/agent-subpages/fixture.html'] },
  plugins: [{ name: 'agent-subpages-native-boundary', enforce: 'pre', resolveId(source, importer) {
    if (source === '@tauri-apps/api/event' || source === '@/lib/invoke' || source === '@/lib/invoke.ts' || source.replaceAll('\\', '/').replace(/\.[jt]sx?$/, '') === invokeFile) return path.join(output, 'fixture-mocks.ts');
    if (!importer || !source.startsWith('.')) return;
    const resolved = path.resolve(path.dirname(importer.split('?')[0]), source).replaceAll('\\', '/').replace(/\.[jt]sx?$/, '');
    if (resolved === invokeFile) return path.join(output, 'fixture-mocks.ts');
  } }],
  server: { host: '127.0.0.1', port: 1448, strictPort: true, hmr: false, watch: null, fs: { allow: [root, realpathSync(path.join(root, 'node_modules'))] } },
});
const executablePath = process.env.PANOON_BROWSER_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(executablePath, 'Use an installed browser; do not download a test browser');
const url = 'http://127.0.0.1:1448/.integration/agent-subpages/fixture.html';
const errors = [], checks = [];
const pass = message => { checks.push(message); console.log('PASS ' + message); };
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, reducedMotion: 'reduce', permissions: ['clipboard-read', 'clipboard-write'] });
  await context.addInitScript(() => { localStorage.clear(); sessionStorage.clear(); localStorage.setItem('panoon.palette.v1', 'everforest'); localStorage.setItem('panoon.theme.v2', 'dark'); localStorage.setItem('panoon.contrast.v1', 'medium'); });
  const page = await context.newPage(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message)); page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto(url); await page.locator('#agent-draft').waitFor();

  // The chat route stays the primary surface. Settings and MCP are reached
  // from the official Popover, so direct subpage navigation does not add a
  // persistent second toolbar to the conversation.
  await page.getByRole('button', { name: 'Conversation options', exact: true }).click();
  await page.locator('[data-agent-actions]').getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('heading', { name: 'Local agents', exact: true }).waitFor();
  assert.equal(await page.locator('[data-agent-page-id] [data-agent-settings]').count(), 1);
  for (const id of ['codex', 'claude', 'dsh', 'opencode']) await page.locator(`[data-agent-setting-row="${id}"]`).waitFor();
  const settingsText = await page.locator('[data-agent-settings]').innerText();
  assert.equal(settingsText.includes('C:/Program Files/Codex/codex.exe'), false, 'Executable paths stay behind recovery details');
  assert.equal(settingsText.includes('C:/Users/研究员/.local/bin/claude.exe'), false);
  for (const id of ['codex','claude','dsh','opencode']) {
    const brand=page.locator(`[data-agent-setting-row="${id}"] [data-agent-brand="${id}"]`);
    assert.equal(await brand.count(),1);
    const mask=await brand.evaluate(async element=>{
      const css=getComputedStyle(element).maskImage;
      const source=css.slice(4,-1).replace(/^"|"$/g,'').replace(/\\(["\\])/g,'$1');
      if(css==='none')return{css,decoded:false};
      const image=new Image();image.src=source;
      try{await image.decode();return{css,decoded:image.naturalWidth>0&&image.naturalHeight>0};}catch{return{css,decoded:false};}
    });
    assert.notEqual(mask.css,'none',`${id} brand mask must parse as CSS`);assert(mask.decoded,`${id} SVG mask must load`);
  }
  await page.screenshot({path:path.join(output,'settings-1280px.png'),fullPage:true,animations:'disabled'});
  await page.setViewportSize({width:390,height:844});
  await page.screenshot({path:path.join(output,'settings-390px.png'),fullPage:true,animations:'disabled'});
  await page.setViewportSize({width:1280,height:820});
  const recovery = page.locator('[data-agent-setting-row="codex"]').getByRole('button', { name: 'Details Codex', exact: true });
  await recovery.click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  assert((await dialog.innerText()).includes('C:/Program Files/Codex/codex.exe'));
  await dialog.getByRole('button',{name:'Done',exact:true}).click();await dialog.waitFor({state:'hidden'});
  assert(await recovery.evaluate(element => document.activeElement === element), 'Closing details returns keyboard focus to its row');
  pass('Settings keeps the primary client list compact and reveals executable paths only in recovery details');

  await page.evaluate(() => { const candidate=window.__agentQA.candidates.find(item=>item.id==='dsh');candidate.path='C:/研究 项目/'+('very-long-workspace/'.repeat(18))+'DeepSeek Harness.exe';candidate.error='模拟启动失败：'+('请检查原客户端登录和网络。'.repeat(30)); });
  await page.getByRole('button',{name:'Scan again',exact:true}).click();
  await page.setViewportSize({width:390,height:844});
  await page.locator('[data-agent-setting-row="dsh"]').getByRole('button',{name:'Details DSH',exact:true}).click();
  await dialog.waitFor();
  assert((await dialog.innerText()).includes('DeepSeek Harness.exe'));
  const detailBounds=await dialog.boundingBox();assert(detailBounds&&detailBounds.x>=-1&&detailBounds.x+detailBounds.width<=391,JSON.stringify(detailBounds));
  assert(await dialog.evaluate(element=>element.scrollWidth<=element.clientWidth+1),'Long executable/error strings stay in the details surface');
  await page.screenshot({path:path.join(output,'details-long-path-390px.png'),fullPage:true,animations:'disabled'});
  await dialog.getByRole('button',{name:'Done',exact:true}).click();await dialog.waitFor({state:'hidden'});
  await page.setViewportSize({width:1280,height:820});
  pass('Long Chinese paths and startup errors fit the official details Dialog on a narrow viewport');

  const material = page.getByRole('combobox').first();
  await material.click(); await page.getByRole('listbox').waitFor();
  const materialOptions = await page.getByRole('option').allTextContents();
  assert.equal(materialOptions.length, 6); assert.deepEqual(new Set(materialOptions).size, 6);
  for (const option of await page.getByRole('option').all()) assert.equal(await option.locator('[data-agent-material-icon]').count(), 1, 'Material option has its own icon');
  await page.screenshot({path:path.join(output,'material-select.png'),fullPage:true,animations:'disabled'});
  await page.keyboard.press('Escape');
  pass('All six official conversation materials remain available through the shadcn Select');

  await page.getByRole('button', { name: 'Return to chat', exact: true }).click(); await page.locator('#agent-draft').waitFor();
  await page.getByRole('button', { name: 'Conversation options', exact: true }).click();
  await page.locator('[data-agent-actions]').getByRole('button', { name: 'MCP connection', exact: true }).click();
  await page.getByRole('heading', { name: 'Use PanoOne in an external client', exact: true }).waitFor();
  await page.getByText('Bundled resources ready', { exact: true }).waitFor();
  assert.equal(await page.locator('input[value*="Program Files"]').count(), 0, 'Long paths stay out of the initial MCP page');
  assert.equal(await page.locator('[data-mcp-connection] textarea:visible').count(),0,'Long generated text is hidden on the default page');
  await page.screenshot({path:path.join(output,'connection-1280px.png'),fullPage:true,animations:'disabled'});
  await page.setViewportSize({width:390,height:844});
  await page.screenshot({path:path.join(output,'connection-390px.png'),fullPage:true,animations:'disabled'});
  await page.setViewportSize({width:1280,height:820});
  const copyPrompt=page.getByRole('button',{name:'Copy connection prompt',exact:true});
  await copyPrompt.click();
  const copiedPrompt=await page.evaluate(()=>navigator.clipboard.readText());assert(copiedPrompt.includes('panoon.exe'));
  await page.getByRole('button',{name:'Setup and help',exact:true}).click();
  const details = page.locator('[data-mcp-details]');
  await details.getByRole('tab',{name:'Prompt',exact:true}).click();
  const promptBox = page.getByRole('textbox', { name: 'Connection prompt', exact: true });
  await promptBox.waitFor(); assert((await promptBox.inputValue()).includes('panoon.exe'));
  assert.equal(copiedPrompt.replaceAll('\r\n','\n'),await promptBox.inputValue());
  await details.getByRole('tab',{name:'Setup',exact:true}).click();
  const format=page.getByRole('combobox',{name:'Configuration format',exact:true});
  const generated=page.locator('#mcp-client-configuration');
  const sourcePath=await page.evaluate(()=>window.__agentQA.mcpStatus.command);
  const formats={};
  for(const label of ['Claude','Cursor','Codex','OpenCode','DSH','PowerShell']){
    await format.click();await page.getByRole('listbox').waitFor();await page.getByRole('option',{name:label,exact:true}).click();
    assert.equal(await generated.isEditable(),false);const content=await generated.inputValue();assert(content.includes('panoon.exe'));
    formats[label]=content;
    if(label==='Claude'||label==='Cursor'){const parsed=JSON.parse(content);assert.equal(parsed.mcpServers.panoone.command,sourcePath);assert.deepEqual(parsed.mcpServers.panoone.args,['mcp']);}
    if(label==='Codex')assert(content.includes('[mcp_servers.panoone]')&&content.includes(JSON.stringify(sourcePath)));
    if(label==='OpenCode')assert.deepEqual(JSON.parse(content).mcp.servers.panoone.command,[sourcePath,'mcp']);
    if(label==='DSH')assert(content.includes('@deepseek-ai/dsh-mcp-client')&&content.includes(JSON.stringify(sourcePath)));
    if(label==='PowerShell')assert(content.includes(`& '${sourcePath}' 'mcp'`));
    await page.getByRole('button',{name:'Copy configuration',exact:true}).click();
    assert.equal((await page.evaluate(()=>navigator.clipboard.readText())).replaceAll('\r\n','\n'),content);
  }
  assert.equal(formats.Claude,formats.Cursor);
  await details.getByRole('tab',{name:'Help',exact:true}).click();
  await details.getByText('Claude Desktop',{exact:true}).waitFor();
  await details.getByRole('tab',{name:'Check',exact:true}).click();
  await page.getByRole('button',{name:'Copy read-only check',exact:true}).click();
  assert((await page.evaluate(()=>navigator.clipboard.readText())).startsWith('Use PanoOne to check service status'));
  await page.getByRole('button',{name:/^View tool identifiers/}).click();
  assert.deepEqual((await page.locator('[data-mcp-identifiers] code').allTextContents()).sort(), EXPECTED_TOOLS);
  await page.getByRole('button',{name:/^View tool identifiers/}).click();
  await page.getByRole('button',{name:'Setup and help',exact:true}).click();
  pass('MCP connection keeps the prompt, client configuration and troubleshooting guide findable through progressive disclosure');
  pass('All six formats preserve literal installation paths, read-only generated text and exact clipboard content');

  for (const [language, heading, settingsName, clientHeading] of [
    ['zh','在外部客户端使用 PanoOne','设置','本机 Agent'],
    ['es','Usa PanoOne en un cliente externo','Ajustes','Agentes locales'],
    ['ja','外部クライアントで PanoOne を使う','設定','ローカルエージェント'],
    ['en','Use PanoOne in an external client','Settings','Local agents'],
  ]) {
    await page.evaluate(language => window.__agentLanguage(language), language);
    await page.getByRole('heading',{name:heading,exact:true}).waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `No narrow MCP overflow (${language})`);
    await page.getByRole('tab',{name:settingsName,exact:true}).click();
    await page.getByRole('heading',{name:clientHeading,exact:true}).waitFor();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `No narrow settings overflow (${language})`);
    const connectionTab = page.locator('[data-agent-destination="connection"]');
    await connectionTab.click(); await page.getByRole('heading',{name:heading,exact:true}).waitFor();
    await page.screenshot({path:path.join(output,`subpages-${language}-390px.png`),fullPage:true,animations:'disabled'});
  }
  pass('Settings and MCP render in all four languages without narrow viewport overflow');
  await page.evaluate(()=>{window.__agentQA.mcpStatus.ready=false;window.__agentQA.mcpStatus.missing=['mcp/src/server.bundle.mjs'];});
  await page.getByRole('button',{name:'Refresh',exact:true}).click();
  await page.getByText('Bundled resources missing',{exact:true}).waitFor();
  assert((await page.getByRole('alert').innerText()).includes('mcp/src/server.bundle.mjs'));
  assert(await copyPrompt.isDisabled());
  await page.evaluate(()=>{window.__agentQA.mcpError='Fixture resource read failure';});
  await page.getByRole('button',{name:'Refresh',exact:true}).click();
  await page.getByText('Check failed',{exact:true}).waitFor();
  await page.evaluate(()=>{window.__agentQA.mcpError='';window.__agentQA.mcpStatus.ready=true;window.__agentQA.mcpStatus.missing=[];});
  await page.getByRole('button',{name:'Retry',exact:true}).click();
  await page.getByText('Bundled resources ready',{exact:true}).waitFor();
  assert.equal(await copyPrompt.isDisabled(),false);
  pass('Missing resources block copying and a failed installation check recovers through Retry');

  await page.evaluate(()=>{document.execCommand=()=>false;Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async()=>{throw new Error('denied')}}});});
  await copyPrompt.click();
  await page.getByText('Copy failed. Select the text to copy manually, or try again.',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Setup and help',exact:true}).click();
  await details.getByRole('tab',{name:'Prompt',exact:true}).click();
  assert((await promptBox.inputValue()).includes(sourcePath));
  pass('Clipboard failure preserves the generated prompt and its manual-copy route');

  const pending=await context.newPage();pending.setDefaultTimeout(15000);pending.on('pageerror',error=>errors.push(error.message));
  await pending.addInitScript(()=>sessionStorage.setItem('panoone.agent.tab','connection'));
  await pending.goto(url+'?mcppending');
  await pending.getByText('Checking',{exact:true}).waitFor();
  assert(await pending.getByRole('button',{name:'Copy connection prompt',exact:true}).isDisabled());
  assert(await pending.getByRole('button',{name:'Refresh',exact:true}).isDisabled());
  await pending.getByRole('button',{name:'Setup and help',exact:true}).click();
  assert(await pending.getByRole('button',{name:'Copy configuration',exact:true}).isDisabled());
  assert.equal(await pending.locator('#mcp-client-configuration').inputValue(),'');
  await pending.evaluate(()=>window.__agentQA.releaseMcp());
  await pending.getByText('Bundled resources ready',{exact:true}).waitFor();
  assert.equal(await pending.getByRole('button',{name:'Copy connection prompt',exact:true}).isDisabled(),false);
  pass('Pending checks disable duplicate refresh and all generated configuration copying until ready');

  const web=await context.newPage();web.setDefaultTimeout(15000);web.on('pageerror',error=>errors.push(error.message));
  await web.addInitScript(()=>sessionStorage.setItem('panoone.agent.tab','connection'));
  await web.goto(url+'?browser');await web.getByText('Desktop app required',{exact:true}).waitFor();
  assert(await web.getByRole('button',{name:'Copy connection prompt',exact:true}).isDisabled());
  assert.equal(await web.evaluate(()=>window.__agentQA.calls.length),0);
  pass('Browser-only mode reads no desktop paths and performs no native IPC');

  for (const target of [page,pending,web]) assert.equal(await target.evaluate(()=>window.__agentQA.calls.some(call=>call.args?.request?.action==='send'||call.args?.request?.action==='create')),false);
  await page.setViewportSize({ width: 1280, height: 820 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  assert.deepEqual(errors, []);
  writeFileSync(path.join(output, 'report.json'), JSON.stringify({ passed: true, checks, errors }, null, 2));
  console.log(JSON.stringify({ passed: true, checks, errors }));
} catch (error) {
  writeFileSync(path.join(output, 'report.json'), JSON.stringify({ passed: false, checks, errors, failure: String(error.stack || error) }, null, 2));
  throw error;
} finally { await browser?.close(); await server.close(); }
