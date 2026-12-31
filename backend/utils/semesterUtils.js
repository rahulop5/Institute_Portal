/**
 * Semester Utility Functions
 * 
 * Semester codes follow the format: [M|S][YY]
 *   M = Monsoon (Jul–Dec), S = Spring (Jan–Jun)
 *   YY = last 2 digits of the year
 * 
 * Examples: M25 = Monsoon 2025, S26 = Spring 2026
 */

// Monsoon 2026 feedback stays open into January, so M26 stays the current semester until this
// moment (1 Feb 2027, 00:00 IST). The UG1 first-time login (/ug1) closes at the same time.
// To move it without a code change, set M26_ENDS_AT in .env, e.g. 2027-02-15T00:00:00+05:30.
const M26_ENDS_AT = "2027-02-01T00:00:00+05:30";

export function m26EndsAt() {
  const fromEnv = new Date(process.env.M26_ENDS_AT || "");
  return Number.isNaN(fromEnv.getTime()) ? new Date(M26_ENDS_AT) : fromEnv;
}

/**
 * The semester feedback runs for: the calendar one, except that M26 is kept until m26EndsAt().
 * @returns {string} e.g. "S26", "M26"
 */
export function getCurrentSemester(now = new Date()) {
  const calendar = getCalendarSemester(now);
  return calendar === "S27" && now < m26EndsAt() ? "M26" : calendar;
}

/**
 * Returns the semester code of the server date alone. New courses are filed under this one.
 * Jan–Jun → Spring (S), Jul–Dec → Monsoon (M)
 * @returns {string} e.g. "S26", "M26"
 */
export function getCalendarSemester(now = new Date()) {
  const month = now.getMonth() + 1; // 1-indexed
  const year = now.getFullYear() % 100; // last 2 digits
  const yy = String(year).padStart(2, "0");

  if (month >= 1 && month <= 6) {
    return `S${yy}`; // Spring
  } else {
    return `M${yy}`; // Monsoon
  }
}

/**
 * Returns the previous semester code.
 * Previous of S26 → M25, Previous of M25 → S25
 * @param {string} [code] - optional semester code; defaults to current
 * @returns {string}
 */
export function getPreviousSemester(code) {
  if (!code) code = getCurrentSemester();

  const type = code.charAt(0); // "M" or "S"
  const yy = parseInt(code.substring(1), 10);

  if (type === "S") {
    // Previous of Spring YY → Monsoon (YY - 1)
    return `M${String(yy - 1).padStart(2, "0")}`;
  } else {
    // Previous of Monsoon YY → Spring YY
    return `S${String(yy).padStart(2, "0")}`;
  }
}

/**
 * Validates that a string is a valid semester code.
 * @param {string} code
 * @returns {boolean}
 */
export function isValidSemesterCode(code) {
  return /^[MS]\d{2}$/.test(code);
}

/**
 * Returns a human-readable label for a semester code.
 * @param {string} code e.g. "S26"
 * @returns {string} e.g. "Spring 2026"
 */
export function semesterLabel(code) {
  if (!isValidSemesterCode(code)) return code;
  const type = code.charAt(0) === "S" ? "Spring" : "Monsoon";
  const year = 2000 + parseInt(code.substring(1), 10);
  return `${type} ${year}`;
}

/**
 * A student's semester number (1, 2, 3...) on a given date, from their batch
 * (admission year). Monsoon of the admission year is Semester 1, the
 * following Spring Semester 2, and so on.
 * @param {string|number} batch e.g. "2022"
 * @param {Date} date
 * @returns {number|null}
 */
export function studentSemesterOn(batch, date) {
  const year = parseInt(batch, 10);
  if (!year || !date) return null;
  const d = new Date(date);
  const sem = d.getMonth() >= 6 ? 2 * (d.getFullYear() - year) + 1 : 2 * (d.getFullYear() - year);
  return sem >= 1 ? sem : null;
}

/**
 * The semester a BTP/Honors/AP project started in for this student: the
 * semester of its first evaluation, or of when the project was created if
 * none has happened yet. Evaluations carried over by a program switch keep
 * their original dates, so the numbering survives a switch.
 */
export function projectStartSemester(batch, project, evaluations = []) {
  // Entered by UG Projects for a project that began before it was added here.
  if (project?.startSemester) return project.startSemester;
  const first = evaluations.reduce((min, ev) => (!min || ev.time < min ? ev.time : min), null);
  const started = first || project?._id?.getTimestamp?.();
  return studentSemesterOn(batch, started);
}

// When each program may start, in the student's own semesters. Both can start
// from Semester 3 at the earliest; each must finish by Semester 8, so Honors
// (4 semesters) must start by Semester 5 and BTP (2 semesters) by Semester 7.
export const PROGRAM_START_WINDOWS = {
  btp: { label: "BTP", semesters: 2, earliest: 3, latest: 7 },
  honors: { label: "Honors", semesters: 4, earliest: 3, latest: 5 },
  ap: { label: "Additional Project", semesters: 1, earliest: 5, latest: 8 },
};

/**
 * Why a program can't start in a given semester, or null if it can (or if
 * the semester is unknown, e.g. a student record without a batch).
 * @param {"btp"|"honors"|"ap"} program
 * @param {number|null} semester
 */
export function startWindowProblem(program, semester) {
  const w = PROGRAM_START_WINDOWS[program];
  if (!w || !semester) return null;
  if (semester < w.earliest) return `${w.label} can start from Semester ${w.earliest}.`;
  if (semester > w.latest) {
    return `${w.label} runs for ${w.semesters} semester${w.semesters === 1 ? "" : "s"} and must start by Semester ${w.latest}.`;
  }
  return null;
}

/**
 * Sorts semester codes newest first: S26, M25, S25, M24...
 * (Monsoon YY comes after Spring YY in the calendar, so it sorts first.)
 * @param {string[]} codes
 * @returns {string[]} the same array, sorted in place
 */
export function sortSemestersDesc(codes) {
  return codes.sort((a, b) => {
    const yearA = parseInt(a.substring(1), 10);
    const yearB = parseInt(b.substring(1), 10);
    if (yearA !== yearB) return yearB - yearA;
    return a.charAt(0) === b.charAt(0) ? 0 : a.charAt(0) === "M" ? -1 : 1;
  });
}

/**
 * Which semester a faculty dashboard should open on: the one asked for, else
 * the current semester if they teach in it, else the latest one they taught.
 * @param {string|undefined} requested
 * @param {string[]} facultySemesters newest first
 */
export function pickFacultySemester(requested, facultySemesters) {
  if (requested) return requested;
  const current = getCurrentSemester();
  if (facultySemesters.length === 0 || facultySemesters.includes(current)) return current;
  return facultySemesters[0];
}

// The B.Tech has 8 semesters; no project runs past the last one.
export const LAST_SEMESTER = 8;

// How many semesters each program runs for.
export const PROGRAM_LENGTH = { btp: 2, honors: 4, ap: 1 };

// The last semester of a project that starts in `start` (null if unknown).
// Never past Semester 8: a project entered late in the B.Tech still ends with it.
export const projectEndSemester = (program, start) => (start ? Math.min(start + (PROGRAM_LENGTH[program] || 1) - 1, LAST_SEMESTER) : null);

/**
 * The calendar semester a student's semester number falls in, e.g. batch
 * 2022, Semester 5 -> "Monsoon 2024". Null if the batch is unknown.
 */
export function semesterCalendarLabel(batch, semester) {
  const year = parseInt(batch, 10);
  if (!year || !semester) return null;
  // Semester 1 is Monsoon of the admission year, 2 the next Spring, ...
  return semester % 2 === 1 ? `Monsoon ${year + (semester - 1) / 2}` : `Spring ${year + semester / 2}`;
}

/**
 * Reads a start semester as UG Projects might write it: a number ("5",
 * "Sem 5", "Semester 5"), a code ("M24", "S25") or a name ("Monsoon 2024",
 * "Spring 2025"). Codes and names need the student's batch to become a
 * semester number. Returns { semester } or { error }; empty input -> {}.
 */
export function parseStartSemester(value, batch) {
  const raw = String(value ?? "").trim();
  if (!raw) return {};
  const number = raw.match(/^(?:sem(?:ester)?\.?\s*)?(\d{1,2})$/i);
  let semester = number ? Number(number[1]) : null;
  if (!semester) {
    const code = raw.match(/^([MS])\s*'?(\d{2})$/i) || raw.match(/^(monsoon|spring)\s*(\d{4})$/i);
    if (!code) return { error: `"${raw}" is not a semester. Use a number like 5, or a term like M24 or Monsoon 2024.` };
    const year = code[2].length === 2 ? 2000 + Number(code[2]) : Number(code[2]);
    const monsoon = code[1][0].toLowerCase() === "m";
    semester = studentSemesterOn(batch, new Date(year, monsoon ? 8 : 2, 1));
    if (!semester) return { error: `"${raw}" can't be turned into a semester number: the student's batch is ${batch ? "later than that term" : "not recorded"}.` };
  }
  if (semester < 1 || semester > LAST_SEMESTER) return { error: `There is no Semester ${semester}: the B.Tech runs from Semester 1 to ${LAST_SEMESTER}.` };
  return { semester };
}

/**
 * Whether `semester` can be a project's start semester. UG Projects enters
 * projects that already exist (an Honors project begun in Semester 4 for a
 * student now in Semester 6), so the only rule is that it is a real semester.
 * Returns a problem or null.
 */
export function startSemesterProblem(program, semester) {
  if (!Number.isInteger(semester) || semester < 1 || semester > LAST_SEMESTER) {
    return `Start semester must be from 1 to ${LAST_SEMESTER}.`;
  }
  return null;
}

/**
 * The start semester of a project UG Projects is adding: the one they entered,
 * or the student's current semester if they left it empty. A student past
 * Semester 8 has no current semester to use, so it has to be entered.
 * Returns { semester, entered, current } or { error }.
 */
export function resolveStartSemester(program, value, batch, today = new Date()) {
  const current = studentSemesterOn(batch, today);
  const parsed = parseStartSemester(value, batch);
  if (parsed.error) return { error: parsed.error };
  if (parsed.semester) return { semester: parsed.semester, entered: true, current };
  if (current && current > LAST_SEMESTER) {
    return { error: `The student is past Semester ${LAST_SEMESTER} (batch ${batch}), so enter the semester the project started in.` };
  }
  return { semester: current || null, entered: false, current };
}
