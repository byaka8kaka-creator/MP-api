const { demand } = require('./model.cjs');
const { scheduleTimes } = require('../schedule-times.js');

const DEFER_MS = 10 * 60_000;

function validateRule(value) {
  demand(value && Array.isArray(value.days) && value.days.length > 0 &&
    value.days.every(day => Number.isInteger(day) && day >= 0 && day <= 6), 'Выберите дни недели для расписания.');
  const { error } = scheduleTimes(value);
  demand(!error, error);
  if (value.lookbackDays !== undefined) {
    demand(Number.isInteger(value.lookbackDays) && value.lookbackDays >= 1 && value.lookbackDays <= 36600,
      'Укажите целое число предыдущих дней от 1 до 36 600.');
  }
  return { days: [...new Set(value.days)].sort(), time: value.time,
    ...(value.intervalHours !== undefined ? { intervalHours: value.intervalHours } : {}),
    ...(value.lookbackDays !== undefined ? { lookbackDays: value.lookbackDays } : {}),
    ...(value.endTime !== undefined ? { endTime: value.endTime } : {}) };
}

function rules(schedule) {
  return schedule == null ? [] : Array.isArray(schedule) ? schedule : [schedule];
}

function validateSchedule(value) {
  if (value == null) return null;
  const list = rules(value).map(validateRule);
  demand(list.length, 'Добавьте расписание или отключите запуск по расписанию.');
  demand(new Set(list.map(rule => JSON.stringify(rule))).size === list.length,
    'Одинаковые расписания повторяются. Измените дни, время или период.');
  return list.length === 1 ? list[0] : list;
}

// A saved rule without its own range inherits the ordinary manual run parameters.
function schedulePeriodIssue(schedule, templates) {
  const periods = templates.map(template => template?.period).filter(Boolean);
  const limit = Math.min(...periods.map(period => period.maxDays ?? Infinity));
  for (const [index, rule] of rules(schedule).entries()) {
    if (!rule.lookbackDays) continue;
    if (!periods.length) return `Расписание ${index + 1}. Укажите период в шаблоне источника или выберите даты из выгрузки.`;
    if (rule.lookbackDays > limit) return `Расписание ${index + 1}. Период превышает ограничение источника в днях (${limit}).`;
  }
  return '';
}

function latestSlot(schedule, now) {
  const { times } = scheduleTimes(schedule);
  if (!times) return null;
  const local = new Date(now);
  for (let previous = 0; previous <= 7; previous++) {
    const day = new Date(local.getFullYear(), local.getMonth(), local.getDate() - previous, 12);
    if (!schedule.days.includes(day.getDay())) continue;
    for (let i = times.length - 1; i >= 0; i--) {
      const [hour, minute] = times[i].split(':').map(Number);
      const candidate = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute);
      // Не сдвигаем повторы на невыбранное время при переводе часов вперёд.
      if (schedule.intervalHours && (candidate.getHours() !== hour || candidate.getMinutes() !== minute)) continue;
      if (candidate.valueOf() <= now) return candidate.valueOf();
    }
  }
  return null;
}

function singleDecision(rule, state, active, now) {
  const slot = latestSlot(rule, now);
  let { cursor, pendingAt, pendingSlot } = state;
  if (slot !== null && slot > cursor) {
    cursor = slot;
    pendingSlot = slot;
    pendingAt ??= active ? now + DEFER_MS : now;
  }
  if (pendingAt !== null && pendingAt <= now) {
    if (active) return { cursor, pendingAt: now + DEFER_MS, pendingSlot, start: false };
    return { cursor, pendingAt: null, pendingSlot: null, scheduledFor: pendingSlot, start: true };
  }
  if (cursor !== state.cursor || pendingAt !== state.pendingAt || pendingSlot !== state.pendingSlot) {
    return { cursor, pendingAt, pendingSlot, start: false };
  }
  return null;
}

// Single schedules continue to use the original SQLite columns. For multiple
// rules those columns summarize the next pending check for the jobs list.
function statesFor(job) {
  if (!job?.value.schedule) return [];
  return job.schedule_states ?? rules(job.value.schedule).map(() => ({
    cursor: job.schedule_cursor, pendingAt: job.pending_at, pendingSlot: job.pending_slot,
  }));
}

function summarize(states) {
  const pending = states.filter(state => state.pendingAt != null).sort((a, b) => a.pendingAt - b.pendingAt)[0];
  return { cursor: Math.max(...states.map(state => state.cursor)), pendingAt: pending?.pendingAt ?? null,
    pendingSlot: pending?.pendingSlot ?? null, states: states.length > 1 ? states : null };
}

function initialScheduleState(existing, schedule, now) {
  const previous = statesFor(existing);
  const key = rule => JSON.stringify([rule.days, rule.time, rule.intervalHours, rule.endTime ?? '23:59', rule.lookbackDays]);
  const old = new Map(rules(existing?.value.schedule).map((rule, index) => [key(rule), previous[index]]));
  return summarize(rules(schedule).map(rule =>
    old.get(key(rule)) ?? { cursor: now, pendingAt: null, pendingSlot: null }));
}

function scheduleDecision(job, active, now) {
  const schedule = job.value.schedule;
  if (!schedule) return null;
  const states = statesFor(job);
  if (!Array.isArray(schedule)) {
    const decision = singleDecision(schedule, states[0], active, now);
    if (decision?.start && schedule.lookbackDays) decision.lookbackDays = schedule.lookbackDays;
    return decision;
  }
  const decisions = schedule.map((rule, i) => singleDecision(rule, states[i], active, now));
  if (!decisions.some(Boolean)) return null;
  const first = decisions.map((decision, i) => ({ ...decision, lookbackDays: schedule[i].lookbackDays }))
    .filter(item => item.start).sort((a, b) => a.scheduledFor - b.scheduledFor)[0];
  const next = decisions.map((decision, i) => {
    if (!decision) return states[i];
    const { cursor, pendingAt, pendingSlot, scheduledFor, start } = decision;
    // Coincident slots with the same parameters share one run. Other
    // pending rules retain their own slot across restarts and busy runs.
    if (start && (scheduledFor !== first.scheduledFor || schedule[i].lookbackDays !== first.lookbackDays)) {
      return { cursor, pendingAt: now + DEFER_MS, pendingSlot: scheduledFor };
    }
    return { cursor, pendingAt, pendingSlot };
  });
  return { ...summarize(next), start: Boolean(first), scheduledFor: first?.scheduledFor, lookbackDays: first?.lookbackDays };
}

module.exports = { DEFER_MS, initialScheduleState, latestSlot, scheduleDecision, schedulePeriodIssue, validateSchedule };
