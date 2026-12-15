const IST_TIMEZONE = 'Asia/Kolkata';

const dateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: IST_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const timeFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: IST_TIMEZONE,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

const partsFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: IST_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

export interface IstClockSnapshot {
  isoUtc: string;
  tradingDate: string; // YYYY-MM-DD
  timeString: string; // HH:mm:ss
  hour: number;
  minute: number;
  second: number;
  minutesFromMidnight: number;
  epochMs: number;
}

export function getIstClock(now: Date = new Date()): IstClockSnapshot {
  const parts = partsFormatter.formatToParts(now);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const hour = Number(map.hour ?? 0);
  const minute = Number(map.minute ?? 0);
  const second = Number(map.second ?? 0);
  return {
    isoUtc: now.toISOString(),
    tradingDate: `${map.year}-${map.month}-${map.day}`,
    timeString: `${map.hour}:${map.minute}:${map.second}`,
    hour,
    minute,
    second,
    minutesFromMidnight: hour * 60 + minute,
    epochMs: now.getTime(),
  };
}

export function getIstDateString(date: Date = new Date()): string {
  return dateFormatter.format(date);
}

export function getIstTimeString(date: Date = new Date()): string {
  return timeFormatter.format(date);
}

export function isTimeAtOrAfter(clock: IstClockSnapshot, hh: number, mm: number, ss = 0): boolean {
  const currentSeconds = clock.hour * 3600 + clock.minute * 60 + clock.second;
  const targetSeconds = hh * 3600 + mm * 60 + ss;
  return currentSeconds >= targetSeconds;
}
