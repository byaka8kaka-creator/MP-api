// Один расчёт по местным часам для предварительного просмотра и планировщика.
function scheduleTimes({ time, intervalHours, endTime }) {
  const validTime = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
  if (!validTime(time)) return { error: 'Укажите время расписания.' };
  if (intervalHours === undefined && endTime === undefined) return { times: [time] };
  if (!Number.isInteger(intervalHours) || intervalHours < 1 || intervalHours > 23) {
    return { error: 'Укажите целый интервал от 1 до 23 часов.' };
  }
  if (endTime !== undefined && (!validTime(endTime) || endTime <= time)) {
    return { error: 'Окончание должно быть позже первого запуска в тот же день.' };
  }

  const [first, minute] = time.split(':');
  const times = [];
  for (let hour = Number(first); hour < 24; hour += intervalHours) {
    const slot = `${String(hour).padStart(2, '0')}:${minute}`;
    if (endTime && slot > endTime) break;
    times.push(slot);
  }
  if (times.length < 2) return { error: 'В этот период помещается один запуск. Уменьшите интервал или расширьте период.' };
  return { times };
}

if (typeof module !== 'undefined') module.exports = { scheduleTimes };
