// VORTEX planner UI (R4): My Day, month view and goals.
//
// The Worker computes priorities, progress and overload. This module only
// displays the numbers and asks for confirmation before storing a proposal.

const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const LEVEL_ORDER = { year: 0, month: 1, week: 2, day: 3 };

function localToday() {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Algiers' }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function localIso(date, time = '00:00') {
  const parsed = new Date(`${date}T${time}:00`);
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}

function addDays(date, count) {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() + count);
  return parsed.toISOString().slice(0, 10);
}

function addMonths(month, count) {
  const [year, value] = month.split('-').map(Number);
  const total = (year * 12) + (value - 1) + count;
  const nextYear = Math.floor(total / 12);
  const nextMonth = (total % 12) + 1;
  return `${nextYear}-${String(nextMonth).padStart(2, '0')}`;
}

function monthLabel(month) {
  const [year, value] = month.split('-').map(Number);
  return new Date(Date.UTC(year, value - 1, 1)).toLocaleDateString('en', { month: 'long', year: 'numeric' });
}

function monthDays(month) {
  const [year, value] = month.split('-').map(Number);
  return new Date(Date.UTC(year, value, 0)).getUTCDate();
}

/**
 * Mount the planner UI.
 * @param {object} params
 * @param {Document} [params.doc]
 * @param {object} params.api - planner API functions from js/api/client.js
 */
export function createPlannerUI({ doc = document, api = {} } = {}) {
  const {
    getToday, captureTask, createTask, updateTask, deleteTask,
    listTasks, listEvents, createEvent, listGoals, createGoal,
    getGoalProgress, listHabits, checkInHabit, createHabit, proposePlan,
  } = api;

  const $ = (id) => doc.getElementById(id);
  const view = $('planner-view');
  const panels = {
    day: $('plan-panel-day'),
    month: $('plan-panel-month'),
    goals: $('plan-panel-goals'),
  };
  const prioritiesList = $('plan-priorities');
  const hiddenNote = $('plan-hidden');
  const overloadNote = $('plan-overload');
  const inboxList = $('plan-inbox');
  const habitsList = $('plan-habits');
  const monthGrid = $('month-grid');
  const monthLabelEl = $('month-label');
  const goalsList = $('goals-list');
  const parentSelect = $('goal-parent');
  const proposalBox = $('planner-proposal');

  if (!view || !prioritiesList || !monthGrid || !goalsList) {
    return { open() {}, close() {}, refresh() {} };
  }

  const state = { today: localToday(), month: localToday().slice(0, 7), view: 'day', goals: [] };

  function el(tag, className, text) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function showPanel(name) {
    state.view = name;
    for (const [key, panel] of Object.entries(panels)) {
      if (panel) panel.hidden = key !== name;
      const tab = $(`plan-tab-${key}`);
      if (tab) tab.ariaPressed = String(key === name);
    }
    view.hidden = false;
    if (name === 'day') refreshDay();
    if (name === 'month') refreshMonth();
    if (name === 'goals') refreshGoals();
  }

  function showError(target, message) {
    clear(target);
    target.append(el('li', 'planner__note', message));
  }

  // ---- My Day ----

  async function refreshDay() {
    const result = await getToday({ date: state.today });
    if (!result.ok) {
      showError(prioritiesList, 'Could not load your day.');
      return;
    }

    clear(prioritiesList);
    const priorities = Array.isArray(result.priorities) ? result.priorities.slice(0, 3) : [];
    if (priorities.length === 0) {
      prioritiesList.append(el('li', 'planner__note', 'No priorities yet. Add a task above.'));
    }
    for (const task of priorities) {
      const item = el('li', 'planner__item');
      item.append(el('span', 'planner__item-title', task.title));
      if (task.priority) item.append(el('span', 'tag', `P${task.priority}`));
      item.append(actionButton('Done', async () => {
        await updateTask(task.id, { status: 'done' });
        refreshDay();
      }));
      prioritiesList.append(item);
    }

    hiddenNote.textContent = result.hiddenCount > 0
      ? `${result.hiddenCount} more hidden until done or requested.`
      : '';

    overloadNote.textContent = result.overload?.overloaded
      ? `Overloaded: ${result.overload.plannedMinutes} planned minutes, ${result.overload.excessMinutes} over. Move: ${result.overload.moveCandidates.length} item(s).`
      : '';

    const inbox = await listTasks({ inbox: true, limit: 20 });
    clear(inboxList);
    const inboxTasks = inbox.ok && Array.isArray(inbox.tasks) ? inbox.tasks : [];
    if (inboxTasks.length === 0) inboxList.append(el('li', 'planner__note', 'Inbox is empty.'));
    for (const task of inboxTasks) {
      const item = el('li', 'planner__item');
      item.append(el('span', 'planner__item-title', task.title));
      item.append(actionButton('Plan today', async () => {
        await updateTask(task.id, { isInbox: false, scheduledDate: state.today });
        refreshDay();
      }));
      item.append(actionButton('Delete', async () => {
        await deleteTask(task.id);
        refreshDay();
      }));
      inboxList.append(item);
    }

    const habits = await listHabits({ today: state.today });
    clear(habitsList);
    const habitItems = habits.ok && Array.isArray(habits.habits) ? habits.habits : [];
    if (habitItems.length === 0) habitsList.append(el('li', 'planner__note', 'No habits yet.'));
    for (const habit of habitItems) {
      const item = el('li', 'planner__item');
      item.append(el('span', 'planner__item-title', `${habit.title} (${habit.streak.current})`));
      item.append(actionButton(habit.targetMet ? 'Met' : 'Check in', async () => {
        await checkInHabit(habit.id, state.today);
        refreshDay();
      }));
      habitsList.append(item);
    }
  }

  function actionButton(label, handler) {
    const button = el('button', 'planner__action', label);
    button.type = 'button';
    button.addEventListener('click', () => { handler().catch(() => {}); });
    return button;
  }

  // ---- Proposal confirmation ----

  function renderProposal(result) {
    clear(proposalBox);
    proposalBox.hidden = false;
    if (!result.ok) {
      proposalBox.append(el('p', 'planner__note', 'Could not build a proposal.'));
      return;
    }
    if (!result.proposal || result.proposal.kind === 'none') {
      proposalBox.append(el(
        'p',
        'planner__note',
        'No task or event found in that line. Add a date and a clear title, for example: "exam on 20 January" or "buy milk tomorrow".',
      ));
      return;
    }

    const { kind, proposal } = result.proposal;
    let text = '';
    if (kind === 'goal') {
      text = `Goal: ${proposal.title} (${proposal.level}, ${proposal.periodStart} to ${proposal.periodEnd}).`;
    } else if (kind === 'event') {
      text = `Event: ${proposal.title} on ${proposal.date}${proposal.recurrence !== 'none' ? ` (${proposal.recurrence})` : ''}.`;
    } else if (kind === 'task') {
      text = `Task: ${proposal.title} on ${proposal.scheduledDate}.`;
    } else if (kind === 'habit') {
      text = `Habit: ${proposal.title} (${proposal.cadence}).`;
    } else if (kind === 'day_plan') {
      const titles = (proposal.priorities || []).map((task) => task.title).join(', ');
      text = `Day plan: ${titles || 'no open tasks'}.`;
    }
    proposalBox.append(el('p', 'planner__note', text));

    const confirm = actionButton(kind === 'day_plan' ? 'Got it' : 'Confirm', async () => {
      if (kind === 'goal') {
        await createGoal({
          title: proposal.title,
          level: proposal.level,
          periodStart: proposal.periodStart,
          periodEnd: proposal.periodEnd,
          parentId: proposal.parentId ?? null,
        });
      } else if (kind === 'event') {
        const endDate = addDays(proposal.date, 1);
        await createEvent({
          title: proposal.title,
          startsAt: localIso(proposal.date),
          endsAt: localIso(endDate),
          allDay: true,
          recurrence: proposal.recurrence || 'none',
        });
      } else if (kind === 'task') {
        await createTask({ title: proposal.title, scheduledDate: proposal.scheduledDate });
      } else if (kind === 'habit') {
        await createHabit({ title: proposal.title, cadence: proposal.cadence, targetPerPeriod: 1 });
      }
      proposalBox.hidden = true;
      refreshDay();
      refreshMonth();
      refreshGoals();
    });
    proposalBox.append(confirm);
  }

  // ---- Goal assist (one-line goal proposal) ----

  const goalProposalBox = $('goal-proposal');

  function renderGoalProposal(result) {
    if (!goalProposalBox) return;
    clear(goalProposalBox);
    goalProposalBox.hidden = false;
    if (!result.ok) {
      goalProposalBox.append(el('p', 'planner__note', 'Could not build a goal suggestion. Please try again.'));
      return;
    }
    const proposal = result.proposal;
    if (!proposal || proposal.kind !== 'goal') {
      goalProposalBox.append(el(
        'p',
        'planner__note',
        'Describe a goal in one sentence, for example: "finish my book this year" or "my goal is to run a marathon".',
      ));
      return;
    }
    const { title, level, periodStart, periodEnd } = proposal.proposal;
    goalProposalBox.append(el(
      'p',
      'planner__note',
      `Suggested goal: ${title} (${level}, ${periodStart} to ${periodEnd}).`,
    ));
    const actions = el('div', 'planner__proposal-actions');
    const confirm = actionButton('Confirm', async () => {
      await createGoal({
        title,
        level,
        periodStart,
        periodEnd,
        parentId: proposal.proposal.parentId ?? null,
      });
      goalProposalBox.hidden = true;
      refreshGoals();
    });
    const cancel = actionButton('Cancel', async () => {
      goalProposalBox.hidden = true;
    });
    actions.append(confirm);
    actions.append(cancel);
    goalProposalBox.append(actions);
  }

  // ---- Month ----

  async function refreshMonth() {
    monthLabelEl.textContent = monthLabel(state.month);
    const from = `${state.month}-01`;
    const to = `${addMonths(state.month, 1)}-01`;
    const [events, tasks] = await Promise.all([
      listEvents({ month: state.month }),
      listTasks({ from, to: addDays(to, -1), limit: 100 }),
    ]);

    clear(monthGrid);
    for (const name of DAY_NAMES) {
      monthGrid.append(el('div', 'planner__weekday', name));
    }

    const [, monthNumber] = state.month.split('-').map(Number);
    const firstWeekday = (new Date(Date.UTC(Number(state.month.slice(0, 4)), monthNumber - 1, 1)).getUTCDay() + 6) % 7;
    for (let blank = 0; blank < firstWeekday; blank += 1) {
      monthGrid.append(el('div', 'planner__day planner__day--blank'));
    }

    const eventMap = new Map();
    for (const event of events.ok && Array.isArray(events.events) ? events.events : []) {
      const key = event.occurrenceDate || String(event.startsAt).slice(0, 10);
      eventMap.set(key, [...(eventMap.get(key) || []), event.title]);
    }
    const taskMap = new Map();
    for (const task of tasks.ok && Array.isArray(tasks.tasks) ? tasks.tasks : []) {
      if (!task.scheduledDate) continue;
      taskMap.set(task.scheduledDate, [...(taskMap.get(task.scheduledDate) || []), task.title]);
    }

    for (let day = 1; day <= monthDays(state.month); day += 1) {
      const date = `${state.month}-${String(day).padStart(2, '0')}`;
      const cell = el('div', 'planner__day');
      if (date === state.today) cell.ariaCurrent = 'date';
      cell.append(el('span', 'planner__day-number', String(day)));
      for (const title of eventMap.get(date) || []) cell.append(el('span', 'planner__event', title));
      for (const title of taskMap.get(date) || []) cell.append(el('span', 'planner__task', title));
      monthGrid.append(cell);
    }
  }

  // ---- Goals ----

  async function refreshGoals() {
    const result = await listGoals();
    clear(goalsList);
    state.goals = result.ok && Array.isArray(result.goals) ? result.goals : [];
    if (state.goals.length === 0) {
      goalsList.append(el('li', 'planner__note', 'No goals yet. Add a year goal below.'));
    }
    const sorted = [...state.goals].sort((a, b) => (LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]) || a.periodStart.localeCompare(b.periodStart));
    for (const goal of sorted.slice(0, 20)) {
      const progress = await getGoalProgress(goal.id);
      const percent = progress.ok ? progress.progress.percent : 0;
      const item = el('li', `planner__goal planner__goal--${goal.level}`);
      item.append(el('span', 'planner__goal-title', `${goal.title} (${goal.level})`));
      item.append(el('span', 'planner__goal-percent', `${percent}%`));
      goalsList.append(item);
    }

    clear(parentSelect);
    const none = el('option', null, 'No parent (year goal)');
    none.value = '';
    parentSelect.append(none);
    for (const goal of sorted) {
      const option = el('option', null, `${goal.title} (${goal.level})`);
      option.value = goal.id;
      parentSelect.append(option);
    }
  }

  // ---- Wiring ----

  const captureForm = $('planner-capture');
  const input = $('planner-input');
  if (captureForm && input) {
    captureForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      proposePlan(text, { date: state.today })
        .then(renderProposal)
        .catch(() => renderProposal({ ok: false }));
    });
  }

  $('nav-today')?.addEventListener('click', () => showPanel('day'));
  $('nav-planner')?.addEventListener('click', () => showPanel('month'));
  for (const name of Object.keys(panels)) {
    $(`plan-tab-${name}`)?.addEventListener('click', () => showPanel(name));
  }
  $('month-prev')?.addEventListener('click', () => { state.month = addMonths(state.month, -1); refreshMonth(); });
  $('month-next')?.addEventListener('click', () => { state.month = addMonths(state.month, 1); refreshMonth(); });

  for (const example of doc.querySelectorAll('.planner__example')) {
    example.addEventListener('click', () => {
      if (!input) return;
      input.value = example.getAttribute('data-example') || example.textContent || '';
      input.focus();
    });
  }

  const goalAssistForm = $('goal-assist-form');
  const goalAssistInput = $('goal-assist-input');
  if (goalAssistForm && goalAssistInput) {
    goalAssistForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const text = goalAssistInput.value.trim();
      if (!text) return;
      goalAssistInput.value = '';
      proposePlan(text, { date: state.today })
        .then(renderGoalProposal)
        .catch(() => renderGoalProposal({ ok: false }));
    });
  }

  const goalForm = $('goal-form');
  if (goalForm) {
    goalForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const title = $('goal-title').value.trim();
      const level = $('goal-level').value;
      const periodStart = $('goal-start').value;
      const periodEnd = $('goal-end').value;
      const parentId = $('goal-parent').value || null;
      if (!title || !periodStart || !periodEnd) return;
      createGoal({ title, level, periodStart, periodEnd, parentId })
        .then(() => { goalForm.reset(); refreshGoals(); })
        .catch(() => {});
    });
  }

  return {
    open(panel = 'day') { showPanel(panel); },
    close() { view.hidden = true; },
    refresh() { showPanel(state.view); },
    get isOpen() { return !view.hidden; },
  };
}
