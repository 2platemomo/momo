import { formatBytes, formatRelativeDate, isActiveStatus, statusLabel } from '../lib/format';
import type { DownloadTask } from '../types';

export function ActivityView({ queue }: { queue: DownloadTask[] }) {
  const active = queue.filter(t => isActiveStatus(t.status)).length;
  const completed = queue.filter(t => t.status === 'completed').length;
  const failed = queue.filter(t => t.status === 'failed').length;
  return <section aria-labelledby="activity-heading" className="space-y-5">
    <div className="space-y-1.5">
      <p className="mono-label" style={{ color: 'var(--accent)' }}>Workspace activity</p>
      <h1 id="activity-heading" className="font-display" style={{ fontSize: 'clamp(2rem, 4vw, 3rem)' }}>Activity</h1>
      <p className="text-sm" style={{ color: 'var(--ink-muted)' }}>Current session download activity.</p>
    </div>
    <div className="activity-summary">
      {[['Active', active], ['Completed', completed], ['Failed', failed]].map(([label, count]) =>
        <div key={label} className="surface-panel p-4"><p className="mono-label">{label}</p><p className="activity-count">{count}</p></div>)}
    </div>
    {queue.length ? <div className="surface-panel p-4 space-y-3">
      {queue.map(task => <article key={task.id} className="activity-item">
        <div className="min-w-0"><h2 className="font-medium">{task.title}</h2>
          <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>{task.platform} · {formatRelativeDate(task.createdAt)}{task.downloadedBytes ? ` · ${formatBytes(task.downloadedBytes)}` : ''}</p>
        </div><span className="status-chip" data-tone={task.status === 'failed' ? 'err' : task.status === 'completed' ? 'ok' : 'neutral'}>{statusLabel(task.status)}</span>
      </article>)}
    </div> : <p className="surface-panel p-5 text-sm">No downloads in this session yet.</p>}
  </section>;
}
