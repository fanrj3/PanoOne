import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { ensureWebRuntimeSession, installWebRuntimeBridge } from "../../../src/lib/webRuntime";
import { installRuntimeLogger, reportRuntimeError, runtimeLogSnapshot } from "../../../src/lib/runtimeLogger";
import { invoke } from "../../../src/lib/invoke";
import { exportRuntimeDiagnostics } from "../../../src/lib/diagnosticInvoke";
import { RuntimeErrorBoundary } from "../../../src/components/RuntimeErrorBoundary";
import { RuntimeDiagnosticsPanel } from "../../../src/components/RuntimeDiagnosticsPanel";
import { AppThemeProvider } from "../../../src/components/AppThemeProvider";
import { WebRuntimeDialogHost } from "../../../src/components/WebRuntimeDialogHost";
import { Button } from "../../../src/components/ui/button";
import { isWebRuntime } from "../../../src/lib/webRuntime";
import "../../../src/styles.css";
import "../../../src/components/runtimeDiagnostics.css";

function RenderingFailure(): React.ReactNode { throw new Error("React 渲染错误检查"); }
function LoggingChecks() {
  const [state, setState] = useState(runtimeLogSnapshot);
  const [response, setResponse] = useState("");
  useEffect(() => {
    const changed = () => setState(runtimeLogSnapshot());
    window.addEventListener("panoon-logging-status", changed);
    return () => window.removeEventListener("panoon-logging-status", changed);
  }, []);
  return <section>
    <button onClick={() => { void exportRuntimeDiagnostics(); }}>导出诊断文件</button>
    <button onClick={() => { void invoke("runtime_maintenance_status")
      .then(value => setResponse(JSON.stringify(value)))
      .catch(error => setResponse(String(error))); }}>执行普通状态命令</button>
    <output data-testid="ordinary-command">{response}</output>
    <output data-testid="logging-failure">{state.failure ?? ""}</output>
    <output data-testid="probe-failure">{state.probeFailure ?? ""}</output>
  </section>;
}
function Verification() {
  const [failed, setFailed] = useState(false);
  return <RuntimeErrorBoundary>{failed ? <RenderingFailure /> : <main>
    <h1>PanoOn 诊断界面验证</h1>
    <Button onClick={() => { Promise.reject(new Error("浏览器 Promise 错误检查")); }}>触发 Promise 错误</Button>
    <Button onClick={() => { setTimeout(() => { throw new Error("浏览器全局错误检查"); }, 0); }}>触发全局错误</Button>
    <Button onClick={() => setFailed(true)}>触发 React 错误</Button>
    <LoggingChecks />
    <RuntimeDiagnosticsPanel />
  </main>}</RuntimeErrorBoundary>;
}

const root = createRoot(document.getElementById("root")!);

async function bootstrap() {
  installWebRuntimeBridge();
  if (isWebRuntime()) root.render(<AppThemeProvider><WebRuntimeDialogHost /></AppThemeProvider>);
  await ensureWebRuntimeSession({ accessToken: "访问 Token", authenticate: "建立连接", authenticationHint: "输入本次验证服务输出的访问 Token" });
  installRuntimeLogger();
  if (new URLSearchParams(location.search).get("failure") === "bootstrap") throw new Error("界面启动错误检查");
  root.render(<AppThemeProvider><Verification /><WebRuntimeDialogHost /></AppThemeProvider>);
}
void bootstrap().catch((error) => {
  reportRuntimeError(error, "BOOTSTRAP_FAILED", "bootstrap");
  root.render(<AppThemeProvider><RuntimeDiagnosticsPanel reload /><WebRuntimeDialogHost /></AppThemeProvider>);
});
