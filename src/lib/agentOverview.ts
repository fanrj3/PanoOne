export type AgentOverviewRange = 'all' | '30d' | '7d';
export type AgentConversationOverviewData = {
  range: AgentOverviewRange;
  generatedAt: number;
  timeZone: string;
  periodStart: number | null;
  sessionCount: number;
  messageCount: number;
  userRequestCount: number;
  assistantReplyCount: number;
  activeDays: number;
  peakHour: { hour: number; count: number } | null;
  tokens: { input: number | null; output: number | null; total: number; recordedReplies: number; cacheRead?: number | null; cacheWrite?: number | null; reasoning?: number | null } | null;
  models: { name: string; replies: number; tokens: number | null; recordedReplies: number; sources?: string[] }[];
  unrecordedModelReplies: number;
  calendarStart: string;
  calendarEnd: string;
  activity: { date: string; requests: number }[];
};
