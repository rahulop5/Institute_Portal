// One evaluation round's final marks, shared by BTP, Honors and Additional
// Project. The guide marks first, each panel evaluator marks on their own, and
// then the guide saves the final mark for the round. By default that is the
// average of the guide's and the evaluators' marks; the guide can change it.
// Saving the final marks closes the round (the next evaluation can start), and
// the guide chooses whether the student sees them now or later.

// A round is closed once its final marks are saved. Rounds released before
// `finalized` existed only carry canstudentsee.
export const isFinal = (ev) => !!(ev?.finalized || ev?.canstudentsee);

// Still open: guide marked, final marks not saved yet. For queries.
export const OPEN_ROUND = { canstudentsee: false, finalized: { $ne: true } };

const round2 = (n) => Math.round(n * 100) / 100;

// The default final mark for one student (by registration id): the average of
// the guide's mark and every submitted evaluator mark.
export function averageMark(evaluation, regId) {
  const id = String(regId);
  const guide = (evaluation.marksgiven || []).find((m) => String(m.student) === id)?.guidemarks;
  const panel = (evaluation.panelEvaluations || [])
    .filter((pe) => pe.submitted)
    .map((pe) => (pe.panelmarks || []).find((m) => String(m.student) === id)?.marks);
  const all = [guide, ...panel].filter((n) => typeof n === "number" && Number.isFinite(n));
  return all.length ? round2(all.reduce((a, b) => a + b, 0) / all.length) : null;
}

const given = (v) => typeof v === "number" || (typeof v === "string" && v.trim() !== "");

// The guide saves the final marks of a round. body: { marks: [{ studentId,
// totalgrade }], show }. A student left out of `marks` (or with no mark) gets
// the average. `show: false` keeps the marks from the student for now; they
// can be changed and shown later. Once shown they are fixed.
// `project` has students.student populated with the registration's `student`.
// Returns { status, message }.
export async function finalizeRound(project, evaluation, body = {}) {
  if (evaluation.canstudentsee) return { status: 400, message: "These marks are already shown to the student and can't be changed" };
  const pending = (evaluation.panelEvaluations || []).filter((e) => !e.submitted);
  if (pending.length) {
    return { status: 400, message: `Waiting on ${pending.length} evaluator${pending.length === 1 ? "" : "s"} to submit their marks first` };
  }
  const marks = Array.isArray(body.marks) ? body.marks : [];
  const regOf = new Map(project.students.map((s) => [String(s.student?.student), String(s.student?._id)]));
  for (const m of marks) {
    if (!regOf.has(String(m?.studentId))) return { status: 400, message: `Student ${m?.studentId} is not on this project` };
  }
  const maxMarks = evaluation.maxMarks ?? 50;
  for (const entry of evaluation.marksgiven) {
    const reg = String(entry.student);
    const mine = marks.find((m) => regOf.get(String(m.studentId)) === reg);
    const total = mine && given(mine.totalgrade) ? Number(mine.totalgrade) : averageMark(evaluation, reg);
    if (!Number.isFinite(total) || total < 0 || total > maxMarks) return { status: 400, message: `Final marks must be between 0 and ${maxMarks}` };
    entry.totalgrade = String(total);
  }
  const show = body.show !== false;
  evaluation.finalized = true;
  evaluation.canstudentsee = show;
  await evaluation.save();
  return {
    status: 200,
    message: show ? "Final marks saved and shown to the student" : "Final marks saved. The student won't see them until you choose to show them.",
  };
}
