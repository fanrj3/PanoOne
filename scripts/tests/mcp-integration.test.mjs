import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const sourcePath = path.resolve("src/lib/mcpIntegration.ts");
const compiled = ts.transpileModule(readFileSync(sourcePath, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2020 },
  fileName: sourcePath,
}).outputText;
const { createMcpAgentPrompt, createMcpConfiguration } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);
const launch = {
  command: String.raw`C:\Program Files\PanoOne\街景 O'Brien "preview"\panoon.exe`,
  args: ["mcp", String.raw`C:\项目\带空格\output`, `literal '$()' "quotes" \\ backtick \``, "line\nfeed\ttab\u007f"],
  serviceUrl: "http://127.0.0.1:8787/?label=街景&literal='$()'",
  platform: "windows",
};

test("Claude and Cursor JSON preserve the exact executable, arguments, and service URL", () => {
  for (const format of ["claude", "cursor"]) {
    assert.deepEqual(JSON.parse(createMcpConfiguration(launch, format)), {
      mcpServers: { panoone: { command: launch.command, args: launch.args, env: { PANOON_SERVICE_URL: launch.serviceUrl } } },
    });
  }
});

test("Codex TOML parses independently with Windows paths, Unicode, apostrophes, quotes, and control characters", () => {
  const decoded = JSON.parse(execFileSync("python", ["-c", "import json,sys,tomllib; print(json.dumps(tomllib.loads(sys.stdin.read())))"], {
    input: createMcpConfiguration(launch, "codex"),
    encoding: "utf8",
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
  }));
  assert.deepEqual(decoded, {
    mcp_servers: { panoone: { command: launch.command, args: launch.args, env: { PANOON_SERVICE_URL: launch.serviceUrl } } },
  });
});

test("OpenCode uses the schema written by the official v2 CLI", () => {
  assert.deepEqual(JSON.parse(createMcpConfiguration(launch, "opencode")), {
    mcp: { servers: { panoone: {
      type: "local",
      command: [launch.command, ...launch.args],
      environment: { PANOON_SERVICE_URL: launch.serviceUrl },
    } } },
  });
});

test("DSH emits a profile patch for dsh-mcp-client and the connection prompt is copy-ready", () => {
  const config = createMcpConfiguration(launch, "dsh");
  assert(config.includes("@deepseek-ai/dsh-mcp-client"));
  assert(config.includes("serverName: panoon"));
  assert(config.includes("transport: stdio"));
  assert(config.includes(JSON.stringify(launch.command)));
  const prompt = createMcpAgentPrompt(launch);
  assert(prompt.includes(JSON.stringify(launch.command)));
  assert(prompt.includes("panoon_status"));
  assert(prompt.includes("Do not install Node.js"));
  assert(createMcpAgentPrompt(launch, "zh").includes("请帮我把当前 AI 客户端连接到本机 PanoOne MCP"));
});

test("the launch command passes literal shell characters without evaluation", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "panoone-mcp-config-"));
  try {
    const values = ["mcp", "Unicode 街景", "space separated", "O'Brien", "literal $() & ; ` characters", "line\nfeed"];
    const script = path.join(directory, "街景 O'Brien script.mjs");
    writeFileSync(script, "process.stdout.write(JSON.stringify({arguments:process.argv.slice(2),serviceUrl:process.env.PANOON_SERVICE_URL}));\n");
    const command = createMcpConfiguration({ ...launch, command: process.execPath, args: [script, ...values], platform: process.platform === "win32" ? "windows" : "linux" }, "command");
    const output = process.platform === "win32"
      ? execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "[Console]::OutputEncoding = [Text.UTF8Encoding]::new(); " + command], { encoding: "utf8" })
      : execFileSync("/bin/sh", ["-c", command], { encoding: "utf8" });
    assert.deepEqual(JSON.parse(output.replace(/^\ufeff/, "")), {
      arguments: values,
      serviceUrl: launch.serviceUrl,
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("macOS and Linux configurations use POSIX quoting while Windows uses the PowerShell call operator", () => {
  for (const platform of ["macos", "linux"]) {
    const command = createMcpConfiguration({ ...launch, platform }, "command");
    assert(command.startsWith("PANOON_SERVICE_URL='"));
    assert(command.includes(`O'"'"'Brien`));
  }
  assert(createMcpConfiguration(launch, "command").includes("\n& 'C:\\Program Files\\PanoOne\\街景 O''Brien"));
});

 test("desktop MCP status command is registered and allowed for application windows", () => {
  const command="get_mcp_integration_status";
  assert(readFileSync("src-tauri/src/lib.rs","utf8").includes("commands::mcp::"+command));
  const permissions=readFileSync("src-tauri/permissions/application.toml","utf8");
  const application=permissions.split('identifier = "allow-application-commands"')[1]?.split('[[permission]]')[0];
  assert(application?.includes('"'+command+'"'), "MCP status must be in the application command allow list");
  const capability=JSON.parse(readFileSync("src-tauri/capabilities/default.json","utf8"));
  assert(capability.permissions.includes("allow-application-commands"));
  for (const window of ["main","start","progress"]) assert(capability.windows.includes(window));
});
