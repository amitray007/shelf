export function renderLiveCaret(user: Record<string, unknown>, owner = document): HTMLElement {
  const caret = owner.createElement('span');
  caret.className = user.kind === 'agent' ? 'doc-caret doc-caret-agent' : 'doc-caret';

  const label = owner.createElement('span');
  label.className = 'doc-caret-label';
  if (user.kind === 'agent') {
    const namespace = 'http://www.w3.org/2000/svg';
    const icon = owner.createElementNS(namespace, 'svg');
    icon.setAttribute('class', 'doc-caret-robot');
    icon.setAttribute('viewBox', '0 0 256 256');
    icon.setAttribute('fill', 'currentColor');
    const path = owner.createElementNS(namespace, 'path');
    // Phosphor Robot, regular weight.
    path.setAttribute(
      'd',
      'M200,48H136V16a8,8,0,0,0-16,0V48H56A32,32,0,0,0,24,80V192a32,32,0,0,0,32,32H200a32,32,0,0,0,32-32V80A32,32,0,0,0,200,48Zm16,144a16,16,0,0,1-16,16H56a16,16,0,0,1-16-16V80A16,16,0,0,1,56,64H200a16,16,0,0,1,16,16Zm-52-56H92a28,28,0,0,0,0,56h72a28,28,0,0,0,0-56Zm-24,16v24H116V152ZM80,164a12,12,0,0,1,12-12h8v24H92A12,12,0,0,1,80,164Zm84,12h-8V152h8a12,12,0,0,1,0,24ZM72,108a12,12,0,1,1,12,12A12,12,0,0,1,72,108Zm88,0a12,12,0,1,1,12,12A12,12,0,0,1,160,108Z',
    );
    icon.append(path);
    icon.setAttribute('role', 'img');
    icon.setAttribute('aria-label', 'Agent');
    label.append(icon);
  }
  if (user.kind === 'human' && typeof user.name === 'string') {
    const palette = ['--action-ink', '--warning', '--danger', '--text-subtle'];
    let hash = 2_166_136_261;
    for (const character of user.name) {
      hash = Math.imul(hash ^ (character.codePointAt(0) ?? 0), 16_777_619);
    }
    caret.style.setProperty('--doc-human-color', `var(${palette[(hash >>> 0) % palette.length]})`);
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
