"""jobsched_c8_schedule.py - Pega Job Scheduler recurrence -> Camunda 8.9 timer start event cycle.

How Zeebe 8.9 schedules a timer start event cycle (camunda/camunda 8.9.29, zeebe/bpmn-model util/time/Interval,
RepeatingInterval; engine TimerTriggerProcessor) and the docs (bpmn/timer-events):
  * a cycle `R/<start>/<period>` may carry a zone id: 2026-01-01T10:00:00+01:00[Europe/Berlin];
  * the next run is the previous due date plus the period, computed in that zone (ZonedDateTime.plus(Period)),
    so the wall-clock time is kept across daylight-saving changes;
  * a start in the past fires immediately on deployment -> the start must be the NEXT occurrence at deployment
    time, so the cycle is a FEEL expression (a timer start event expression is evaluated on deployment);
  * a cron cycle is evaluated in the broker JVM's default time zone (CronTimer: ZoneId.systemDefault()), so cron
    cannot express "06:30 in zone Z" portably and is not used.
Exactness: equal to Pega's schedule as long as the local run time does not fall into a daylight-saving gap of the
zone (then Java moves it forward and later runs keep the moved time). .claude/skills/pega-job-scheduler-to-camunda8/scripts/simulate_timers_c8.py runs the
generated cycles through Zeebe's own classes and checks every occurrence, so this is verified, not assumed.

Supported (field names and values verified on a real exported rule):
  pyMode/pyRecurringFrequency "Daily" + pyRecurrencePattern.pyDayFrequency "Daily-EveryNDays" + pyDailyInterval,
  pyStartTime "HHMMSS", pyUseTimeZone (IANA zone id).
  Every 1 day: exact.  Every N > 1 days: the cycle is exact, but which day Pega counts from is not in the rule
  (unresolved: confirm the first run date).
Any other recurrence (Weekly, Monthly, Yearly, Multiple times a day, other daily options) is reported as
unsupported with the recurrence fields found: no exported sample was available to verify their field names.
"""
import re

ZONE_RE = re.compile(r"^[A-Za-z]+(?:[/_+-][A-Za-z0-9_+-]+)*$")


def parse_time(v):
    """'063000' -> (6, 30, 0); None if not HHMMSS."""
    s = str(v or "")
    if not re.fullmatch(r"\d{6}", s):
        return None
    h, m, sec = int(s[:2]), int(s[2:4]), int(s[4:])
    return (h, m, sec) if h < 24 and m < 60 and sec < 60 else None


def feel_daily_cycle(zone, hms, every_days):
    """FEEL (evaluated on deployment) returning 'R/<next HH:MM:SS in zone, with offset and [zone]>/P<N>D'.
    The next occurrence is the earliest candidate after now() among the zone-local dates around today (the broker
    date and the zone date differ by at most one day)."""
    h, m, s = hms
    t = "%02d:%02d:%02d" % (h, m, s)
    return (
        '={z: "%s", t: time("%s@%s"), d: date(now()), '
        'cands: [date and time(d - duration("P1D"), t), date and time(d, t), date and time(d + duration("P1D"), t), '
        'date and time(d + duration("P2D"), t)], '
        'next: min(cands[item > now()]), '
        'pad: function(n) if n < 10 then "0" + string(n) else string(n), '
        'off: next.time offset, neg: off < duration("PT0S"), aoff: if neg then duration("PT0S") - off else off, '
        'cycle: "R/" + string(next.year) + "-" + pad(next.month) + "-" + pad(next.day) + "T" + pad(next.hour) + ":" '
        '+ pad(next.minute) + ":" + pad(next.second) + (if neg then "-" else "+") + pad(aoff.hours) + ":" '
        '+ pad(aoff.minutes) + "[" + z + "]/P%dD"}.cycle' % (zone, t, zone, every_days))


def schedule_of(P):
    """(schedule dict or None, fields [(pega field, value, meaning)], unresolved [..], unsupported reason or None)."""
    rp = P.get("pyRecurrencePattern") if isinstance(P.get("pyRecurrencePattern"), dict) else {}
    mode = str(P.get("pyMode") or P.get("pyRecurringFrequency") or "")
    fields, unresolved = [], []
    fields.append(("pyMode / pyRecurringFrequency", mode, "recurrence type"))
    if mode.lower() != "daily" or str(rp.get("pyDayFrequency", "")) != "Daily-EveryNDays":
        found = {k: v for k, v in rp.items() if k != "pxObjClass"}
        return None, fields, unresolved, ("recurrence %r / %r is not supported yet: no exported rule with this pattern "
                                          "was available to verify its fields (found: %s)"
                                          % (mode, rp.get("pyDayFrequency"), ", ".join(sorted(found)) or "none"))
    fields.append(("pyRecurrencePattern.pyDayFrequency", rp.get("pyDayFrequency"), "every N days"))
    try:
        every = int(str(rp.get("pyDailyInterval") or "1"))
    except ValueError:
        return None, fields, unresolved, "pyDailyInterval %r is not a number" % rp.get("pyDailyInterval")
    if every < 1:
        return None, fields, unresolved, "pyDailyInterval %r must be >= 1" % every
    fields.append(("pyRecurrencePattern.pyDailyInterval", rp.get("pyDailyInterval"), "N = %d" % every))
    hms = parse_time(rp.get("pyStartTime"))
    if hms is None:
        return None, fields, unresolved, "start time %r is not HHMMSS" % rp.get("pyStartTime")
    fields.append(("pyRecurrencePattern.pyStartTime", rp.get("pyStartTime"), "%02d:%02d:%02d" % hms))
    zone = str(rp.get("pyUseTimeZone") or "")
    if not zone or not ZONE_RE.match(zone):
        return None, fields, unresolved, "time zone %r is missing or not an IANA zone id" % zone
    fields.append(("pyRecurrencePattern.pyUseTimeZone", zone, "IANA zone"))
    if every > 1:
        unresolved.append("every %d days: the cycle repeats exactly every %d days from its first run, but the day Pega "
                          "counts from is not in the rule; confirm the first run date" % (every, every))
    return ({"kind": "daily", "every_days": every, "time": "%02d:%02d:%02d" % hms, "zone": zone,
             "cycle_expression": feel_daily_cycle(zone, hms, every)}, fields, unresolved, None)
