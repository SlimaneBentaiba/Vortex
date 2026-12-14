// Settings shell (v1): account state, backend status, memory link and sign out.
// Later phases (R5) extend this screen; it intentionally stores no data and
// never contains credentials or a hardcoded account.

const BACKEND_TEXT = {
  online: 'Backend online',
  offline: 'Backend unreachable',
  unconfigured: 'Backend not configured',
  checking: 'Checking backend\u2026',
};

/**
 * @param {object} params
 * @param {HTMLElement} params.mount - Sidebar nav list to insert the Settings button.
 * @param {HTMLElement} [params.root] - Element that hosts the dialog (document.body).
 * @param {Document} [params.doc] - Document used to create elements.
 * @param {() => void} [params.onOpenMemory]
 * @param {() => void} [params.onSignOut]
 */
export function createSettingsUI({
  mount,
  root = document.body,
  doc = document,
  onOpenMemory = () => {},
  onSignOut = () => {},
} = {}) {
  const planned = mount?.querySelectorAll('.nav__item--planned') || [];
  for (const item of planned) {
    if (String(item.textContent || '').includes('Settings')) item.remove();
  }

  const navItem = doc.createElement('li');
  const openButton = doc.createElement('button');
  openButton.type = 'button';
  openButton.className = 'nav__item nav__item--action settings-open';
  openButton.textContent = 'Settings';
  navItem.append(openButton);
  mount?.append(navItem);

  const dialog = doc.createElement('dialog');
  dialog.className = 'settings-dialog';

  const header = doc.createElement('header');
  header.className = 'settings-dialog__header';
  const heading = doc.createElement('h2');
  heading.className = 'settings-dialog__title';
  heading.textContent = 'Settings';
  const closeButton = doc.createElement('button');
  closeButton.type = 'button';
  closeButton.className = 'icon-button settings-close';
  closeButton.textContent = '\u00d7';
  closeButton.setAttribute('aria-label', 'Close settings');
  header.append(heading);
  header.append(closeButton);

  const accountLabel = doc.createElement('p');
  accountLabel.className = 'settings-label';
  accountLabel.textContent = 'Account';
  const accountText = doc.createElement('p');
  accountText.className = 'settings-account';
  accountText.textContent = 'Not signed in.';

  const backendLabel = doc.createElement('p');
  backendLabel.className = 'settings-label';
  backendLabel.textContent = 'Backend';
  const backendText = doc.createElement('p');
  backendText.className = 'settings-backend';
  backendText.textContent = BACKEND_TEXT.checking;

  const security = doc.createElement('p');
  security.className = 'settings-security';
  security.textContent = 'Sign-in uses Google. The backend verifies every request.';

  const actions = doc.createElement('div');
  actions.className = 'settings-actions';
  const memoryButton = doc.createElement('button');
  memoryButton.type = 'button';
  memoryButton.className = 'nav__item nav__item--action settings-memory';
  memoryButton.textContent = 'Open memory';
  const signOutButton = doc.createElement('button');
  signOutButton.type = 'button';
  signOutButton.className = 'nav__item nav__item--action settings-signout';
  signOutButton.textContent = 'Sign out';
  signOutButton.hidden = true;
  actions.append(memoryButton);
  actions.append(signOutButton);

  dialog.append(header);
  dialog.append(accountLabel);
  dialog.append(accountText);
  dialog.append(backendLabel);
  dialog.append(backendText);
  dialog.append(security);
  dialog.append(actions);
  root.append(dialog);

  function setAccount({ signedIn = false, email = null } = {}) {
    accountText.textContent = signedIn
      ? (email ? `Signed in as ${email}` : 'Signed in.')
      : 'Not signed in.';
    signOutButton.hidden = !signedIn;
    memoryButton.disabled = !signedIn;
  }

  function setBackendStatus(state) {
    backendText.textContent = BACKEND_TEXT[state] || 'Backend status unknown';
  }

  function open() {
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else if (typeof dialog.setAttribute === 'function') {
      dialog.setAttribute('open', '');
    }
  }

  function close() {
    if (typeof dialog.close === 'function') dialog.close();
    else if (typeof dialog.removeAttribute === 'function') dialog.removeAttribute('open');
  }

  openButton.addEventListener('click', open);
  closeButton.addEventListener('click', close);
  memoryButton.addEventListener('click', () => {
    close();
    onOpenMemory();
  });
  signOutButton.addEventListener('click', () => {
    close();
    onSignOut();
  });

  return { open, close, setAccount, setBackendStatus };
}
