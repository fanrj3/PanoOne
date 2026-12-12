import assert from "node:assert/strict";
import ts from "typescript";

export function assertAppControllerBoundary(file, expected) {
  const counts = Object.fromEntries(Object.keys(expected).map((name) => [name, 0]));
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && Object.hasOwn(counts, node.expression.text)) counts[node.expression.text] += 1;
    node.forEachChild(visit);
  }
  visit(file);
  assert.deepEqual(counts, expected);
}
