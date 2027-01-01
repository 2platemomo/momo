import { useEffect, useRef, useState, type FormEvent } from 'react';
import { validateBackendApiUrl } from '../lib/security';
import './GuardianView.css';

type ComponentMetrics = {
  outcomes: Record<string, number>;
  cache: Record<string, number>;
  p50UpperMs: number | null;
  p95UpperMs: number | null;
  circuitOpen: boolean;
};
type Incident = {
  id: string;
  timestamp: number;
  component: string;
  severity: string;
  category: string;
  recommendation: string;
  confidence: string;
  resolvedAt: number | null;
};
type Overview = {
  enabled: boolean;
  uptimeSeconds: number;
  windowSeconds: number;
  components: Record<string, ComponentMetrics>;
  incidents: Incident[];
  audit: { timestamp: number; component: string; action: string }[];
  regressions: { component: string; recentP50UpperMs: number; baselineP50UpperMs: number }[];
  resources: { processCpuPercentAverage: number; peakResidentBytes: number | null; diskFreeBytes: number | null };
  ai: { enabled: boolean; calls: number; tokenBudget: number };
};

function validOverview(value: unknown): value is Overview {
  if (!value || typeof value !== 'object') return false;
  const data = value as Partial<Overview>;
  return typeof data.enabled === 'boolean' && typeof data.uptimeSeconds === 'number' &&
    typeof data.windowSeconds === 'number' && !!data.components && typeof data.components === 'object' &&
    Array.isArray(data.incidents) && Array.isArray(data.audit) && Array.isArray(data.regressions) &&
    !!data.resources && !!data.ai;
}

function dateTime(seconds: number) {
  return new Date(seconds * 1000).toLocaleString();
}

function latency(value: number | null) {
  return value === null ? 'Unavailable' : `≤ ${value} ms`;
}

function guardianBase(raw: string) {
  const checked = validateBackendApiUrl(raw);
  if (!checked.ok || (checked.url.startsWith('http:') &&
    !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(checked.url))) return null;
  return checked.url;
}

/** The parent should mount this only at the private owner route. The API enforces access. */
export default function GuardianView({ apiBase }: { apiBase: string }) {
  const [key, setKey] = useState('');
  const [overview, setOverview] = useState<Overview | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [analyses, setAnalyses] = useState<Record<string, string>>({});
  const activeKey = useRef('');
  const activeBase = useRef('');
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => {
    request.current?.abort();
    activeKey.current = '';
  }, []);

  async function load(ownerKey: string) {
    const base = guardianBase(apiBase);
    if (!base || (activeBase.current && activeBase.current !== base)) {
      setMessage('An HTTPS backend or loopback development URL is required.');
      return;
    }
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch(base + '/api/guardian/overview', {
        headers: { Authorization: `Bearer ${ownerKey}` },
        credentials: 'omit', cache: 'no-store', redirect: 'error', signal: controller.signal,
      });
      if (!response.ok) throw new Error(response.status === 401
        ? 'Owner key was rejected.' : 'Guardian is unavailable or rate limited.');
      const data: unknown = await response.json();
      if (!validOverview(data)) throw new Error('Guardian returned an invalid response.');
      if (controller.signal.aborted) return;
      activeKey.current = ownerKey;
      activeBase.current = base;
      setKey('');
      setOverview(data);
    } catch (error) {
      if (controller.signal.aborted) return;
      activeKey.current = '';
      setOverview(null);
      setMessage(error instanceof Error ? error.message : 'Could not reach Guardian.');
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (key.trim()) void load(key.trim());
  }

  function lock() {
    request.current?.abort();
    activeKey.current = '';
    activeBase.current = '';
    setKey('');
    setOverview(null);
    setAnalyses({});
    setMessage('');
    setBusy(false);
  }

  async function analyze(id: string) {
    const base = guardianBase(apiBase);
    if (!base || base !== activeBase.current || !activeKey.current) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch(base + '/api/guardian/incidents/' + encodeURIComponent(id) + '/analysis', {
        method: 'POST', headers: { Authorization: `Bearer ${activeKey.current}` },
        credentials: 'omit', cache: 'no-store', redirect: 'error', signal: controller.signal,
      });
      if (!response.ok) throw new Error('Local AI is unavailable or its budget is exhausted.');
      const data: unknown = await response.json();
      const result = (data as { analysis?: unknown }).analysis;
      if (typeof result !== 'string') throw new Error('Local AI returned an invalid response.');
      if (!controller.signal.aborted) setAnalyses(old => ({ ...old, [id]: result }));
    } catch (error) {
      if (!controller.signal.aborted) setMessage(error instanceof Error ? error.message : 'Local AI is unavailable.');
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <section className="guardian-view" aria-labelledby="guardian-heading">
    <p className="mono-label">Private workspace</p>
    <h1 id="guardian-heading" className="font-display">MOMO Guardian</h1>
    {!overview ? <form onSubmit={submit} className="guardian-card">
      <label htmlFor="guardian-key">Owner key</label>
      <input id="guardian-key" type="password" autoComplete="off" spellCheck={false}
        value={key} onChange={event => setKey(event.target.value)} className="field-input" />
      <p>Enter the server’s Guardian key. It stays in this page’s memory.</p>
      <button className="btn-primary" type="submit" disabled={busy || !key.trim()}>
        {busy ? 'Connecting…' : 'Unlock dashboard'}
      </button>
      {message && <p role="alert">{message}</p>}
    </form> : <>
      <div className="guardian-actions">
        <button className="btn-secondary" type="button" disabled={busy}
          onClick={() => void load(activeKey.current)}>{busy ? 'Refreshing…' : 'Refresh'}</button>
        <button className="btn-secondary" type="button" onClick={lock}>Lock dashboard</button>
      </div>
      {message && <p role="alert">{message}</p>}
      <div className="guardian-cards">
        <div className="guardian-card"><h2>Service</h2><p>{overview.enabled ? 'Monitoring enabled' : 'Monitoring disabled'}</p>
          <p>Process uptime {Math.floor(overview.uptimeSeconds / 60)} min</p></div>
        <div className="guardian-card"><h2>Incidents</h2>
          <p>{overview.incidents.filter(incident => incident.resolvedAt === null).length} active</p></div>
        <div className="guardian-card"><h2>AI usage</h2><p>{overview.ai.enabled ? 'Enabled' : 'Disabled'}</p>
          <p>{overview.ai.calls} calls · {overview.ai.tokenBudget} output-token daily budget</p></div>
      </div>
      <div className="guardian-card"><h2>Process resources</h2>
        <p>Average CPU {overview.resources.processCpuPercentAverage}%</p>
        <p>Peak memory {overview.resources.peakResidentBytes === null ? 'Unavailable' : `${Math.round(overview.resources.peakResidentBytes / 1048576)} MB`}</p>
        <p>Free disk {overview.resources.diskFreeBytes === null ? 'Unavailable' : `${Math.round(overview.resources.diskFreeBytes / 1048576)} MB`}</p>
      </div>
      <div className="guardian-card"><h2>Latency regressions</h2>
        {overview.regressions.length === 0 ? <p>No regression detected with sufficient samples.</p> :
          overview.regressions.map(row => <p key={row.component}>{row.component} · recent p50 ≤ {row.recentP50UpperMs} ms · baseline ≤ {row.baselineP50UpperMs} ms</p>)}
      </div>
      <div className="guardian-card">
        <h2>Component metrics</h2><p>Last {Math.round(overview.windowSeconds / 60)} minutes. Latency values are histogram upper bounds.</p>
        {Object.entries(overview.components).length === 0 ? <p>No observations yet.</p> :
          Object.entries(overview.components).map(([name, metric]) => <div key={name} className="guardian-row">
            <strong>{name}</strong><span>{Object.entries(metric.outcomes).map(([outcome, count]) => `${outcome}: ${count}`).join(' · ')}</span>
            <span>p50 {latency(metric.p50UpperMs)} · p95 {latency(metric.p95UpperMs)}</span>
            <span>Cache {metric.cache.hit ?? 0} hits / {metric.cache.miss ?? 0} misses</span>
            {metric.circuitOpen && <span>Circuit open</span>}
          </div>)}
      </div>
      <div className="guardian-card"><h2>Incident history</h2>
        {overview.incidents.length === 0 ? <p>No incidents recorded.</p> : overview.incidents.map(incident =>
          <div key={incident.id} className="guardian-row"><strong>{incident.id} · {incident.component}</strong>
            <span>{incident.severity} · {incident.category} · {incident.resolvedAt ? 'Resolved' : 'Active'}</span>
            <span>{dateTime(incident.timestamp)} · {incident.confidence}</span><span>{incident.recommendation}</span>
            {overview.ai.enabled && !analyses[incident.id] && <button className="btn-secondary" type="button" disabled={busy}
              onClick={() => void analyze(incident.id)}>Analyze with local AI</button>}
            {analyses[incident.id] && <p>{analyses[incident.id]}</p>}
          </div>)}
      </div>
      <div className="guardian-card"><h2>Recovery audit</h2>
        {overview.audit.length === 0 ? <p>No circuit actions recorded.</p> : overview.audit.map((entry, index) =>
          <p key={`${entry.timestamp}-${index}`}>{dateTime(entry.timestamp)} · {entry.component} · {entry.action}</p>)}
      </div>
    </>}
  </section>;
}
