import { Clapperboard, History, Settings } from 'lucide-react';
import type { ActiveView } from '../types';
import type { ActiveTask } from '../utils/activeTask';

interface MobileBottomNavProps {
  activeView: ActiveView;
  onSelectView: (view: ActiveView) => void;
  activeTask: ActiveTask;
}

export function MobileBottomNav({
  activeView,
  onSelectView,
  activeTask,
}: MobileBottomNavProps) {
  const showActiveDot =
    activeTask.status === 'running' || activeTask.status === 'waiting';

  const tabs: Array<{
    id: ActiveView;
    label: string;
    icon: typeof Clapperboard;
    showDot?: boolean;
  }> = [
    { id: 'flow', label: 'Crear', icon: Clapperboard, showDot: showActiveDot },
    { id: 'history', label: 'Historial', icon: History },
    { id: 'settings', label: 'Ajustes', icon: Settings },
  ];

  return (
    <nav
      aria-label="Navegación móvil"
      data-testid="mobile-bottom-nav"
      className="md:hidden fixed bottom-0 inset-x-0 z-40 border-t border-[#00f0ff]/30 bg-[#05060a]/92 backdrop-blur-xl pb-safe px-safe shadow-[0_-8px_28px_rgba(0,0,0,0.65)]"
    >
      <div className="grid grid-cols-3 items-center gap-1 px-2 py-1.5">
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const active = activeView === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => onSelectView(tab.id)}
              aria-current={active ? 'page' : undefined}
              className={`relative flex min-h-[48px] min-w-[44px] flex-col items-center justify-center gap-1 rounded-md border px-2 py-1.5 transition-all ${
                active
                  ? 'border-[#00f0ff]/55 bg-[#00f0ff]/12 text-[#00f0ff] shadow-[0_0_16px_rgba(0,240,255,0.22)]'
                  : 'border-transparent text-[#8EA2BD] active:bg-[#00f0ff]/10 hover:text-[#EEF5FF]'
              }`}
            >
              <span className="relative flex items-center justify-center">
                <Icon
                  className={`h-5 w-5 ${active ? 'text-[#00f0ff]' : 'text-[#8EA2BD]'}`}
                  aria-hidden="true"
                />
                {tab.showDot && (
                  <span
                    data-testid="mobile-nav-flow-active-dot"
                    aria-label="Tarea en curso"
                    className="absolute -top-0.5 -right-1.5 h-2 w-2 rounded-full bg-[#00f0ff] shadow-[0_0_8px_rgba(0,240,255,0.85)]"
                  />
                )}
              </span>
              <span
                className={`font-mono text-[10px] font-medium leading-none tracking-tight ${
                  active ? 'text-[#00f0ff]' : 'text-[#8EA2BD]'
                }`}
              >
                {tab.label}
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
