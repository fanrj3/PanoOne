import { agentRequest, type AgentSession } from './agentChat';
import type { AgentConversationOverviewData, AgentOverviewRange } from './agentOverview';
import type { AgentDownloadOverviewData } from './agentDownloadOverview';
import { agentOverviewRevision, agentOverviewScope, conversationOverviewCache, downloadOverviewCache, readOverviewView } from './agentOverviewCache';
import { readSavedConversationOverview, readSavedDownloadOverview, saveOverviewSnapshot } from './agentOverviewPersistence';
import { isAppClosing } from './desktopClose';

export function conversationSnapshotKey(scope: string, range: AgentOverviewRange, timeZone: string) { return JSON.stringify([scope, range, timeZone]); }
export async function fetchConversationOverview(scope: string, range: AgentOverviewRange, timeZone: string) {
  const data = await agentRequest<AgentConversationOverviewData>({ action: 'overview', range, timeZone });
  saveOverviewSnapshot('conversation', conversationSnapshotKey(scope, range, timeZone), data);
  return data;
}
export async function fetchDownloadOverview(scope: string, refresh: boolean, verifyFiles = false) {
  const data = await agentRequest<AgentDownloadOverviewData>({ action: 'downloadOverview', workspaceDirs: JSON.parse(scope), ...(refresh ? { refresh: true } : {}), ...(verifyFiles ? { verifyFiles: true } : {}) });
  saveOverviewSnapshot('downloads', scope, data);
  return data;
}

let sessionRead: { startedAt: number; promise: Promise<{ sessions: AgentSession[] }> } | undefined;
/** Read-only work, intentionally independent of executable discovery or login. */
export async function prefetchAgentOverview(workspaceDirs: string[]) {
  if (isAppClosing()) return;
  const mapReady = import('@/components/agent/AgentDownloadMap').catch(() => undefined);
  const scope = agentOverviewScope(workspaceDirs);
  const { range } = readOverviewView(scope);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!sessionRead || Date.now() - sessionRead.startedAt > 5000) {
    sessionRead = { startedAt: Date.now(), promise: agentRequest<{ sessions: AgentSession[] }>({ action: 'list' }) };
    void sessionRead.promise.catch(() => { sessionRead = undefined; });
  }
  const { sessions } = await sessionRead.promise;
  if (isAppClosing()) return;
  const revision = agentOverviewRevision(sessions);
  const conversationKey = JSON.stringify([scope, revision, range, timeZone]);
  const downloadKey = JSON.stringify([scope, revision]);
  const savedConversation = readSavedConversationOverview(conversationSnapshotKey(scope, range, timeZone));
  const savedDownload = readSavedDownloadOverview(scope);
  if (savedConversation) conversationOverviewCache.seed(conversationKey, savedConversation);
  if (savedDownload) downloadOverviewCache.seed(downloadKey, savedDownload);
  await Promise.allSettled([
    conversationOverviewCache.read(conversationKey, () => fetchConversationOverview(scope, range, timeZone)),
    downloadOverviewCache.read(downloadKey, () => fetchDownloadOverview(scope, false)),
    mapReady,
  ]);
}
