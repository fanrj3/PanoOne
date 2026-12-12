import { useEffect, useRef, useState } from 'react';
import type { Locale } from '@/i18n';
import { useAgentChatSelector } from '@/lib/agentChat';
import type { AgentConversationOverviewData, AgentOverviewRange } from '@/lib/agentOverview';
import type { AgentDownloadOverviewData } from '@/lib/agentDownloadOverview';
import { agentOverviewScope, agentOverviewRevision, conversationOverviewCache, downloadOverviewCache, OVERVIEW_CACHE_TTL, readOverviewView, writeOverviewView, type AgentOverviewView, type createOverviewCache } from '@/lib/agentOverviewCache';
import { conversationSnapshotKey, fetchConversationOverview, fetchDownloadOverview } from '@/lib/agentOverviewLoading';
import { readSavedConversationOverview, readSavedDownloadOverview } from '@/lib/agentOverviewPersistence';
import { AgentConversationOverview, type AgentOverviewTab } from './AgentConversationOverview';
import { AgentReadiness } from './AgentReadiness';

type Props = { language: Locale; active: boolean; workspaceDirs?: string[]; onOpenOutput?(path: string): void | Promise<void>; onOpenActivity?(): void };
type Snapshot<T> = { key: string; data?: T; loading: boolean; error?: string };
/** Keeps shared pending work alive while each mounted view owns only its subscription. */
function useOverviewSnapshot<T>(cache: ReturnType<typeof createOverviewCache<T>>, key: string, visible: boolean, request: (refresh: boolean, verifyFiles: boolean) => Promise<T>, errorCode: string, saved?: T) {
  const [snapshot, setSnapshot] = useState<Snapshot<T>>();
  const [refresh, setRefresh] = useState(0);
  const force = useRef<{ key: string; verifyFiles: boolean }>();
  // The request closure belongs to this exact key, including its workspace.
  if (saved) cache.seed(key, saved);
  const cached = cache.peek(key);
  useEffect(() => {
    if (!visible) return;
    let disposed = false; let timer: ReturnType<typeof setTimeout> | undefined;
    const current = cache.peek(key);
    const publish = (value: Snapshot<T>) => { if (!disposed) setSnapshot(value); };
    const schedule = (fetchedAt: number) => { timer = setTimeout(() => { if (!document.hidden) setRefresh(value => value + 1); }, Math.max(250, fetchedAt + OVERVIEW_CACHE_TTL - Date.now())); };
    const retry = force.current?.key === key;
    const verifyFiles = retry && force.current?.verifyFiles === true;
    force.current = undefined;
    if (!retry && current.fresh) { publish({ key, data: current.data, loading: false }); schedule(current.fetchedAt); }
    else {
      publish({ key, data: current.data, loading: true });
      const run = () => {
        const promise = cache.read(key, () => request(retry || current.data !== undefined, verifyFiles), retry);
        void promise.then(data => {
          publish({ key, data, loading: false });
          if (!disposed) schedule(cache.peek(key).fetchedAt);
        }).catch(() => { publish({ key, data: cache.peek(key).data, loading: false, error: errorCode }); });
      };
      run();
    }
    const resume = () => { if (!document.hidden && !cache.peek(key).fresh) setRefresh(value => value + 1); };
    document.addEventListener('visibilitychange', resume); window.addEventListener('focus', resume);
    return () => { disposed = true; clearTimeout(timer); document.removeEventListener('visibilitychange', resume); window.removeEventListener('focus', resume); };
  }, [cache, key, visible, refresh, errorCode]);
  const matching = snapshot?.key === key ? snapshot : undefined;
  return {
    data: cached.data ?? matching?.data,
    loading: matching?.loading ?? !cached.fresh,
    error: cached.fresh ? undefined : matching?.error,
    cached: cached.data !== undefined && !cached.fresh,
    refresh: () => { if (cache.peek(key).pending || matching?.loading) return; force.current = { key, verifyFiles: false }; setRefresh(value => value + 1); },
    verify: () => { if (cache.peek(key).pending || matching?.loading) return; force.current = { key, verifyFiles: true }; setRefresh(value => value + 1); },
  };
}

export function AgentConversationHome({ language, active, workspaceDirs = [], onOpenOutput, onOpenActivity }: Props) {
  const scope = agentOverviewScope(workspaceDirs);
  const [selection, setSelection] = useState<{ scope: string; view: AgentOverviewView }>(() => ({ scope, view: readOverviewView(scope) }));
  const view = selection.scope === scope ? selection.view : readOverviewView(scope);
  const { tab, range } = view;
  const select = (next: Partial<AgentOverviewView>) => {
    const updated = { ...view, ...next }; writeOverviewView(scope, updated); setSelection({ scope, view: updated });
  };
  // Streaming deltas do not re-aggregate history; completion changes its revision.
  const revision = useAgentChatSelector(state => agentOverviewRevision(state.sessions));
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const conversationKey = JSON.stringify([scope, revision, range, timeZone]);
  const downloadKey = JSON.stringify([scope, revision]);
  const conversations = useOverviewSnapshot(conversationOverviewCache, conversationKey, active && tab !== 'downloads', () => fetchConversationOverview(scope, range, timeZone), 'overview_unavailable', readSavedConversationOverview(conversationSnapshotKey(scope, range, timeZone)));
  const downloads = useOverviewSnapshot(downloadOverviewCache, downloadKey, active && tab === 'downloads', (refresh, verifyFiles) => fetchDownloadOverview(scope, refresh, verifyFiles), 'download_overview_unavailable', readSavedDownloadOverview(scope));
  return <div className="agent-conversation-home"><div className="agent-conversation-home-content">
    <h2 className="text-lg font-medium">{{ zh: '工作概况', en: 'Overview', es: 'Resumen', ja: '概要' }[language]}</h2>
    <AgentConversationOverview data={conversations.data} range={range} onRangeChange={(next: AgentOverviewRange) => select({ range: next })} tab={tab} onTabChange={(next: AgentOverviewTab) => select({ tab: next })} loading={conversations.loading} error={conversations.error} onRetry={conversations.refresh} language={language}
      downloads={downloads.data} downloadsLoading={downloads.loading} downloadsError={downloads.error}
      onRefreshDownloads={downloads.verify} onOpenOutput={onOpenOutput} onOpenActivity={onOpenActivity}
      cached={tab === 'downloads' ? downloads.cached : conversations.cached}
      onCheck={<AgentReadiness language={language} compact size="sm" />} />
  </div></div>;
}





