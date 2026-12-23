import { ArrowLeftIcon } from '@phosphor-icons/react/ArrowLeft';
import { FilesIcon } from '@phosphor-icons/react/Files';
import { GearIcon } from '@phosphor-icons/react/Gear';
import { KeyIcon } from '@phosphor-icons/react/Key';
import { TrashIcon } from '@phosphor-icons/react/Trash';
import { type RefObject, useLayoutEffect } from 'react';
import { Link, useLocation, useNavigate, useNavigationType } from 'react-router';

import { isPhone } from '../components/sheet/phone.js';
import { historyPosition } from '../components/sheet/sheet-history.js';

export type DashboardSection = 'artifacts' | 'access' | 'trash' | 'settings';

interface PhoneTab {
  readonly icon: typeof KeyIcon;
  readonly label: string;
  readonly path: string;
  readonly section: DashboardSection;
}

/** The phone's main navigation. A tap on the open tab goes to its first page, then to the top. */
export function PhoneTabBar({
  canManageSettings,
  paths,
  scroller,
  section,
}: {
  readonly canManageSettings: boolean;
  readonly paths: Readonly<Record<'artifacts' | 'access' | 'trash', string>>;
  readonly scroller: RefObject<HTMLElement | null>;
  readonly section: DashboardSection;
}) {
  const { pathname, search } = useLocation();
  const tabs: readonly PhoneTab[] = [
    { icon: FilesIcon, label: 'Artifacts', path: paths.artifacts, section: 'artifacts' },
    { icon: KeyIcon, label: 'Access', path: paths.access, section: 'access' },
    { icon: TrashIcon, label: 'Trash', path: paths.trash, section: 'trash' },
    ...(canManageSettings
      ? [{ icon: GearIcon, label: 'Settings', path: '/app/settings', section: 'settings' } as const]
      : []),
  ];
  return (
    <nav aria-label="Dashboard sections" className="phone-tab-bar">
      {tabs.map((tab) => {
        const active = tab.section === section;
        return (
          <Link
            aria-current={active ? 'page' : undefined}
            key={tab.section}
            onClick={(event) => {
              if (pathname !== tab.path || search !== '') return;
              event.preventDefault();
              scroller.current?.scrollTo({ top: 0, behavior: 'smooth' });
            }}
            to={tab.path}
          >
            <tab.icon aria-hidden="true" size={22} weight={active ? 'fill' : 'regular'} />
            <span>{tab.label}</span>
          </Link>
        );
      })}
    </nav>
  );
}

/** The path at each position of this tab's history. */
const visitedPaths = new Map<number, string>();

/** Counts the steps back to the last visit of a page, or 0 when the history does not hold one. */
function stepsBackTo(path: string): number {
  const current = historyPosition();
  for (let position = current - 1; position >= 0; position -= 1) {
    if (visitedPaths.get(position) === path) return current - position;
  }
  return 0;
}

/** Goes back like the system gesture, so the list keeps its page, search and position. */
export function PhoneBackLink({ label, to }: { readonly label: string; readonly to: string }) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  return (
    <Link
      aria-label={`Back to ${label}`}
      className="phone-back"
      onClick={(event) => {
        const steps = stepsBackTo(to);
        if (steps === 0) return;
        event.preventDefault();
        void navigate(-steps);
        // A link used inside an embedded page adds steps of its own, which keep this page open.
        window.setTimeout(() => {
          if (window.location.pathname === pathname) void navigate(to);
        }, 300);
      }}
      to={to}
    >
      <ArrowLeftIcon aria-hidden="true" size={20} />
    </Link>
  );
}

const scrollPositions = new Map<string, number>();

/** Returns to the same place in a page after Back. The page scrolls inside the shell on a phone. */
export function useRestoredScroll(scroller: RefObject<HTMLElement | null>): void {
  const { key, pathname } = useLocation();
  // Without dependencies: one page can hold several steps of the history.
  useLayoutEffect(() => {
    visitedPaths.set(historyPosition(), pathname);
  });
  const navigationType = useNavigationType();
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element === null || !isPhone()) return;
    if (navigationType === 'POP') element.scrollTo({ top: scrollPositions.get(key) ?? 0 });
    const remember = () => scrollPositions.set(key, element.scrollTop);
    remember();
    element.addEventListener('scroll', remember, { passive: true });
    return () => element.removeEventListener('scroll', remember);
  }, [key, navigationType, scroller]);
}
