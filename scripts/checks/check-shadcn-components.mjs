import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const root = process.cwd();
const sourceRoots = ["src"];
const primitiveDirectory = path.join("src", "components", "ui");
const blockedElements = new Set([
  "button",
  "select",
  "option",
  "optgroup",
  "textarea",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "caption",
  "progress",
  "meter",
  "details",
  "summary",
  "dialog",
]);
const blockedRoles = new Set([
  "button", "checkbox", "combobox", "dialog", "alertdialog", "listbox",
  "menu", "menuitem", "menuitemcheckbox", "menuitemradio", "option",
  "progressbar", "radio", "radiogroup", "scrollbar", "slider", "spinbutton",
  "switch", "tab", "tablist", "tabpanel", "tooltip", "tree", "treeitem",
]);
const violations = [];
const platformExceptions = [];

function collectTypeScriptFiles(directory) {
  return fs.readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const relative = path.join(directory, entry.name);
    if (relative === primitiveDirectory) return [];
    if (entry.isDirectory()) return collectTypeScriptFiles(relative);
    return entry.isFile() && /\.tsx?$/.test(relative)
      ? [relative]
      : [];
  });
}

function attributeValue(attributes, name) {
  const attribute = attributes.find((entry) => ts.isJsxAttribute(entry) && entry.name.text === name);
  if (!attribute?.initializer) return null;
  const value = ts.isJsxExpression(attribute.initializer) ? attribute.initializer.expression : attribute.initializer;
  return value && (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) ? value.text : null;
}

function containingFunction(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isFunctionLike(parent)) return parent;
  }
  return null;
}

function isPlatformControl(node, element, file) {
  const declaration = node.parent;
  if (!ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name)) return false;
  const variable = declaration.name.text;
  const scope = containingFunction(node);
  if (!scope) return false;
  let fileType = false;
  let hidden = false;
  let attached = false;
  let offscreen = false;
  let readonly = false;
  function inspect(child) {
    if (ts.isBinaryExpression(child) && child.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isPropertyAccessExpression(child.left)) {
      const target = child.left;
      const owner = target.expression;
      if (ts.isIdentifier(owner) && owner.text === variable) {
        if (target.name.text === "type" && ts.isStringLiteral(child.right) && child.right.text === "file") fileType = true;
        if (target.name.text === "hidden" && child.right.kind === ts.SyntaxKind.TrueKeyword) hidden = true;
      }
      if (ts.isPropertyAccessExpression(owner) && ts.isIdentifier(owner.expression)
        && owner.expression.text === variable && owner.name.text === "style"
        && ts.isStringLiteral(child.right)) {
        if (target.name.text === "display" && child.right.text === "none") hidden = true;
        if (target.name.text === "inset" && child.right.text === "0 auto auto -9999px") offscreen = true;
      }
    }
    if (ts.isCallExpression(child) && ts.isPropertyAccessExpression(child.expression)) {
      const method = child.expression;
      if (["append", "appendChild", "prepend", "insertBefore", "replaceChildren"].includes(method.name.text)
        && child.arguments.some((argument) => ts.isIdentifier(argument) && argument.text === variable)) attached = true;
      if (ts.isIdentifier(method.expression) && method.expression.text === variable && method.name.text === "setAttribute"
        && ts.isStringLiteral(child.arguments[0]) && child.arguments[0].text === "readonly") readonly = true;
    }
    ts.forEachChild(child, inspect);
  }
  inspect(scope);
  if (element === "input" && fileType && (hidden || !attached)) return "hidden or detached OS file picker";
  if (file === path.join("src", "lib", "clipboard.ts") && element === "textarea" && readonly && offscreen) {
    return "offscreen readonly clipboard fallback";
  }
  return false;
}

const files = sourceRoots.flatMap(collectTypeScriptFiles);
for (const file of files) {
  const source = fs.readFileSync(path.join(root, file), "utf8");
  if (/from\s+["'][^"']*\/ui\/native-select["']/.test(source)) {
    violations.push(`${file}: use the official shadcn Select composition so popup menus follow application themes`);
  }
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const progressNames = new Set();
  for (const statement of ast.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)
      || !/\/ui\/progress$/.test(statement.moduleSpecifier.text)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const binding of bindings.elements) {
        if ((binding.propertyName ?? binding.name).text === "Progress") progressNames.add(binding.name.text);
      }
    } else if (bindings && ts.isNamespaceImport(bindings)) progressNames.add(`${bindings.name.text}.Progress`);
  }

  function visit(node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = ts.isIdentifier(node.tagName) ? node.tagName.text : null;
      const position = ast.getLineAndCharacterOfPosition(node.getStart(ast));
      const nativeTag = tag !== null && tag[0] === tag[0].toLowerCase();
      if (nativeTag && blockedElements.has(tag)) {
        violations.push(`${file}:${position.line + 1}: native <${tag}> must use the shadcn UI component`);
      }
      if (tag === "input") {
        const attributes = node.attributes.properties;
        const hiddenFilePicker = attributeValue(attributes, "type") === "file"
          && (attributeValue(attributes, "className") ?? "").split(/\s+/).includes("hidden-file-input");
        if (!hiddenFilePicker) violations.push(`${file}:${position.line + 1}: visible native <input> must use the shadcn Input component`);
        else platformExceptions.push(`${file}:${position.line + 1}: hidden OS file picker`);
      }
      const role = attributeValue(node.attributes.properties, "role");
      if (blockedRoles.has(role)) {
        violations.push(`${file}:${position.line + 1}: role="${role}" must use its shadcn primitive`);
      }
      if (progressNames.has(node.tagName.getText(ast)) && node.attributes.properties.some((attribute) =>
        ts.isJsxAttribute(attribute) && attribute.name.text === "max")) {
        violations.push(`${file}:${position.line + 1}: shadcn Progress requires a percentage value; convert counts to 0–100 instead of passing max`);
      }
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "createElement" && node.arguments[0]
      && ts.isStringLiteral(node.arguments[0])) {
      const element = node.arguments[0].text;
      if (element === "input" || blockedElements.has(element)) {
        const position = ast.getLineAndCharacterOfPosition(node.getStart(ast));
        const exception = isPlatformControl(node, element, file);
        if (exception) platformExceptions.push(`${file}:${position.line + 1}: ${exception}`);
        else violations.push(`${file}:${position.line + 1}: imperative <${element}> creation must use its shadcn primitive`);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(ast);
}

assert.deepEqual(violations, [], violations.join("\n"));
console.log(JSON.stringify({
  contract: "shadcn-business-component-source-v2",
  scannedRoots: sourceRoots,
  scannedFiles: files.length,
  platformExceptions,
  scope: "Static JSX, control roles, imported Progress max, and literal imperative control creation. Layout, imagery, domain geometry and generated third-party DOM require rendered review.",
  passed: true,
}));
