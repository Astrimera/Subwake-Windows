import type { AutomationSchedule } from "../types/protocol";

export type WeekdayCode = "MO" | "TU" | "WE" | "TH" | "FR" | "SA" | "SU";

// 2024-01-01 is a Monday in UTC; offset index 0..6 maps MO..SU reliably across locales.
const WEEKDAY_REF_DATES: Record<WeekdayCode, Date> = {
  MO: new Date(Date.UTC(2024, 0, 1)),
  TU: new Date(Date.UTC(2024, 0, 2)),
  WE: new Date(Date.UTC(2024, 0, 3)),
  TH: new Date(Date.UTC(2024, 0, 4)),
  FR: new Date(Date.UTC(2024, 0, 5)),
  SA: new Date(Date.UTC(2024, 0, 6)),
  SU: new Date(Date.UTC(2024, 0, 7)),
};

export function formatWeekday(code: WeekdayCode, locale: string, style: "short" | "long"): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      weekday: style,
      timeZone: "UTC",
    }).format(WEEKDAY_REF_DATES[code]);
  } catch {
    return code;
  }
}

function formatUnitValue(value: number, unit: "minute" | "hour", locale: string): string {
  try {
    return new Intl.NumberFormat(locale, {
      style: "unit",
      unit,
      unitDisplay: "short",
    }).format(value);
  } catch {
    return `${value}`;
  }
}

export function formatScheduleSummary(
  schedule: AutomationSchedule,
  locale: string,
  t: (key: string) => string
): string {
  switch (schedule.type) {
    case "interval":
      return `${t("automations.schedInterval")} · ${formatUnitValue(
        Math.max(1, schedule.minutes),
        "minute",
        locale
      )}`;
    case "hourly":
      return `${t("automations.schedHourly")} · ${formatUnitValue(
        Math.max(1, schedule.intervalHours),
        "hour",
        locale
      )}`;
    case "daily":
      return `${t("automations.schedDaily")} · ${schedule.time || "09:00"}`;
    case "weekdays":
      return `${t("automations.schedWeekdays")} · ${schedule.time || "09:00"}`;
    case "weekly": {
      const daysText =
        schedule.days && schedule.days.length > 0
          ? schedule.days.map((d) => formatWeekday(d, locale, "short")).join(" / ")
          : t("automations.schedWeekly");
      return `${daysText} · ${schedule.time || "09:00"}`;
    }
  }
}
