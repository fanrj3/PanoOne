export type RuntimeLogLevel = "debug" | "info" | "warn" | "error" | "fatal";
export type DiagnosticsContext = Partial<Record<"originRunId" | "traceId" | "operationId" | "parentOperationId" | "requestId" | "collectionRequestId" | "sessionId" | "batchId" | "jobId" | "executionId" | "taskId" | "workerId" | "windowId", string>>;
export type RuntimeError = {
  errorId: string; incidentId: string; name: string; code: string; message: string; stack: string | null;
  causes: Array<Record<string, unknown>>; origin: string; retryable: boolean; details: Record<string, unknown>;
};
export type RuntimeLogEvent = {
  schemaVersion: 1; eventId: string; timestamp: string; monotonicMs: number; sequence: number; level: RuntimeLogLevel;
  component: "frontend"; event: string; message: string; hostId: string; runId: string; processInstanceId: string;
  producerId: string; pid: number; parentProcessInstanceId: string | null; context: DiagnosticsContext;
  data: Record<string, unknown>; error: RuntimeError | null; contentLimits: { truncated: boolean; fields: string[] };
};
export type LoggingStatus = {
  directory: string; runId: string; processInstanceId: string; queuedBytes: number; queuedEvents: number;
  lastPersistedSequence: number; failure: string | null; usageBytes: number; pendingReports: number;
  maintenanceFailure?: string | null;
  storage?: {
    usageBytes: number; logBytes: number; reportBytes: number; logBudgetBytes: number; reportBudgetBytes: number;
    overBudget: boolean; categories: Record<string, number>; totalHistory: number;
    history: Array<{ runId: string; startedAt: string; bytes: number; protected: boolean }>;
  };
};
export type DiagnosticsReportSummary = {
  reportId: string; revision: number; generatedAt: string; incidentId: string | null; completeForRequestedScope: boolean;
  hasReport?: boolean; state?: "pending" | "collecting" | "ready" | "failed"; exportError?: string | null;
};
export type DiagnosticsReportList = { total: number; reports: DiagnosticsReportSummary[] };
