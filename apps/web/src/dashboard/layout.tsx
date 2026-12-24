import { Button } from '@cloudflare/kumo/components/button';
import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import { CaretDownIcon } from '@phosphor-icons/react/CaretDown';
import { GearIcon } from '@phosphor-icons/react/Gear';
import { PlusIcon } from '@phosphor-icons/react/Plus';
import { SignOutIcon } from '@phosphor-icons/react/SignOut';
import { StackIcon } from '@phosphor-icons/react/Stack';
import { TrashIcon } from '@phosphor-icons/react/Trash';
import type { DashboardSession } from '@shelf/contracts';
import { useEffect, useRef, useState } from 'react';
import {
  isRouteErrorResponse,
  Link,
  Outlet,
  useLoaderData,
  useLocation,
  useNavigate,
  useParams,
  useRevalidator,
  useRouteError,
} from 'react-router';

import { ReloadButton } from '../components/boot-views.js';
import { ShelfBrand } from '../components/shelf-brand.js';
import { usePhone } from '../components/sheet/phone.js';
import { isModuleLoadFailure, warmModule } from '../module-recovery.js';
import { signOut } from './api.js';
import { DeleteWorkspaceDialog } from './delete-workspace-dialog.js';
import {
  type DashboardSection,
  PhoneBackLink,
  PhoneTabBar,
  useRestoredScroll,
} from './phone-navigation.js';
import { useSessionExpiryRedirect } from './session-expiry.js';
import { CreateWorkspaceDialog } from './workspace-dialog.js';
import './shell.css';
import './responsive.css';

export function DashboardLayout() {
  const session = useLoaderData() as DashboardSession;
  const params = useParams();
  useSessionExpiryRedirect();
  // Warm the sibling route chunks while the browser is idle so in-app
  // navigation resolves from cache instead of the network.
  useEffect(() => {
    const prefetch = () => {
      // oxlint-disable-next-line react/todo -- React Compiler cannot compile dynamic import() inside this idle prefetch callback.
      warmModule(import('./artifacts-page.js'));
      // oxlint-disable-next-line react/todo -- React Compiler cannot compile dynamic import() inside this idle prefetch callback.
      warmModule(import('./artifact-page.js'));
      // oxlint-disable-next-line react/todo -- React Compiler cannot compile dynamic import() inside this idle prefetch callback.
      warmModule(import('./trash-page.js'));
      // oxlint-disable-next-line react/todo -- React Compiler cannot compile dynamic import() inside this idle prefetch callback.
      warmModule(import('./access-page.js'));
      // oxlint-disable-next-line react/todo -- React Compiler cannot compile dynamic import() inside this idle prefetch callback.
      warmModule(import('./html-preview-settings-page.js'));
    };
    if (typeof window.requestIdleCallback === 'function') {
      const handle = window.requestIdleCallback(prefetch);
      return () => window.cancelIdleCallback(handle);
    }
    const handle = window.setTimeout(prefetch, 1500);
    return () => window.clearTimeout(handle);
  }, []);
  const location = useLocation();
  const navigate = useNavigate();
  const revalidator = useRevalidator();
  const [createOpen, setCreateOpen] = useState(false);
  const [deletingWorkspaceId, setDeletingWorkspaceId] = useState<string>();
  const [signOutFailed, setSignOutFailed] = useState(false);
  const readableWorkspaces = session.workspaces.filter((workspace) =>
    workspace.actions.includes('revision.read'),
  );
  const activeWorkspace =
    readableWorkspaces.find((workspace) => workspace.workspaceId === params.workspaceId) ??
    readableWorkspaces[0];
  const artifactsPath =
    activeWorkspace === undefined
      ? '/app'
      : `/app/w/${encodeURIComponent(activeWorkspace.workspaceId)}/artifacts`;
  const accessPath =
    activeWorkspace === undefined
      ? '/app/access'
      : `/app/w/${encodeURIComponent(activeWorkspace.workspaceId)}/access`;
  const trashPath =
    activeWorkspace === undefined
      ? '/app'
      : `/app/w/${encodeURIComponent(activeWorkspace.workspaceId)}/trash`;
  const accessActive = location.pathname.endsWith('/access');
  const trashActive = location.pathname.endsWith('/trash');
  const settingsActive = location.pathname === '/app/settings';
  const section: DashboardSection = accessActive
    ? 'access'
    : trashActive
      ? 'trash'
      : settingsActive
        ? 'settings'
        : 'artifacts';
  const phone = usePhone();
  const mainRef = useRef<HTMLElement>(null);
  useRestoredScroll(mainRef);
  const artifactOpen = params.artifactId !== undefined;
  const editorOpen = artifactOpen && location.pathname.split('/')[6] === 'live';

  const changeWorkspace = (workspaceId: string) => {
    const target = section === 'settings' ? 'artifacts' : section;
    void navigate(`/app/w/${encodeURIComponent(workspaceId)}/${target}`);
  };
  const createdWorkspace = (workspaceId: string) => {
    setCreateOpen(false);
    void revalidator.revalidate();
    changeWorkspace(workspaceId);
  };
  const deletedWorkspace = () => {
    setDeletingWorkspaceId(undefined);
    void revalidator.revalidate();
    // /app redirects to the first remaining workspace, or to the access page
    // when this session no longer reaches any workspace.
    void navigate('/app', { replace: true });
  };
  const leave = async () => {
    setSignOutFailed(false);
    try {
      await signOut();
      void navigate('/signin', { replace: true });
    } catch {
      setSignOutFailed(true);
    }
  };

  return (
    <div className="dashboard-shell" data-editor={editorOpen || undefined}>
      <header className="dashboard-bar">
        <div className="dashboard-location">
          <div className="dashboard-primary">
            <nav className="dashboard-context" aria-label="Workspace">
              {phone && artifactOpen ? (
                <PhoneBackLink label="artifacts" to={artifactsPath} />
              ) : (
                <Link className="dashboard-wordmark" to={artifactsPath}>
                  <ShelfBrand />
                </Link>
              )}
              <span className="location-separator" aria-hidden="true">
                /
              </span>
              <DropdownMenu>
                <DropdownMenu.Trigger
                  render={
                    <Button
                      aria-label={`Workspace menu, ${activeWorkspace?.workspaceId ?? 'no workspace grant'}`}
                      className="workspace-menu-trigger"
                      icon={StackIcon}
                      size="sm"
                      variant="ghost"
                    >
                      <span className="workspace-menu-label">
                        {activeWorkspace?.workspaceId ?? 'No workspace grant'}
                      </span>
                      <CaretDownIcon
                        aria-hidden="true"
                        className="workspace-menu-caret"
                        size={12}
                      />
                    </Button>
                  }
                />
                <DropdownMenu.Content align="start" className="workspace-menu-content">
                  <DropdownMenu.Group>
                    <DropdownMenu.Label>
                      <span>Workspaces</span>
                      <span>{readableWorkspaces.length}</span>
                    </DropdownMenu.Label>
                    {readableWorkspaces.length === 0 ? (
                      <DropdownMenu.Item disabled>No readable workspaces</DropdownMenu.Item>
                    ) : (
                      readableWorkspaces.map((workspace) => (
                        <DropdownMenu.Item
                          key={workspace.workspaceId}
                          onClick={() => changeWorkspace(workspace.workspaceId)}
                          selected={workspace.workspaceId === activeWorkspace?.workspaceId}
                        >
                          {workspace.workspaceId}
                        </DropdownMenu.Item>
                      ))
                    )}
                  </DropdownMenu.Group>
                  <DropdownMenu.Separator />
                  <DropdownMenu.Item icon={PlusIcon} onClick={() => setCreateOpen(true)}>
                    New workspace
                  </DropdownMenu.Item>
                  {activeWorkspace === undefined ? null : (
                    <>
                      <DropdownMenu.Separator />
                      <DropdownMenu.Item
                        icon={TrashIcon}
                        onClick={() => setDeletingWorkspaceId(activeWorkspace.workspaceId)}
                        variant="danger"
                      >
                        Delete workspace…
                      </DropdownMenu.Item>
                    </>
                  )}
                  {phone ? (
                    <>
                      <DropdownMenu.Separator />
                      <DropdownMenu.Item icon={SignOutIcon} onClick={() => void leave()}>
                        Sign out
                      </DropdownMenu.Item>
                    </>
                  ) : null}
                </DropdownMenu.Content>
              </DropdownMenu>
            </nav>

            <div className="dashboard-section-actions">
              <nav aria-label="Dashboard sections" className="dashboard-section-tabs">
                <Link
                  aria-current={
                    !accessActive && !trashActive && !settingsActive ? 'page' : undefined
                  }
                  to={artifactsPath}
                >
                  Artifacts
                </Link>
                <Link aria-current={accessActive ? 'page' : undefined} to={accessPath}>
                  Access
                </Link>
              </nav>
            </div>
          </div>

          <div className="dashboard-actions">
            {session.canManageSettings === true ? (
              <Link
                aria-current={settingsActive ? 'page' : undefined}
                aria-label="Settings"
                className="dashboard-trash-link"
                to="/app/settings"
              >
                <GearIcon aria-hidden="true" size={16} />
                <span>Settings</span>
              </Link>
            ) : null}
            <Link
              aria-current={trashActive ? 'page' : undefined}
              aria-label="Trash"
              className="dashboard-trash-link"
              to={trashPath}
            >
              <TrashIcon aria-hidden="true" size={16} />
              <span>Trash</span>
            </Link>
            <Button
              className="dashboard-sign-out"
              icon={SignOutIcon}
              onClick={() => void leave()}
              size="sm"
              type="button"
              variant="ghost"
            >
              Sign out
            </Button>
          </div>
        </div>
      </header>
      {signOutFailed ? (
        <p className="inline-notice" role="alert">
          Sign out failed. Your session is still active.
        </p>
      ) : null}
      <main className="dashboard-main" key={location.pathname} ref={mainRef}>
        <Outlet />
      </main>
      {phone && !editorOpen ? (
        <PhoneTabBar
          canManageSettings={session.canManageSettings === true}
          paths={{ access: accessPath, artifacts: artifactsPath, trash: trashPath }}
          scroller={mainRef}
          section={section}
        />
      ) : null}
      <CreateWorkspaceDialog
        onCreated={createdWorkspace}
        onOpenChange={setCreateOpen}
        open={createOpen}
      />
      <DeleteWorkspaceDialog
        onDeleted={deletedWorkspace}
        onOpenChange={(open) => {
          if (!open) setDeletingWorkspaceId(undefined);
        }}
        workspaceId={deletingWorkspaceId}
      />
    </div>
  );
}

export function DashboardLoading() {
  return (
    <div aria-busy="true" className="dashboard-loading">
      <div className="dashboard-loading-bar">
        <ShelfBrand />
        <span aria-hidden="true" className="dashboard-skeleton-pill" />
        <span aria-hidden="true" className="dashboard-skeleton-pill dashboard-skeleton-pill-end" />
      </div>
      <div className="dashboard-loading-body">
        {/* oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- Keep the existing live region and its layout without native output element behavior. */}
        <p className="visually-hidden" role="status">
          Opening workspace…
        </p>
        <span aria-hidden="true" className="dashboard-skeleton-heading" />
        <div aria-hidden="true" className="dashboard-skeleton-rows">
          <span />
          <span />
          <span />
          <span />
          <span />
          <span />
        </div>
      </div>
    </div>
  );
}

export function DashboardErrorBoundary() {
  const error = useRouteError();
  const location = useLocation();
  const message = isRouteErrorResponse(error)
    ? error.status === 403 && location.pathname === '/app/settings'
      ? 'Installation settings are available to owners only.'
      : error.status === 404
        ? 'This item could not be found.'
        : 'Shelf could not load this view.'
    : 'Shelf could not load this view.';
  return (
    <div className="dashboard-error">
      <span className="status-mark" aria-hidden="true" />
      <p className="eyebrow">Dashboard unavailable</p>
      <h1>{message}</h1>
      <p>Your content has not been changed. Try the artifact list again.</p>
      {isModuleLoadFailure(error) ? <ReloadButton /> : null}
      <Link className="control control-primary" to="/app">
        Back to artifacts
      </Link>
    </div>
  );
}
