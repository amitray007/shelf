export function renderLiveCaret(user: Record<string, unknown>, owner = document): HTMLElement {
  const caret = owner.createElement('span');
  caret.className = user.kind === 'agent' ? 'doc-caret doc-caret-agent' : 'doc-caret';

  const label = owner.createElement('span');
  label.className = 'doc-caret-label';
  if (user.kind === 'agent') {
    const icon = owner.createElement('span');
    icon.className = 'doc-caret-robot';
    icon.setAttribute('role', 'img');
    icon.setAttribute('aria-label', 'Agent');
    label.append(icon);
  }
  label.append(typeof user.name === 'string' ? user.name : 'Collaborator');
  if (user.kind === 'agent' && typeof user.status === 'string' && user.status !== '') {
    const status = owner.createElement('span');
    status.className = 'doc-caret-status';
    status.textContent = user.status;
    label.append(status);
  }
  caret.append(label);
  return caret;
}
