import { Activity, Download, Library, Moon, Settings, Sun } from 'lucide-react';
import type { AppView } from '../types';

interface HeaderProps {
  activeView: AppView;
  onNavigate: (view: AppView) => void;
  activeCount: number;
  theme: 'paper' | 'obsidian';
  onToggleTheme: () => void;
}

const NAV_ITEMS: { id: AppView; index: string; label: string; icon: typeof Download }[] = [
  { id: 'download', index: '01', label: 'Video / Audio', icon: Download },
  { id: 'library', index: '02', label: 'Library', icon: Library },
  { id: 'activity', index: '03', label: 'Activity', icon: Activity },
  { id: 'settings', index: '04', label: 'Settings', icon: Settings },
];

export function Header({
  activeView,
  onNavigate,
  activeCount,
  theme,
  onToggleTheme,
}: HeaderProps) {
  return (
    <header className={'top-bar workspace-sidebar'}>
      <div className={'top-bar-inner workspace-sidebar-inner'}>
        <button
          type="button"
          className="brand-group"
          onClick={() => onNavigate('download')}
          aria-label="MOMO home"
        >
          <img
            className="brand-emblem"
            src="/momo-logo.png"
            alt=""
            width={32}
            height={32}
            style={{ borderRadius: '7px', flexShrink: 0, display: 'block' }}
            aria-hidden="true"
          />
          <span className="brand-wordmark">momo</span>
        </button>

        <nav className={'nav-tabs nav-tabs-web'} aria-label="Primary navigation">
          {NAV_ITEMS.map((item) => {
            const isCurrent = activeView === item.id;
            return (
              <button
                key={item.id}
                type="button"
                className="nav-tab"
                aria-current={isCurrent ? 'page' : undefined}
                onClick={() => onNavigate(item.id)}
              >
                <span className="nav-tab-index" aria-hidden="true">
                  <item.icon size={18} />
                </span>
                <span>{item.label}</span>
                {item.id === 'download' && activeCount > 0 && (
                  <span className="nav-badge" aria-label={`${activeCount} active downloads`}>
                    {activeCount}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="top-actions">
          <span className="sidebar-caption">Appearance</span>
          <button
            type="button"
            className="btn-icon"
            onClick={onToggleTheme}
            aria-label={theme === 'paper' ? 'Switch to Obsidian dark theme' : 'Switch to Rice Paper light theme'}
            title={theme === 'paper' ? 'Obsidian dark theme' : 'Rice Paper light theme'}
          >
            {theme === 'paper' ? <Moon size={16} aria-hidden="true" /> : <Sun size={16} aria-hidden="true" />}
          </button>
        </div>
      </div>
    </header>
  );
}
