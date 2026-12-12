import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { build } from 'esbuild';

const bundled = await build({ entryPoints: [path.resolve('src/lib/agentPermissions.ts')], bundle: true, write: false, platform: 'node', format: 'esm' });
const { summarizeAgentPermission: summarize } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);
const permission = details => ({ requestId: 'test', details, createdAt: 1 });

test('Codex MCP approval separates the explicit reason, tool description and scope', () => {
  const result = summarize({ ...permission({ reason: '创建项目以保存这次街景采集。', _meta: { tool_description: '创建项目，不覆盖已有目录。', tool_params: { name: '纽约研究', parentDir: 'D:/研究' } } }), title: 'Allow the panoone MCP server to run tool "panoon_project_create"?' });
  assert.equal(result.reason, '创建项目以保存这次街景采集。');
  assert.equal(result.description, '创建项目，不覆盖已有目录。');
  assert.equal(result.toolName, 'panoon_project_create');
  assert.deepEqual(result.parameters, [{ key: 'name', value: '纽约研究' }, { key: 'parentDir', value: 'D:/研究' }]);
});

test('Tool descriptions, approval titles and generic messages never become invented reasons', () => {
  const result = summarize({ ...permission({ message: 'Allow download?', description: 'Download image files', _meta: { tool_params: { payload: { reason: 'a nested user field' } } } }), title: 'Please approve' });
  assert.equal(result.reason, undefined);
  assert.equal(result.description, 'Download image files');
  assert.deepEqual(result.parameters, []);
  assert.equal(summarize(permission('unstructured client detail')).reason, undefined);
});

test('Claude and ACP normalized reasons and inputs survive without exposing secret argument fields', () => {
  const result = summarize({ ...permission({}), reason: 'Read the project before resuming.', name: 'Read', input: { path: 'D:/研究/session.json', token: 'secret', apiKey: 'secret', password: 'secret', includeHistory: true } });
  assert.equal(result.reason, 'Read the project before resuming.');
  assert.equal(result.toolName, 'Read');
  assert.deepEqual(result.parameters, [{ key: 'path', value: 'D:/研究/session.json' }, { key: 'includeHistory', value: 'true' }]);
  assert.equal(summarize(permission({ justification: 'Check the output folder.' })).reason, 'Check the output folder.');
});
