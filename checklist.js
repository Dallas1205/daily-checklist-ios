try {
// iPhone integration for Daily Checklist. The build appends the checklist HTML.
const storage = FileManager.local();
const statePath = storage.joinPath(storage.libraryDirectory(), 'daily-checklist-v1.json');
const defaultSchedule = { start: '08:00', end: '20:00', interval: 120 };
const alertPrefix = 'daily-checklist-v1/';
const runURL = 'scriptable:///run/Checklist%20Check-ins';

function readState() {
  return storage.fileExists(statePath)
    ? JSON.parse(storage.readString(statePath))
    : { schedule: defaultSchedule, lists: {} };
}

function dateKey(date) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function relevantDays(now) {
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  return [now, tomorrow];
}

function minutes(time) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    throw new Error('Choose a start and end time.');
  }
  const [hour, minute] = time.split(':').map(Number);
  return hour * 60 + minute;
}

function checkInTimes(schedule) {
  const first = minutes(schedule.start);
  const last = minutes(schedule.end);
  const interval = Number(schedule.interval);
  if (!Number.isInteger(interval) || interval < 1 || first > last) {
    throw new Error('Enter an interval of at least 1 minute and an end time at or after the start time.');
  }
  const count = Math.floor((last - first) / interval) + 1;
  if (count > 30) throw new Error('Choose a longer interval or a shorter window so there are at most 30 check-ins per day.');
  return Array.from({ length: count }, (_, index) => first + index * interval);
}

function plannedNotifications(state, now) {
  const times = checkInTimes(state.schedule);
  const planned = new Map();
  for (const day of relevantDays(now)) {
    const key = dateKey(day);
    if (!state.lists[key]?.some(task => !task.done)) continue;
    for (const time of times) {
      const date = new Date(day);
      date.setHours(Math.floor(time / 60), time % 60, 0, 0);
      if (date > now) planned.set(`${alertPrefix}${key}/${time}`, date);
    }
  }
  return planned;
}

async function scheduleNotification(identifier, date, title, body) {
  const notification = new Notification();
  notification.identifier = identifier;
  notification.title = title;
  notification.body = body;
  notification.sound = 'default';
  notification.threadIdentifier = alertPrefix;
  notification.openURL = runURL;
  notification.setTriggerDate(date);
  await notification.schedule();
}

async function syncNotifications(state) {
  const planned = plannedNotifications(state, new Date());
  const pending = await Notification.allPending();
  const ours = pending.filter(item => item.identifier.startsWith(alertPrefix) && item.identifier !== `${alertPrefix}test`);
  const current = new Map(ours.map(item => [item.identifier, item]));
  const obsolete = ours.filter(item => !planned.has(item.identifier)).map(item => item.identifier);
  if (obsolete.length) await Notification.removePending(obsolete);

  for (const [identifier, date] of planned) {
    const existing = current.get(identifier);
    if (existing?.nextTriggerDate?.getTime() === date.getTime() && existing.openURL === runURL) continue;
    if (date <= new Date()) continue;
    if (existing) await Notification.removePending([identifier]);
    await scheduleNotification(identifier, date, 'Did you finish today’s list?', 'Tap to check off what you’ve done.');
  }

  if (planned.size) {
    const scheduled = new Set((await Notification.allPending()).map(item => item.identifier));
    const now = new Date();
    for (const [identifier, date] of planned) {
      if (date > now && !scheduled.has(identifier)) throw new Error('Some check-ins could not be scheduled.');
    }
  }
}

function updateList(previous, lines) {
  const byText = new Map();
  for (const task of previous) {
    if (!byText.has(task.text)) byText.set(task.text, []);
    byText.get(task.text).push(task);
  }
  return lines.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    .map(text => byText.get(text)?.shift() ?? { text, done: false });
}

function snapshot(state) {
  const now = new Date();
  const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  return {
    schedule: state.schedule,
    days: relevantDays(now).map(day => {
      const key = dateKey(day);
      return { key, label: weekdays[day.getDay()] + ' ' + (day.getMonth() + 1) + '/' + day.getDate(), tasks: state.lists[key] ?? [] };
    }),
  };
}

async function handle(command) {
  const state = readState();
  if (command.type === 'test') {
    const identifier = `${alertPrefix}test`;
    await Notification.removePending([identifier]);
    await scheduleNotification(identifier, new Date(Date.now() + 12000), 'Daily Checklist test', 'Tap to open your checklist.');
    return { state: snapshot(state), message: 'Test sent for 12 seconds from now. Lock your phone to check the alert.' };
  }

  if (command.type === 'schedule') {
    checkInTimes(command.schedule);
    state.schedule = { ...command.schedule, interval: Number(command.schedule.interval) };
  } else {
    const key = command.day;
    if (!relevantDays(new Date()).some(day => dateKey(day) === key)) {
      throw new Error('The date has changed. Reopen Daily Checklist to see the current lists.');
    }
    const tasks = state.lists[key] ?? [];
    if (command.type === 'tasks') {
      const updated = updateList(tasks, command.lines);
      if (updated.length) state.lists[key] = updated;
      else delete state.lists[key];
    } else if (command.type === 'toggle') {
      const task = tasks[command.index];
      if (!task || task.text !== command.text) throw new Error('This list changed. Reopen it and try again.');
      task.done = command.done;
    }
  }

  storage.writeString(statePath, JSON.stringify(state));
  try {
    await syncNotifications(state);
  } catch (error) {
    console.error(String(error));
    return { state: snapshot(state), message: 'Changes saved. Check that Scriptable can send notifications, then reopen this checklist to retry.' };
  }
  return { state: snapshot(state), message: command.type === 'toggle' ? '' : 'Saved.' };
}

async function choose(title, message, options, fields = []) {
  const menu = new Alert();
  menu.title = title;
  menu.message = message;
  for (const [placeholder, value] of fields) menu.addTextField(placeholder, value);
  for (const option of options) menu.addAction(option);
  menu.addCancelAction('Back');
  return { index: await menu.presentAlert(), values: fields.map((_, index) => menu.textFieldValue(index)) };
}

async function openList(day) {
  while (true) {
    const tasks = readState().lists[day.key] ?? [];
    const { index } = await choose(day.label, tasks.length + ' tasks. Tap an item to check or uncheck it.',
      ['Add a task', ...tasks.map(task => (task.done ? '✓  ' : '○  ') + task.text)]);
    if (index < 0) return;
    if (index === 0) {
      const entry = await choose('Add a task', '', ['Save'], [['Task', '']]);
      if (entry.index === 0 && entry.values[0].trim()) {
        const saved = await handle({ type: 'tasks', day: day.key, lines: [...tasks.map(task => task.text), entry.values[0]].join('\n') });
        if (saved.message !== 'Saved.') await choose('Check-in status', saved.message, ['OK']);
      }
    } else {
      const task = tasks[index - 1];
      const saved = await handle({ type: 'toggle', day: day.key, index: index - 1, text: task.text, done: !task.done });
      if (saved.message) await choose('Check-in status', saved.message, ['OK']);
    }
  }
}

try {
  while (true) {
    const { days, schedule } = snapshot(readState());
    const { index } = await choose('Daily Checklist', 'Choose a list or send a test alert.',
      ['Today', 'Tomorrow', 'Send test alert', 'Change check-in schedule']);
    if (index < 0) break;
    if (index < 2) {
      await openList(days[index]);
    } else if (index === 2) {
      await handle({ type: 'test' });
      await choose('Test alert scheduled', 'Tap OK and lock your phone. The alert is due in about 12 seconds.', ['OK']);
      break;
    } else {
      const entry = await choose('Check-in schedule', 'Enter times in 24-hour format.',
        ['Save'], [['Start (HH:MM)', schedule.start], ['End (HH:MM)', schedule.end], ['Minutes between alerts', String(schedule.interval)]]);
      if (entry.index === 0) {
        const [start, end, interval] = entry.values.map(value => value.trim());
        const saved = await handle({ type: 'schedule', schedule: { start, end, interval } });
        if (saved.message !== 'Saved.') await choose('Check-in status', saved.message, ['OK']);
      }
    }
  }
} catch (error) {
  await choose('Daily Checklist', String(error), ['OK']);
}
Script.complete();

} catch (error) {
const failure = new Alert();
failure.title = 'Checklist startup error';
failure.message = String(error);
failure.addAction('OK');
await failure.presentAlert();
}
