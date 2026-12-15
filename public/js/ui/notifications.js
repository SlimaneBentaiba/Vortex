// Notifications settings UI (R5).
//
// Lets the signed-in user change the briefing, review, quiet-hour and daily
// cap settings, turn Web Push on or off on this device, and see the send log
// and reschedule proposals. All text is built with textContent (CSP-safe).
// No notification text or task title is stored or shown here.

const WEEKDAYS = [
  [0, 'Sunday'], [1, 'Monday'], [2, 'Tuesday'], [3, 'Wednesday'],
  [4, 'Thursday'], [5, 'Friday'], [6, 'Saturday'],
];
const SECTIONS = [
  ['priorities', 'Priorities'],
  ['events', 'Events'],
  ['habits', 'Habits'],
  ['weather', 'Weather'],
  ['inbox', 'Inbox'],
];

function urlBase64ToUint8Array(value) {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/')
    + '='.repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Mount the notifications UI.
 * @param {object} params
 * @param {HTMLElement} params.mount - Sidebar nav list for the button.
 * @param {HTMLElement} [params.root] - Dialog host (document.body).
 * @param {Document} [params.doc]
 * @param {object} params.api - notification API functions from api/client.js
 * @param {function(string): void} [params.onStatus]
 */
export function createNotificationsUI({
  mount,
  root = document.body,
  doc = document,
  api = {},
  onStatus = () => {},
} = {}) {
  const el = (tag, className, text) => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const navItem = el('li');
  const openButton = el('button', 'nav__item nav__item--action notifications-open', 'Notifications');
  openButton.type = 'button';
  navItem.append(openButton);
  mount?.append(navItem);

  const dialog = el('dialog', 'settings-dialog notifications-dialog');
  const header = el('header', 'settings-dialog__header');
  header.append(el('h2', 'settings-dialog__title', 'Notifications'));
  const closeButton = el('button', 'icon-button settings-close', '\u00d7');
  closeButton.type = 'button';
  closeButton.setAttribute('aria-label', 'Close notifications');
  header.append(closeButton);
  dialog.append(header);

  const status = el('p', 'settings-label notifications-status', '');
  dialog.append(status);

  // ---- Push toggle ----
  const pushSection = el('section', 'notifications-section');
  pushSection.append(el('p', 'settings-label', 'Push on this device'));
  const pushText = el('p', 'settings-backend notifications-push-text', 'Not connected.');
  const enablePush = el('button', 'send-button notifications-push-enable', 'Enable notifications');
  enablePush.type = 'button';
  const disablePush = el('button', 'nav__item nav__item--action notifications-push-disable', 'Turn off on this device');
  disablePush.type = 'button';
  disablePush.hidden = true;
  pushSection.append(pushText, enablePush, disablePush);
  dialog.append(pushSection);

  // ---- Settings form ----
  const form = el('form', 'planner__goal-form notifications-form');
  form.autocomplete = 'off';

  function checkbox(name, label) {
    const wrapper = el('label', 'notifications-check');
    const input = el('input');
    input.type = 'checkbox';
    input.name = name;
    wrapper.append(input, el('span', null, ` ${label}`));
    return { wrapper, input };
  }

  const briefingToggle = checkbox('briefingEnabled', 'Morning briefing');
  form.append(briefingToggle.wrapper);
  const weekdayInputs = {};
  const weekdayBox = el('div', 'notifications-weekdays');
  for (const [day, name] of WEEKDAYS) {
    const label = el('label', 'notifications-weekday', `${name} `);
    const input = el('input', 'planner__input');
    input.type = 'time';
    input.required = true;
    input.value = '06:00';
    weekdayInputs[day] = input;
    label.append(input);
    weekdayBox.append(label);
  }
  form.append(el('p', 'settings-label', 'Briefing time for each day'), weekdayBox);

  const sectionBox = el('div', 'notifications-sections');
  const sectionInputs = {};
  for (const [key, label] of SECTIONS) {
    const box = checkbox(`section-${key}`, label);
    sectionInputs[key] = box.input;
    sectionBox.append(box.wrapper);
  }
  form.append(el('p', 'settings-label', 'Briefing sections'), sectionBox);

  const weeklyToggle = checkbox('weeklyReviewEnabled', 'Sunday weekly review');
  form.append(weeklyToggle.wrapper);
  const weeklyTime = el('input', 'planner__input');
  weeklyTime.type = 'time';
  weeklyTime.value = '18:00';
  form.append(el('label', 'settings-label', 'Weekly review time '));
  form.append(weeklyTime);

  const monthlyToggle = checkbox('monthlyReviewEnabled', 'Monthly review');
  const yearlyToggle = checkbox('yearlyReviewEnabled', 'Yearly review');
  form.append(monthlyToggle.wrapper, yearlyToggle.wrapper);
  const reviewTime = el('input', 'planner__input');
  reviewTime.type = 'time';
  reviewTime.value = '18:00';
  form.append(el('label', 'settings-label', 'Monthly and yearly review time '));
  form.append(reviewTime);

  const capInput = el('input', 'planner__input');
  capInput.type = 'number';
  capInput.min = '1';
  capInput.max = '20';
  capInput.value = '4';
  form.append(el('label', 'settings-label', 'Notifications per day '), capInput);

  const quietStart = el('input', 'planner__input');
  quietStart.type = 'time';
  quietStart.value = '22:00';
  const quietEnd = el('input', 'planner__input');
  quietEnd.type = 'time';
  quietEnd.value = '06:00';
  form.append(el('label', 'settings-label', 'Quiet hours from '), quietStart);
  form.append(el('label', 'settings-label', ' to '), quietEnd);

  const saveButton = el('button', 'send-button notifications-save', 'Save');
  saveButton.type = 'submit';
  form.append(saveButton);
  dialog.append(form);

  // ---- Send log and proposals ----
  const logSection = el('section', 'notifications-section');
  logSection.append(el('p', 'settings-label', 'Recent notifications'));
  const logList = el('ul', 'planner__list notifications-log');
  logSection.append(logList);
  dialog.append(logSection);

  const proposalSection = el('section', 'notifications-section');
  proposalSection.append(el('p', 'settings-label', 'Reschedule proposals'));
  const proposalList = el('ul', 'planner__list notifications-proposals');
  proposalSection.append(proposalList);
  dialog.append(proposalSection);

  root.append(dialog);

  const state = { settings: null, subscriptions: [] };

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function fillForm(settings) {
    briefingToggle.input.checked = settings.briefingEnabled !== false;
    for (const [day] of WEEKDAYS) {
      weekdayInputs[day].value = settings.briefingWeekdayTimes?.[String(day)] || '06:00';
    }
    const chosen = Array.isArray(settings.briefingSections) ? settings.briefingSections : [];
    for (const [key] of SECTIONS) sectionInputs[key].checked = chosen.includes(key);
    weeklyToggle.input.checked = settings.weeklyReviewEnabled !== false;
    weeklyTime.value = settings.weeklyReviewTime || '18:00';
    monthlyToggle.input.checked = settings.monthlyReviewEnabled !== false;
    yearlyToggle.input.checked = settings.yearlyReviewEnabled !== false;
    reviewTime.value = settings.reviewTime || '18:00';
    capInput.value = String(settings.dailyCap ?? 4);
    quietStart.value = settings.quietStart || '22:00';
    quietEnd.value = settings.quietEnd || '06:00';
  }

  function readForm() {
    const weekdayTimes = {};
    for (const [day] of WEEKDAYS) weekdayTimes[day] = weekdayInputs[day].value;
    const sections = SECTIONS.map(([key]) => key).filter((key) => sectionInputs[key].checked);
    return {
      briefingEnabled: briefingToggle.input.checked,
      briefingWeekdayTimes: weekdayTimes,
      briefingSections: sections.length > 0 ? sections : ['priorities'],
      weeklyReviewEnabled: weeklyToggle.input.checked,
      weeklyReviewTime: weeklyTime.value,
      monthlyReviewEnabled: monthlyToggle.input.checked,
      yearlyReviewEnabled: yearlyToggle.input.checked,
      reviewTime: reviewTime.value,
      dailyCap: Number(capInput.value),
      quietStart: quietStart.value,
      quietEnd: quietEnd.value,
    };
  }

  function subscriptionSummary() {
    const active = state.subscriptions.filter((sub) => !sub.disabledAt);
    return active.length > 0
      ? `Connected on ${active.length} device${active.length === 1 ? '' : 's'}.`
      : 'Not connected.';
  }

  function updatePushButtons() {
    const active = state.subscriptions.some((sub) => !sub.disabledAt);
    pushText.textContent = subscriptionSummary();
    disablePush.hidden = !active;
    enablePush.disabled = active || typeof Notification === 'undefined';
  }

  async function refreshPush() {
    if (typeof api.listPushSubscriptions !== 'function') return;
    const result = await api.listPushSubscriptions();
    state.subscriptions = result.ok && Array.isArray(result.subscriptions) ? result.subscriptions : [];
    updatePushButtons();
  }

  async function refreshLog() {
    clear(logList);
    if (typeof api.listNotificationLog !== 'function') return;
    const result = await api.listNotificationLog({ limit: 10 });
    const entries = result.ok && Array.isArray(result.notifications) ? result.notifications : [];
    if (entries.length === 0) {
      logList.append(el('li', 'planner__note', 'No notifications sent yet.'));
      return;
    }
    for (const entry of entries) {
      logList.append(el('li', 'planner__item', `${entry.localDate} ${entry.slot} - ${entry.kind} (${entry.status})`));
    }
  }

  async function refreshProposals() {
    clear(proposalList);
    if (typeof api.listNotificationProposals !== 'function') return;
    const result = await api.listNotificationProposals({ status: 'proposed', limit: 10 });
    const proposals = result.ok && Array.isArray(result.proposals) ? result.proposals : [];
    if (proposals.length === 0) {
      proposalList.append(el('li', 'planner__note', 'No proposals.'));
      return;
    }
    for (const proposal of proposals) {
      proposalList.append(el('li', 'planner__item', proposal.reason || 'Reschedule proposal'));
    }
  }

  async function load() {
    status.textContent = 'Loading\u2026';
    const result = await api.getNotificationSettings();
    if (!result.ok) {
      status.textContent = 'Could not load notification settings.';
      return;
    }
    state.settings = result.settings;
    fillForm(result.settings);
    status.textContent = '';
    await Promise.all([refreshPush(), refreshLog(), refreshProposals()]);
  }

  enablePush.addEventListener('click', async () => {
    status.textContent = 'Connecting\u2026';
    try {
      if (typeof Notification === 'undefined' || typeof navigator === 'undefined'
        || !navigator.serviceWorker || !('PushManager' in window)) {
        status.textContent = 'Push notifications are not available in this browser.';
        return;
      }
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        status.textContent = 'Notification permission was not granted.';
        return;
      }
      const keyResult = await api.getVapidKey();
      if (!keyResult.ok || !keyResult.publicKey) {
        status.textContent = 'Push is not configured on this server yet.';
        return;
      }
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(keyResult.publicKey),
      });
      const json = typeof subscription.toJSON === 'function' ? subscription.toJSON() : {};
      const keys = json.keys || {};
      const saved = await api.subscribePush({
        endpoint: subscription.endpoint,
        p256dh: keys.p256dh,
        auth: keys.auth,
        userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : null,
      });
      status.textContent = saved.ok ? 'Notifications enabled on this device.' : 'Could not save this device.';
      await refreshPush();
    } catch {
      status.textContent = 'Could not enable notifications on this device.';
    }
  });

  disablePush.addEventListener('click', async () => {
    const active = state.subscriptions.filter((sub) => !sub.disabledAt);
    for (const sub of active) {
      await api.deletePushSubscription(sub.id);
    }
    try {
      if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
        const registration = await navigator.serviceWorker.ready;
        const current = await registration.pushManager.getSubscription();
        if (current) await current.unsubscribe();
      }
    } catch { /* the server row is already removed */ }
    status.textContent = 'Notifications turned off on this device.';
    await refreshPush();
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    status.textContent = 'Saving\u2026';
    const result = await api.updateNotificationSettings(readForm());
    if (!result.ok) {
      status.textContent = result.message || 'Could not save settings.';
      return;
    }
    state.settings = result.settings;
    fillForm(result.settings);
    status.textContent = 'Settings saved.';
    onStatus('Notification settings saved.');
  });

  function open() {
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else if (typeof dialog.setAttribute === 'function') {
      dialog.setAttribute('open', '');
    }
    load().catch(() => { status.textContent = 'Could not load notification settings.'; });
  }

  function close() {
    if (typeof dialog.close === 'function') dialog.close();
    else if (typeof dialog.removeAttribute === 'function') dialog.removeAttribute('open');
  }

  openButton.addEventListener('click', open);
  closeButton.addEventListener('click', close);

  return { open, close, refresh: load };
}
