// VORTEX frontend entry point. Wires the UI modules together.
// Firebase Authentication milestone: Google Sign-In + authenticated API access.

import {
  checkHealth,
  getMe,
  sendChat,
  listConversations,
  getConversation,
  listConversationMessages,
  renameConversation,
  deleteConversation,
  listMemories,
  createMemory,
  updateMemory,
  deleteMemory,
  getToday,
  listTasks,
  createTask,
  captureTask,
  updateTask,
  deleteTask,
  listGoals,
  createGoal,
  getGoalProgress,
  listEvents,
  createEvent,
  listHabits,
  createHabit,
  checkInHabit,
  proposePlan,
  getNotificationSettings,
  updateNotificationSettings,
  getVapidKey,
  listPushSubscriptions,
  subscribePush,
  deletePushSubscription,
  listNotificationLog,
  listNotificationProposals,
  getDriveStatus,
  getDriveConnectUrl,
  disconnectDrive,
  createDriveFile,
  findDriveFiles,
  readDriveFileContent,
  updateDriveFileContent,
  renameDriveFile,
  trashDriveFile,
  synthesizeSpeech,
  transcribeAudio,
  getVoiceBriefing,
  applyTargetTodo,
} from './api/client.js';
import { createChat } from './ui/chat.js';
import { createConversationsUI, parseConversationHash, conversationHash } from './ui/conversations.js';
import { createMemoryUI } from './ui/memory.js';
import { createPlannerUI } from './ui/planner.js';
import { createSettingsUI } from './ui/settings.js';
import { createNotificationsUI } from './ui/notifications.js';
import { createDriveUI } from './ui/drive.js';
import { initComposer } from './ui/composer.js';
import { initSidebar } from './ui/sidebar.js';
import { createVoicePlayer } from './voice/player.js';
import { createVoiceRecorder } from './voice/recorder.js';
import {
  signInWithGoogle,
  signOutUser,
  subscribeAuthState,
} from './auth/auth.js';

const $ = (id) => document.getElementById(id);

let chat = null;
let playbackKind = null;
const voicePlayer = createVoicePlayer({
  synthesize: synthesizeSpeech,
  onStatus: (message) => say(message),
  onStateChange: (active) => {
    if (chat && typeof chat.setSpeaking === 'function') chat.setSpeaking(active);
    updateListenState(active);
  },
});

chat = createChat({
  log: $('chat-log'),
  emptyState: $('empty-state'),
  onSpeak: (text) => {
    playbackKind = 'reply';
    void voicePlayer.speak(text, { kind: 'reply' });
  },
  onStop: () => voicePlayer.stop(),
});

const sidebar = initSidebar({
  sidebar: $('sidebar'),
  scrim: $('scrim'),
  openButton: $('sidebar-open'),
  closeButton: $('sidebar-close'),
  mainRegion: $('main-region'),
});

const chatTitle = document.querySelector('.topbar__title');
let currentConversationId = null;

const conversationsUI = createConversationsUI({
  mount: document.querySelector('.nav__list'),
  onOpen: (id) => {
    openConversation(id);
    sidebar.close({ restoreFocus: false });
  },
  onDelete: (id, title) => {
    deleteSavedConversation(id, title);
  },
  onRename: (id, title) => {
    renameSavedConversation(id, title);
  },
});

const memoryUI = createMemoryUI({
  mount: document.querySelector('.nav__list'),
  root: document.body,
  api: { listMemories, createMemory, updateMemory, deleteMemory },
});

const settingsUI = createSettingsUI({
  mount: document.querySelector('.nav__list'),
  root: document.body,
  onOpenMemory: () => memoryUI.open(),
  onSignOut: () => performSignOut(),
});

const notificationsUI = createNotificationsUI({
  mount: document.querySelector('.nav__list'),
  root: document.body,
  api: {
    getNotificationSettings,
    updateNotificationSettings,
    getVapidKey,
    listPushSubscriptions,
    subscribePush,
    deletePushSubscription,
    listNotificationLog,
    listNotificationProposals,
  },
  onStatus: (message) => say(message),
});

const driveUI = createDriveUI({
  mount: document.querySelector('.nav__list'),
  root: document.body,
  api: {
    getDriveStatus,
    getDriveConnectUrl,
    disconnectDrive,
    findDriveFiles,
  },
  onStatus: (message) => say(message),
});

const chatMain = document.querySelector('.chat');
const plannerUI = createPlannerUI({
  api: {
    getToday,
    listTasks,
    createTask,
    captureTask,
    updateTask,
    deleteTask,
    listGoals,
    createGoal,
    getGoalProgress,
    listEvents,
    createEvent,
    listHabits,
    createHabit,
    checkInHabit,
    proposePlan,
  },
});

function showPlanner(panel) {
  if (chatMain) chatMain.hidden = true;
  plannerUI.open(panel);
  sidebar.close({ restoreFocus: false });
}

function showChat() {
  plannerUI.close();
  if (chatMain) chatMain.hidden = false;
}

$('nav-today').addEventListener('click', () => showPlanner('day'));
$('nav-planner').addEventListener('click', () => showPlanner('month'));

function syncConversationHash() {
  if (!window.history?.replaceState) return;
  const hash = currentConversationId ? conversationHash(currentConversationId) : '';
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${hash}`);
}

function setCurrentConversation(id, title) {
  currentConversationId = id || null;
  if (chatTitle) {
    chatTitle.textContent = id ? (title || 'Chat') : 'New chat';
  }
  syncConversationHash();
}

async function refreshConversations() {
  const result = await listConversations();
  if (!result.ok) {
    if (result.error === 'unauthorized' || result.error === 'forbidden') {
      conversationsUI.clear();
    }
    return;
  }
  conversationsUI.setConversations(result.conversations, currentConversationId);
}

async function openConversation(id) {
  showChat();
  const [conversationResult, messagesResult] = await Promise.all([
    getConversation(id),
    listConversationMessages(id),
  ]);
  if (!conversationResult.ok || !messagesResult.ok) {
    const error = !conversationResult.ok ? conversationResult.error : messagesResult.error;
    if (error === 'not_found') {
      setCurrentConversation(null, null);
      chat.clear();
      chat.addError('That chat could not be found. It may have been deleted.');
      refreshConversations();
    } else if (error === 'unauthorized') {
      chat.addError('Your session has expired. Please sign in again.');
    } else {
      chat.addError('Could not load that chat. Please try again.');
    }
    return;
  }

  setCurrentConversation(id, conversationResult.conversation?.title || 'Chat');
  chat.clear();
  for (const message of messagesResult.messages) {
    if (message.role === 'user') {
      chat.addUserMessage(message.content);
    } else if (message.role === 'assistant') {
      const modelInfo = (message.provider || message.model)
        ? { provider: message.provider, model: message.model }
        : undefined;
      chat.addAssistantMessage(message.content, modelInfo);
    }
  }
  refreshConversations();
}

function buildDialog(className, titleText) {
  const dialog = document.createElement('dialog');
  dialog.className = `confirm-dialog ${className}`;
  const title = document.createElement('h2');
  title.className = 'confirm-dialog__title';
  title.textContent = titleText;
  dialog.append(title);
  return { dialog, title };
}

function openDialog(dialog, focusTarget) {
  document.body.append(dialog);
  if (typeof dialog.showModal === 'function') {
    if (!dialog.open) dialog.showModal();
  } else if (typeof dialog.setAttribute === 'function') {
    dialog.setAttribute('open', '');
  }
  if (focusTarget && typeof focusTarget.focus === 'function') focusTarget.focus();
}

function closeDialog(dialog) {
  if (typeof dialog.close === 'function') {
    try { dialog.close(); } catch { /* ignore */ }
  } else if (typeof dialog.removeAttribute === 'function') {
    dialog.removeAttribute('open');
  }
  if (dialog.parentNode && typeof dialog.remove === 'function') dialog.remove();
}

/** Liquid Glass confirmation dialog (replaces the native browser confirm prompt). */
function confirmDialog({ titleText, message, confirmLabel = 'Delete', danger = true }) {
  return new Promise((resolve) => {
    const { dialog } = buildDialog('confirm-dialog--confirm', titleText);
    const text = document.createElement('p');
    text.className = 'confirm-dialog__message';
    text.textContent = message;
    const actions = document.createElement('div');
    actions.className = 'confirm-dialog__actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'confirm-dialog__button confirm-dialog__cancel';
    cancel.textContent = 'Cancel';
    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.className = `confirm-dialog__button ${danger ? 'confirm-dialog__delete' : 'confirm-dialog__save'}`;
    confirm.textContent = confirmLabel;
    actions.append(cancel);
    actions.append(confirm);
    dialog.append(text);
    dialog.append(actions);

    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      closeDialog(dialog);
      resolve(value);
    };
    cancel.addEventListener('click', () => finish(false));
    confirm.addEventListener('click', () => finish(true));
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      finish(false);
    });
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) finish(false);
    });
    openDialog(dialog, cancel);
  });
}

/** Liquid Glass prompt dialog used to rename a saved chat. */
function promptDialog({ titleText, label, initialValue = '', confirmLabel = 'Save' }) {
  return new Promise((resolve) => {
    const { dialog } = buildDialog('confirm-dialog--prompt', titleText);
    const fieldLabel = document.createElement('label');
    fieldLabel.className = 'visually-hidden';
    fieldLabel.textContent = label;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'confirm-dialog__input';
    input.value = initialValue;
    input.maxLength = 200;
    const actions = document.createElement('div');
    actions.className = 'confirm-dialog__actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'confirm-dialog__button confirm-dialog__cancel';
    cancel.textContent = 'Cancel';
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'confirm-dialog__button confirm-dialog__save';
    save.textContent = confirmLabel;
    actions.append(cancel);
    actions.append(save);
    dialog.append(fieldLabel);
    dialog.append(input);
    dialog.append(actions);

    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      closeDialog(dialog);
      resolve(value);
    };
    const submit = () => {
      const value = input.value.trim();
      if (!value) {
        input.focus();
        return;
      }
      finish(value);
    };
    cancel.addEventListener('click', () => finish(null));
    save.addEventListener('click', submit);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        submit();
      }
    });
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      finish(null);
    });
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) finish(null);
    });
    openDialog(dialog, input);
  });
}

async function deleteSavedConversation(id, title = '') {
  const confirmed = await confirmDialog({
    titleText: 'Delete chat?',
    message: title
      ? `"${title}" will be permanently deleted. This cannot be undone.`
      : 'This chat will be permanently deleted. This cannot be undone.',
    confirmLabel: 'Delete',
  });
  if (!confirmed) return;

  const result = await deleteConversation(id);
  if (!result.ok) {
    chat.addError(result.error === 'unauthorized'
      ? 'Your session has expired. Please sign in again.'
      : 'Could not delete that chat. Please try again.');
    return;
  }
  if (currentConversationId === id) {
    setCurrentConversation(null, null);
    chat.clear();
  }
  refreshConversations();
}

async function renameSavedConversation(id, currentTitle = '') {
  const nextTitle = await promptDialog({
    titleText: 'Rename chat',
    label: 'Chat title',
    initialValue: currentTitle,
    confirmLabel: 'Save',
  });
  if (nextTitle === null || nextTitle === currentTitle) return;
  const result = await renameConversation(id, nextTitle);
  if (!result.ok) {
    chat.addError(result.error === 'unauthorized'
      ? 'Your session has expired. Please sign in again.'
      : 'Could not rename that chat. Please try again.');
    return;
  }
  if (currentConversationId === id) {
    setCurrentConversation(id, result.conversation?.title || nextTitle);
  }
  refreshConversations();
}

async function restoreConversationFromHash() {
  const id = parseConversationHash(window.location.hash);
  if (id) {
    await openConversation(id);
  } else {
    setCurrentConversation(null, null);
    refreshConversations();
  }
}

function resetConversationView() {
  currentConversationId = null;
  showChat();
  chat.clear();
  if (chatTitle) chatTitle.textContent = 'New chat';
  conversationsUI.clear();
}

async function submitTurn(text) {
  // Disable composer while the request is in flight.
  composer.setLoading(true);
  chat.addUserMessage(text);
  chat.showLoading();

  try {
    const result = await sendChat(text, currentConversationId);

    if (result.conversationId && result.conversationId !== currentConversationId) {
      const title = text.trim().replace(/\s+/g, ' ').slice(0, 60);
      setCurrentConversation(result.conversationId, title);
    }
    if (result.conversationId) refreshConversations();

    if (result.status === 'clarification_needed' && result.response) {
      // Clarification is a valid assistant response even though Agent Core
      // marks it as not-completed (ok=false). Do not replace it with an error.
      chat.addAssistantMessage(result.response);
    } else if (result.ok) {
      // Display the Agent Core response.
      const responseText = result.response || '(no response)';
      chat.addAssistantMessage(responseText, result.model);

      // Show a user-friendly note when no eligible free model is available.
      if (result.status === 'unavailable') {
        chat.addError(
          'No verified free AI model is currently available to process your message. ' +
          'Please try again later.'
        );
      }
    } else {
      // Handle error cases safely.
      let message = 'Failed to send your message. Please try again.';
      if (result.error === 'unauthorized') {
        message = 'Your session has expired. Please sign in again.';
      } else if (result.error === 'forbidden') {
        message = 'This account is not authorized to use VORTEX.';
      } else if (result.error === 'no_key') {
        message = 'The AI provider is not configured. Please contact the owner.';
      } else if (result.error === 'rate_limited') {
        message = 'The AI provider is rate-limited right now. Please wait a moment and try again.';
      } else if (result.error === 'providers_failed') {
        message = 'The AI providers are temporarily unavailable. Please try again later.';
      } else if (result.error === 'no_capable_model') {
        message = 'No available free AI model can handle this request right now. Please try again later.';
      } else if (result.error === 'unavailable') {
        message =
          'No verified free AI model is currently available to process your message. ' +
          'Please try again later.';
      } else if (result.error === 'rate_limit_exceeded') {
        message = result.retryAfter
          ? `You're sending messages too quickly. Please try again in ${result.retryAfter} seconds.`
          : "You're sending messages too quickly. Please try again shortly.";
      } else if (result.error === 'not_found') {
        message = 'That chat no longer exists. Start a new chat and try again.';
        setCurrentConversation(null, null);
        refreshConversations();
      } else if (result.error === 'invalid_input') {
        message = 'Your message could not be processed. Please check it and try again.';
      } else if (result.error === 'timed_out') {
        message = 'The request timed out. Please try again.';
      } else if (result.error === 'unreachable') {
        message = 'Cannot reach the backend. Please check your connection.';
      } else if (result.error === 'unconfigured') {
        message = 'The backend is not configured yet.';
      }
      chat.addError(message);
    }

    if (result.memoryProposal) {
      chat.addMemoryProposal(result.memoryProposal, {
        onConfirm: (proposal) => createMemory(
          {
            type: proposal.type || 'personal',
            title: proposal.title,
            content: proposal.content,
          },
          { confirmed: true },
        ),
      });
    }

    if (result.targetProposal) {
      chat.addTargetTodoProposal(result.targetProposal, {
        onConfirm: (proposal) => applyTargetTodo({
          ...(proposal.operation || {
            field: proposal.field,
            key: proposal.key,
            action: proposal.action,
          }),
          ...(proposal.expectedUpdateTime ? { expectedUpdateTime: proposal.expectedUpdateTime } : {}),
        }),
      });
    }

    if (result.driveProposal) {
      chat.addDriveProposal(result.driveProposal, {
        onConfirm: (proposal) => {
          switch (proposal?.action) {
            case 'create':
              return createDriveFile(
                { name: proposal.name, content: proposal.content },
                { confirmed: true },
              );
            case 'update':
              return updateDriveFileContent(proposal.fileId, proposal.content);
            case 'rename':
              return renameDriveFile(proposal.fileId, proposal.newName);
            case 'trash':
              return trashDriveFile(proposal.fileId);
            default:
              return Promise.resolve({ ok: false, error: 'invalid_input' });
          }
        },
      });
    }
  } catch {
    chat.addError('Failed to send your message. Please try again.');
  } finally {
    chat.hideLoading();
    composer.setLoading(false);
  }
}

const composer = initComposer({
  form: $('composer'),
  input: $('message-input'),
  sendButton: $('send-button'),
  async onSend(text) {
    await submitTurn(text);
  },
});

$('new-chat').addEventListener('click', () => {
  showChat();
  setCurrentConversation(null, null);
  chat.clear();
  refreshConversations();
  sidebar.close({ restoreFocus: false });
  composer.focus();
});

// Transient messages share the hint line under the composer.
const hint = $('composer-hint');
const defaultHint = hint.textContent;
let hintTimer;
function say(message) {
  hint.textContent = message;
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => { hint.textContent = defaultHint; }, 5000);
}
// ---- R9: Voice input, spoken replies and tap-to-listen briefing ----

const micButton = $('mic-button');
const listenButton = $('listen-button');
const LISTEN_KINDS = new Set(['briefing', 'weekly_review', 'monthly_review', 'yearly_review']);
let listenKind = 'briefing';

const micCancel = $('mic-cancel');
const sttLanguage = $('stt-language');

const voiceRecorder = createVoiceRecorder({
  transcribe: (blob, opts) => transcribeAudio(blob, opts),
  onTranscript: (text) => {
    void submitTurn(text);
  },
  onError: (message) => say(message),
  onStateChange: (state) => {
    if (micCancel) micCancel.hidden = state !== 'recording';
    if (!micButton) return;
    if (state === 'recording') {
      micButton.setAttribute('aria-pressed', 'true');
      micButton.setAttribute('aria-label', 'Stop recording');
      say('Recording… tap the microphone to stop, or Cancel to discard.');
    } else if (state === 'processing') {
      micButton.setAttribute('aria-pressed', 'false');
      micButton.setAttribute('aria-label', 'Transcribing voice input');
      say('Transcribing…');
    } else {
      micButton.setAttribute('aria-pressed', 'false');
      micButton.setAttribute('aria-label', 'Voice input');
    }
  },
});

if (micCancel) {
  micCancel.addEventListener('click', () => {
    if (voiceRecorder.getState() !== 'recording') return;
    const result = voiceRecorder.cancel();
    if (result.ok) say('Recording cancelled.');
  });
}

if (micButton) {
  if (!voiceRecorder.isSupported()) {
    micButton.setAttribute('aria-disabled', 'true');
    micButton.setAttribute('aria-label', 'Voice input (not available in this browser)');
  }
  micButton.addEventListener('click', async () => {
    if (voiceRecorder.getState() === 'recording') {
      voiceRecorder.stop();
      return;
    }
    if (voiceRecorder.getState() === 'processing') return;
    voicePlayer.stop();
    const language = sttLanguage && sttLanguage.value ? sttLanguage.value : undefined;
    const result = await voiceRecorder.start(language ? { language } : {});
    if (!result.ok && result.error === 'unsupported') {
      micButton.setAttribute('aria-disabled', 'true');
    }
  });
}

function showListenButton(kind) {
  listenKind = LISTEN_KINDS.has(kind) ? kind : 'briefing';
  if (!listenButton) return;
  listenButton.hidden = false;
  listenButton.setAttribute(
    'aria-label',
    listenKind === 'briefing' ? "Listen to today's briefing" : 'Listen to your review',
  );
}

function updateListenState(active) {
  if (!listenButton) return;
  const playing = Boolean(active && playbackKind === 'briefing');
  listenButton.setAttribute('aria-pressed', String(playing));
  listenButton.setAttribute(
    'aria-label',
    playing
      ? 'Stop briefing'
      : (listenKind === 'briefing' ? "Listen to today's briefing" : 'Listen to your review'),
  );
}

async function playBriefing(kind = listenKind) {
  const result = await getVoiceBriefing(kind);
  if (!result.ok) {
    say(result.error === 'unauthorized'
      ? 'Your session has expired. Please sign in again.'
      : 'Could not load your briefing right now. Please try again.');
    return;
  }
  say(result.title || 'Briefing');
  playbackKind = 'briefing';
  await voicePlayer.speak(result.text, { kind: 'briefing' });
}

if (listenButton) {
  listenButton.addEventListener('click', () => {
    if (playbackKind === 'briefing' && voicePlayer.isSpeaking()) {
      voicePlayer.stop();
      return;
    }
    void playBriefing();
  });
}

function listenKindFromHash() {
  const hash = window.location.hash || '';
  const match = /^#listen(?:[=-]([a-z_]+))?$/.exec(hash);
  if (!match) return null;
  const kind = match[1] || 'briefing';
  return LISTEN_KINDS.has(kind) ? kind : 'briefing';
}

function handleListenIntent() {
  const kind = listenKindFromHash();
  if (kind) showListenButton(kind);
}

window.addEventListener('hashchange', handleListenIntent);
handleListenIntent();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (event) => {
    const data = event.data;
    if (data && data.type === 'voice-briefing') {
      showListenButton(typeof data.kind === 'string' ? data.kind : 'briefing');
    }
  });
}

// Backend status chip.
const BACKEND_TEXT = {
  online: 'Backend online',
  offline: 'Backend unreachable',
  unconfigured: 'Backend not configured',
};
async function refreshBackendStatus() {
  const { state } = await checkHealth();
  const el = $('backend-status');
  el.dataset.state = state;
  el.querySelector('.backend__text').textContent = BACKEND_TEXT[state];
  settingsUI.setBackendStatus(state);
}
refreshBackendStatus();

// Auth UI elements.
const authStatus = $('auth-status');
const accountText = $('account-text');
const signInButton = $('sign-in-button');
const signedInView = $('signed-in-view');
const accountEmail = $('account-email');
const signOutButton = $('sign-out-button');
const accessDenied = $('access-denied');

let currentAuth = null;
let accessAuthorized = null; // null = checking, true = allowed, false = denied

function updateAuthUI(state) {
  currentAuth = state;

  if (!state) {
    // Not signed in.
    accessAuthorized = null;
    authStatus.classList.remove('auth-hidden');
    accountText.textContent = 'Not signed in.';
    accountText.classList.remove('auth-hidden');
    signInButton.classList.remove('auth-hidden');
    signedInView.classList.add('auth-hidden');
    accessDenied.classList.add('auth-hidden');
    settingsUI.setAccount({ signedIn: false });
    return;
  }

  // Signed in.
  authStatus.classList.remove('auth-hidden');
  accountText.classList.add('auth-hidden');
  signInButton.classList.add('auth-hidden');
  signedInView.classList.remove('auth-hidden');
  accountEmail.textContent = state.email ?? 'Unknown email';
  settingsUI.setAccount({ signedIn: true, email: state.email });

  if (accessAuthorized === true) {
    accessDenied.classList.add('auth-hidden');
    say(`Signed in as ${state.email}`);
  } else if (accessAuthorized === false) {
    accessDenied.classList.remove('auth-hidden');
    say('Access denied: this account is not authorized to use VORTEX.');
  } else {
    accessDenied.classList.add('auth-hidden');
    say('Checking access…');
  }
}

signInButton.addEventListener('click', async () => {
  try {
    await signInWithGoogle();
  } catch (error) {
    let message = 'Sign-in failed.';
    if (error.code === 'auth/popup-closed-by-user') message = 'Sign-in was cancelled.';
    else if (error.code === 'auth/popup-blocked') message = 'Popups are blocked. Please allow popups for this site.';
    else if (error.code === 'auth/network-request-failed') message = 'Network error. Please check your connection.';
    else if (error.code) message = `Sign-in error: ${error.code.replace('auth/', '')}.`;
    say(message);
    console.error('Sign-in failed:', error);
  }
});

async function performSignOut() {
  try {
    await signOutUser();
    currentConversationId = null;
    syncConversationHash();
    resetConversationView();
  } catch (error) {
    say('Sign-out failed.');
    console.error('Sign-out failed:', error);
  }
}

signOutButton.addEventListener('click', performSignOut);

// Derive authorization from the Worker, never from a hardcoded email.
async function checkAccess(state) {
  currentAuth = state;
  accessAuthorized = null;
  if (!state) {
    resetConversationView();
    updateAuthUI(state);
    return;
  }
  updateAuthUI(state);

  const result = await getMe();
  // Ignore a stale check if the signed-in user changed meanwhile.
  if (currentAuth?.uid !== state.uid) return;
  accessAuthorized = result.ok;
  updateAuthUI(currentAuth);
  if (result.ok) {
    await restoreConversationFromHash();
  } else {
    conversationsUI.clear();
    say(`API check: ${result.error}`);
  }
}

// Initialize auth state subscription.
subscribeAuthState(checkAccess);

// Service worker (needs HTTPS or localhost). Failure is non-fatal.
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch((error) => {
      console.warn('Service worker registration failed:', error);
    });
  });
}
