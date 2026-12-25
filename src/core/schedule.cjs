const { demand } = require('./model.cjs');
const { scheduleTimes } = require('../schedule-times.js');

const DEFER_MS = 10 * 60_000;

function validateSchedule(value) {
  if (value === null || value === undefined) return null;
  demand(value && Array.isArray(value.days) && value.days.length > 0 &&
    value.days.every(day => Number.isInteger(day) && day >= 0 && day <= 6), 'Выберите дни недели для расписания.');
  const { error } = scheduleTimes(value);
  demand(!error, error);
  return { days: [...new Set(value.days)].sort(), time: value.time,
    ...(value.intervalHours !== undefined ? { intervalHours: value.intervalHours } : {}),
    ...(value.endTime !== undefined ? { endTime: value.endTime } : {}) };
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

function scheduleDecision(job, active, now) {
  if (!job.value.schedule) return null;
  const slot = latestSlot(job.value.schedule, now);
  let cursor = job.schedule_cursor;
  let pendingAt = job.pending_at;
  let pendingSlot = job.pending_slot;
  if (slot !== null && slot > cursor) {
    cursor = slot;
    pendingSlot = slot;
    pendingAt ??= active ? now + DEFER_MS : now;
  }
  if (pendingAt !== null && pendingAt <= now) {
    if (active) return { cursor, pendingAt: now + DEFER_MS, pendingSlot, start: false };
    return { cursor, pendingAt: null, pendingSlot: null, scheduledFor: pendingSlot, start: true };
  }
  if (cursor !== job.schedule_cursor || pendingAt !== job.pending_at || pendingSlot !== job.pending_slot) {
    return { cursor, pendingAt, pendingSlot, start: false };
  }
  return null;
}

module.exports = { DEFER_MS, latestSlot, scheduleDecision, validateSchedule };
