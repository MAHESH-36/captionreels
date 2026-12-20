import { Sparkles, SlidersHorizontal, Type, Download } from 'lucide-react';
import type { TabId } from '../types/captions';

export const STUDIO_TABS: { id: TabId; label: string; icon: typeof Sparkles }[] = [
  { id: 'styles', label: 'Styles', icon: Sparkles },
  { id: 'customize', label: 'Customize', icon: SlidersHorizontal },
  { id: 'edit', label: 'Edit Text', icon: Type },
  { id: 'export', label: 'Export', icon: Download },
];

interface BottomNavProps {
  activeTab: TabId;
  onChangeTab: (tab: TabId) => void;
}

export function BottomNav({ activeTab, onChangeTab }: BottomNavProps) {
  return (
    <nav
      aria-label="Caption Studio Controls"
      className="fixed right-0 bottom-0 left-0 z-40 border-t border-white/[0.08] bg-[#0D0D11]/95 backdrop-blur-md pb-safe lg:hidden"
    >
      <div className="grid h-14 grid-cols-4 items-center px-1">
        {STUDIO_TABS.map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => onChangeTab(tab.id)}
              aria-current={active ? 'page' : undefined}
              className={`flex min-h-[46px] cursor-pointer flex-col items-center justify-center gap-0.5 rounded-xl px-1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D4F82A] ${
                active ? 'text-[#D4F82A]' : 'text-[#A1A1AA] hover:text-white'
              }`}
            >
              <Icon
                className={`h-5 w-5 ${active ? 'stroke-[2.4]' : 'stroke-[1.9]'}`}
                aria-hidden="true"
              />
              <span className="whitespace-nowrap text-[11px] font-semibold tracking-tight">
                {tab.label}
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
