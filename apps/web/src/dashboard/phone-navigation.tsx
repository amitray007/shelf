import { ArrowLeftIcon } from '@phosphor-icons/react/ArrowLeft';
import { FilesIcon } from '@phosphor-icons/react/Files';
import { GearIcon } from '@phosphor-icons/react/Gear';
import { KeyIcon } from '@phosphor-icons/react/Key';
import { TrashIcon } from '@phosphor-icons/react/Trash';
import { type RefObject, useLayoutEffect } from 'react';
import { Link, useLocation, useNavigate, useNavigationType } from 'react-router';

import { isPhone } from '../components/sheet/phone.js';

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

function hasEarlierPage(): boolean {
  const state: unknown = window.history.state;
  return (
    typeof state === 'object' &&
    state !== null &&
    'idx' in state &&
    typeof state.idx === 'number' &&
    state.idx > 0
  );
}

/** Goes back like the system gesture, so the list keeps its page, search and position. */
export function PhoneBackLink({ label, to }: { readonly label: string; readonly to: string }) {
  const navigate = useNavigate();
  return (
    <Link
      aria-label={`Back to ${label}`}
      className="phone-back"
      onClick={(event) => {
        if (!hasEarlierPage()) return;
        event.preventDefault();
        void navigate(-1);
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
  const { key } = useLocation();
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
