import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { secureDiagnosticsDirectory, initializeDirectories } from "./storage.js";

const windows = process.platform === "win32";
const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
const root = resolve(projectRoot, ".integration/runtime-logging/directory-security", randomUUID());
const powershell = join(process.env.SystemRoot || "C:/Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
function ps(script, directory) {
  return execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop'; ${script}`], {
    encoding: "utf8", windowsHide: true, timeout: 10000, env: { ...process.env, PANOON_ACL_DIRECTORY: directory },
  }).trim();
}
function descriptor(directory) {
  return ps("[System.IO.Directory]::GetAccessControl($env:PANOON_ACL_DIRECTORY,[System.Security.AccessControl.AccessControlSections]::Access).Sddl", directory);
}
function setDescriptor(directory, expression) {
  ps(`$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $acl=New-Object System.Security.AccessControl.DirectorySecurity; $acl.SetSecurityDescriptorSddlForm(${expression},[System.Security.AccessControl.AccessControlSections]::Access); [System.IO.Directory]::SetAccessControl($env:PANOON_ACL_DIRECTORY,$acl)`, directory);
}
const pythonHelper = `import sys; from pathlib import Path; sys.path.insert(0, str(Path('mapillary-runtime').resolve())); from runtime_log_writer import secure_diagnostics_directory; print(secure_diagnostics_directory(Path(sys.argv[1])))`;
function pythonSecurity(directory) {
  return execFileSync(process.env.PANOON_MAPILLARY_PYTHON || "python", ["-c", pythonHelper, directory], {
    encoding: "utf8", windowsHide: true, timeout: 15000, cwd: projectRoot,
  }).trim();
}

test("Windows诊断目录安全复用：Node与Python仅复用精确受保护DACL，否则收紧并重验", { skip: !windows }, async context => {
  await mkdir(root, { recursive: true });
  const results = [];
  for (const [runtime, secure] of [["node", secureDiagnosticsDirectory], ["python", pythonSecurity]]) {
    await context.test(runtime, async () => {
      const directory = join(root, runtime);
      await mkdir(directory);
      setDescriptor(directory, "('D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;'+$sid+')(A;OICI;GR;;;WD)')");
      const permissive = descriptor(directory);
      assert.match(permissive, /;;;WD\)/);
      assert.equal(secure(directory), "hardened");
      const privateAcl = descriptor(directory);
      assert.match(privateAcl, /^D:P/);
      assert(!privateAcl.includes(";;;WD)"));
      assert.equal(secure(directory), "reused");
      assert.equal(descriptor(directory), privateAcl, "A correct private descriptor must remain byte-for-byte unchanged.");
      await writeFile(join(directory, "owned-marker.txt"), "retained");

      // Correct principals alone are insufficient: all access must inherit to
      // both files and subdirectories without inherited/extra ACEs.
      setDescriptor(directory, "('D:P(A;OICI;FA;;;SY)(A;;FA;;;'+$sid+')')");
      assert.equal(secure(directory), "hardened");
      assert.equal(descriptor(directory), privateAcl);
      assert.equal(await readFile(join(directory, "owned-marker.txt"), "utf8"), "retained");

      // A limited current-user rule cannot be mistaken for FullControl.
      // It retains WRITE_DAC so this fixture can safely harden itself.
      setDescriptor(directory, "('D:P(A;OICI;FA;;;SY)(A;OICI;0x00060000;;;'+$sid+')')");
      assert.equal(secure(directory), "hardened");
      assert.equal(descriptor(directory), privateAcl);
      results.push({ runtime, hardenedExtraPrincipal: true, reusedWithoutDescriptorChange: true,
        hardenedMissingInheritance: true, hardenedLimitedAccess: true });
    });
  }
  const initialized = join(root, "node-initialize");
  await mkdir(initialized);
  assert.equal(secureDiagnosticsDirectory(initialized), "hardened");
  const before = descriptor(initialized);
  assert.match(initializeDirectories(initialized), /^[0-9a-f-]{36}$/i);
  assert.equal(descriptor(initialized), before);
  await writeFile(join(root, "verification.json"), JSON.stringify({ completed: true, root, results, initializedPrivateRoot: true }, null, 2));
});
