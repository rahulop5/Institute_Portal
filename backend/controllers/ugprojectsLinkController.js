import mongoose from "mongoose";
import Student from "../models/feedback/Student.js";
import Faculty from "../models/Faculty.js";
import BTPRegistration from "../models/BTPRegistration.js";
import HonorsRegistration from "../models/HonorsRegistration.js";
import APRegistration from "../models/APRegistration.js";
import ProgramChangeRequest from "../models/ProgramChangeRequest.js";
import BTP from "../models/BTP.js";
import Honors from "../models/Honors.js";
import AP from "../models/AP.js";
import { RequestError, ENROLLMENT_OPEN, applyEnrollment, notifyOutcome } from "./enrollmentController.js";
import { resolveStartSemester, projectEndSemester, semesterCalendarLabel } from "../utils/semesterUtils.js";

// UG Projects adding a project that already exists (the student is already
// working with a faculty member), one at a time or from a CSV / Excel file. Skips the student request / faculty
// accept / Assistant Dean steps: the project is created at once. The link is
// still recorded as an approved "enrollment" request (history: UG Projects),
// so it shows in UG Projects' History and the usual "project approved" email
// goes to the student and guide.

const PROGRAMS = {
  btp: { label: "BTP", Project: BTP, inProject: "a BTP project", Registration: BTPRegistration, other: { Registration: HonorsRegistration, inProject: "an Honors project" }, group: ["btp", "honors"] },
  honors: { label: "Honors", Project: Honors, inProject: "an Honors project", Registration: HonorsRegistration, other: { Registration: BTPRegistration, inProject: "a BTP project" }, group: ["btp", "honors"] },
  ap: { label: "Additional Project", Project: AP, inProject: "an Additional Project", Registration: APRegistration, other: null, group: ["ap"] },
};
// The page has two tabs: BTP / Honors (mutually exclusive) and Additional
// Project (independent of them). Searches and uploads are scoped to one.
const GROUPS = {
  btphonors: { label: "BTP / Honors", programs: ["btp", "honors"], registrations: [BTPRegistration, HonorsRegistration] },
  ap: { label: "Additional Project", programs: ["ap"], registrations: [APRegistration] },
};
// What one uploaded file can hold: every program (with a program column), or
// a single program (the program column can be left out).
const UPLOAD_GROUPS = {
  all: { label: "all programs", programs: ["btp", "honors", "ap"] },
  btp: { label: "BTP", programs: ["btp"] },
  honors: { label: "Honors", programs: ["honors"] },
  ap: { label: "Additional Project", programs: ["ap"] },
};
// Program names as people write them. Matched on letters only, so "B.T.P",
// "A.P.", "Honours." and "Additional-Project" all work.
const PROGRAM_ALIASES = { btp: "btp", honors: "honors", honours: "honors", ap: "ap", additionalproject: "ap" };
const parseProgram = (value) => PROGRAM_ALIASES[String(value || "").toLowerCase().replace(/[^a-z]/g, "")];

// What to say when the program column can't be used, in the words of the tab
// the upload came from (or in general for the single-student form).
function programProblem(raw, group) {
  const value = String(raw || "").trim();
  const names = (group ? group.programs : ["btp", "honors", "ap"]).map((p) => PROGRAMS[p].label.replace("Additional Project", "AP"));
  const allowed = names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : names[0];
  if (!value) return `Program is missing. Use ${allowed}.`;
  return `"${value.length > 40 ? value.slice(0, 40) + "…" : value}" is not a program. Use ${allowed}.`;
}
const DEFAULT_EVALUATION_CONFIG = [{ maxMarks: 50 }, { maxMarks: 50 }];
const MAX_ROWS = 500;
const LINK_REASON = "Added by UG Projects (an existing project: the student is already working with this guide)";

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function findStudent(identifier) {
  const value = String(identifier || "").trim();
  if (!value) return null;
  return Student.findOne({
    $or: [{ email: new RegExp(`^${escapeRegex(value)}$`, "i") }, { rollNumber: new RegExp(`^${escapeRegex(value)}$`, "i") }],
  });
}

// Words in what was typed that are worth searching on: "demo.lakshmi.p@iiits.in"
// -> ["lakshmi"], "Dr. Ravi Teja" -> ["ravi", "teja"].
const IGNORED_WORDS = new Set(["demo", "iiits", "in", "ac", "edu", "dr", "prof", "mr", "ms", "mrs", "gmail", "com"]);
const wordsOf = (value) =>
  String(value || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !IGNORED_WORDS.has(w));

// People whose name, email or roll number share words with what was typed,
// best match first, for "did you mean" on a row that matched nobody.
async function lookalikes(Model, value, fields, projection, limit = 4) {
  const words = wordsOf(value);
  const roll = String(value || "").trim().match(/^[a-z]\d{6,}/i)?.[0];
  const or = [
    ...words.flatMap((w) => fields.map((f) => ({ [f]: new RegExp(escapeRegex(w), "i") }))),
    ...(roll && fields.includes("rollNumber") ? [{ rollNumber: new RegExp(`^${escapeRegex(roll.slice(0, -1))}`, "i") }] : []),
  ];
  if (!or.length) return [];
  const found = await Model.find({ $or: or }, projection).limit(50);
  const score = (doc) => words.filter((w) => fields.some((f) => String(doc[f] || "").toLowerCase().includes(w))).length;
  return found.sort((a, b) => score(b) - score(a)).slice(0, limit);
}
const studentSuggestions = async (value) =>
  (await lookalikes(Student, value, ["name", "email", "rollNumber"], "name email rollNumber batch")).map((s) => ({
    name: s.name,
    email: s.email,
    rollNumber: s.rollNumber,
    batch: s.batch,
  }));
const facultySuggestions = async (value) =>
  (await lookalikes(Faculty, value, ["name", "email"], "name email dept")).map((f) => ({ name: f.name, email: f.email, dept: f.dept }));

// A full name typed instead of an email: used only when exactly one person has it.
const byExactName = async (Model, value) => {
  const found = await Model.find({ name: new RegExp(`^\\s*${escapeRegex(String(value || "").trim())}\\s*$`, "i") }).limit(2);
  return found.length === 1 ? found[0] : null;
};

const findFaculty = (email) => {
  const value = String(email || "").trim();
  return value ? Faculty.findOne({ email: new RegExp(`^${escapeRegex(value)}$`, "i") }) : null;
};

// Which tab a program belongs to: a student can be in one BTP-or-Honors
// project and, separately, one Additional Project.
const groupOf = (program) => (program === "ap" ? "ap" : "btphonors");

const describe = (student, guide) => ({
  ...(student && { student: { name: student.name, email: student.email, rollNumber: student.rollNumber } }),
  ...(guide && { guide: { name: guide.name, email: guide.email } }),
});

// Every check a link must pass, without writing anything. `planned` holds the
// students earlier rows of the same upload already link (or would link, in a
// preview), keyed by student + tab, so the preview and the real run agree on
// rows that clash with each other.
// Returns { ok, message, student?, guide?, program?, ... }.
async function checkRow(row, planned = new Map(), group = null) {
  const program = parseProgram(row.program);
  const title = String(row.title || "").trim();
  const base = { program: program || null, programLabel: program ? PROGRAMS[program].label : null, title };

  const studentId = String(row.student || "").trim();
  const facultyEmail = String(row.faculty || "").trim();
  const [student, guide] = await Promise.all([findStudent(studentId), findFaculty(facultyEmail)]);
  // `field` says which value to fix; `suggestions` offers likely people for it.
  const fail = (message, field = null, suggestions = null) => ({ ok: false, message, field, ...(suggestions && { suggestions }), ...base, ...describe(student, guide) });

  if (!studentId) return fail("Student is missing. Enter their email or roll number.", "student");
  if (!student) {
    const named = await byExactName(Student, studentId);
    const suggestions = named ? [{ name: named.name, email: named.email, rollNumber: named.rollNumber, batch: named.batch }] : await studentSuggestions(studentId);
    return fail(
      named ? `"${studentId}" is a name, not an email or roll number.` : `No student has the email or roll number "${studentId}".`,
      "student",
      suggestions
    );
  }
  if (!facultyEmail) return fail("Guide is missing. Enter the faculty member's email.", "faculty");
  if (!guide) {
    const named = await byExactName(Faculty, facultyEmail);
    const suggestions = named ? [{ name: named.name, email: named.email, dept: named.dept }] : await facultySuggestions(facultyEmail);
    return fail(
      named ? `"${facultyEmail}" is a name, not an email.` : `No faculty member has the email "${facultyEmail}".`,
      "faculty",
      suggestions
    );
  }
  if (!program) return fail(programProblem(row.program, group), "program");
  if (!title) return fail("Project title is missing.", "title");
  if (title.length > 200) return fail("Project title is too long (200 characters max).", "title");
  const P = PROGRAMS[program];

  const earlier = planned.get(`${student._id}|${groupOf(program)}`);
  if (earlier) {
    return fail(
      earlier.program === program
        ? `Row ${earlier.row} already adds ${student.name} to ${P.label}: this row is a duplicate.`
        : `Row ${earlier.row} already adds ${student.name} to ${PROGRAMS[earlier.program].label}, and a student can't be in BTP and Honors together.`,
      "student"
    );
  }

  const existing = await P.Registration.findOne({ student: student._id });
  if (existing?.project) return fail(`${student.name} is already in ${P.inProject}. See Projects.`, "student");
  if (P.other && (await P.other.Registration.findOne({ student: student._id, project: { $ne: null } }))) {
    return fail(`${student.name} is already in ${P.other.inProject}. A student can't be in BTP and Honors together.`, "program");
  }
  const open = await ProgramChangeRequest.findOne({
    student: student._id,
    type: "enrollment",
    program: { $in: P.group },
    status: { $in: ENROLLMENT_OPEN },
  });
  if (open) return fail(`${student.name} already has a request waiting for the Assistant Dean. See Requests.`, "student");
  const start = resolveStartSemester(program, row.startSemester, student.batch);
  if (start.error) return fail(start.error, start.field || "startSemester");
  const end = projectEndSemester(program, start.semester);

  return {
    ok: true,
    message: `${P.label} project will be added: ${student.name} under ${guide.name}`,
    ...base,
    ...describe(student, guide),
    // What the project will run as: Sem 7 -> 8 (Monsoon 2026 - Spring 2027).
    starts: start.semester ? { semester: start.semester, term: semesterCalendarLabel(student.batch, start.semester), entered: start.entered } : null,
    ends: end ? { semester: end, term: semesterCalendarLabel(student.batch, end) } : null,
    _student: student,
    _guide: guide,
    _existing: existing,
    _about: String(row.about || "").trim().slice(0, 2000),
    // Stored only when entered: otherwise the dates keep it up to date.
    startSemester: start.entered ? start.semester : null,
  };
}

const publicResult = ({ _student, _guide, _existing, _about, ...rest }) => rest;

// Links one student. Returns { ok, message, ... }; never throws for bad input.
async function linkOne(row, actorEmail, planned, group) {
  const check = await checkRow(row, planned, group);
  if (!check.ok) return check;
  const { _student: student, _guide: guide, _existing: existing, _about: about, program, title, startSemester } = check;
  const P = PROGRAMS[program];

  // Students who never opened the program page have no registration yet.
  if (!existing) {
    try {
      await P.Registration.create({ student: student._id });
    } catch (err) {
      if (err?.code !== 11000) throw err; // created concurrently - fine
    }
  }

  const session = await mongoose.startSession();
  let request = null;
  try {
    await session.withTransaction(async () => {
      [request] = await ProgramChangeRequest.create(
        [
          {
            student: student._id,
            program,
            type: "enrollment",
            guide: guide._id,
            reason: LINK_REASON,
            enrollment: { topicName: title, topicAbout: about, message: "", proposed: false, evaluationConfig: DEFAULT_EVALUATION_CONFIG },
            status: "approved",
            history: [{ role: "UGProjects", email: actorEmail, action: "approved", remark: "Added directly by UG Projects" }],
          },
        ],
        { session }
      );
      await applyEnrollment(request, session);
      // A project that started before it was entered here keeps its real start.
      if (startSemester) {
        const registration = await P.Registration.findOne({ student: student._id }).session(session);
        await P.Project.updateOne({ _id: registration.project }, { $set: { startSemester } }, { session });
      }
    });
  } catch (err) {
    if (err instanceof RequestError) return { ...publicResult(check), ok: false, message: err.message };
    throw err;
  } finally {
    await session.endSession();
  }

  notifyOutcome(request, "approved");
  // Internal fields stay on: the bulk route needs _student for `planned`;
  // both routes strip them with publicResult before responding.
  return { ...check, message: `${P.label} project added: ${student.name} under ${guide.name}` };
}

// POST /programchange/ugprojects/link  { program, student, faculty, title, about? }
export const linkStudent = async (req, res) => {
  try {
    const result = publicResult(await linkOne(req.body || {}, req.user.email));
    return res.status(result.ok ? 200 : 400).json(result);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: "Error linking the student" });
  }
};

// POST /programchange/ugprojects/link/bulk  { group, rows: [...], dryRun?, rowNumbers? }
// Rows are handled one by one; a bad row is reported and skipped, never
// blocking the others. With dryRun nothing is written: each row gets the
// result it would get (the upload review). `rowNumbers` gives each row its
// line in the original file when the page sends only some rows (the ones the
// review marked ready), in chunks.
export const linkStudentsBulk = async (req, res) => {
  const rows = req.body?.rows;
  if (!Array.isArray(rows) || rows.length === 0) return res.status(400).json({ message: "No rows to link" });
  if (rows.length > MAX_ROWS) return res.status(400).json({ message: `At most ${MAX_ROWS} rows per upload` });

  const group = UPLOAD_GROUPS[req.body?.group] || GROUPS[req.body?.group] || null;
  const dryRun = req.body?.dryRun === true;
  const rowNumbers = Array.isArray(req.body?.rowNumbers) && req.body.rowNumbers.length === rows.length ? req.body.rowNumbers : null;

  const results = [];
  const planned = new Map();
  for (const [index, rawRow] of rows.entries()) {
    const rowNumber = Number.isInteger(rowNumbers?.[index]) ? rowNumbers[index] : index + 1;
    let row = rawRow || {};
    if (group) {
      // A one-program file doesn't need a program column.
      if (!String(row.program || "").trim() && group.programs.length === 1) row = { ...row, program: group.programs[0] };
      const program = parseProgram(row.program);
      if (program && !group.programs.includes(program)) {
        results.push({
          row: rowNumber,
          ok: false,
          message: `This file is for ${group.label} only, but this row is ${PROGRAMS[program].label}. Upload it under "All programs in one file" or in a file for ${PROGRAMS[program].label} only.`,
          program,
          programLabel: PROGRAMS[program].label,
          title: String(row.title || "").trim(),
        });
        continue;
      }
    }
    try {
      const result = dryRun ? await checkRow(row, planned, group) : await linkOne(row, req.user.email, planned, group);
      if (result.ok) planned.set(`${result._student?._id || ""}|${groupOf(result.program)}`, { row: rowNumber, program: result.program });
      results.push({ row: rowNumber, ...publicResult(result) });
    } catch (err) {
      console.error(err);
      results.push({ row: rowNumber, ok: false, message: "Server error on this row" });
    }
  }
  const ok = results.filter((r) => r.ok).length;
  return res.status(200).json({ dryRun, linked: dryRun ? 0 : ok, ready: dryRun ? ok : undefined, failed: results.length - ok, results });
};

// GET /programchange/ugprojects/link/options?q=&group=btphonors|ap - faculty
// list, plus students matching q (name, email or roll number) who can still be
// linked in that group: anyone already in a project there is left out, and
// anyone with a request under review is flagged.
export const linkOptions = async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    const group = GROUPS[req.query.group] || GROUPS.btphonors;
    const faculty = (await Faculty.find({}, "name email dept").sort({ name: 1 })).map((f) => ({ _id: f._id, name: f.name, email: f.email, dept: f.dept }));
    let students = [];
    if (q.length >= 2) {
      const re = new RegExp(escapeRegex(q), "i");
      const enrolled = (await Promise.all(group.registrations.map((R) => R.distinct("student", { project: { $ne: null } })))).flat();
      const found = await Student.find({ _id: { $nin: enrolled }, $or: [{ name: re }, { email: re }, { rollNumber: re }] }, "name email rollNumber batch")
        .sort({ name: 1 })
        .limit(20);
      const pending = new Set(
        (
          await ProgramChangeRequest.distinct("student", {
            student: { $in: found.map((s) => s._id) },
            type: "enrollment",
            program: { $in: group.programs },
            status: { $in: ENROLLMENT_OPEN },
          })
        ).map(String)
      );
      students = found.map((s) => ({ name: s.name, email: s.email, rollNumber: s.rollNumber, batch: s.batch, pending: pending.has(String(s._id)) }));
    }
    return res.status(200).json({ faculty, students });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: "Error loading options" });
  }
};
