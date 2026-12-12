import Ajv from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const ajv = new Ajv({ strict: false });
addFormats(ajv);
const validator = ajv.compile({ type: "object", additionalProperties: false, required: ["scope"],
  properties: { scope: { enum: ["run", "operation", "incident", "timeRange"] },
    runId: { type: "string", format: "uuid" }, incidentId: { type: "string", format: "uuid" },
    operationId: { type: "string", minLength: 1, maxLength: 256 },
    from: { type: "string", format: "date-time" }, to: { type: "string", format: "date-time" } },
  allOf: [
    { if: { properties: { scope: { const: "operation" } } }, then: { required: ["operationId"] } },
    { if: { properties: { scope: { const: "incident" } } }, then: { required: ["incidentId"] } },
    { if: { properties: { scope: { const: "timeRange" } } }, then: { required: ["from", "to"] } },
  ] });

export function validateReportScope(scope) {
  if (!validator(scope) || scope.from && scope.to && Date.parse(scope.from) > Date.parse(scope.to)) {
    throw Object.assign(new Error("诊断导出范围无效"), { code: "DIAGNOSTICS_SCOPE_INVALID", statusCode: 400 });
  }
}
