import { oid } from "../utils/security.js";
import { projectStartSemester, projectEndSemester, semesterCalendarLabel, studentSemesterOn, startWindowProblem, startSemesterProblem } from "../utils/semesterUtils.js";
import { REVIEW_OPEN, ALL_OPEN, ASSISTANT_DEAN_STAGES, nextStatus, firstStatus } from "../utils/requestStages.js";
import mongoose from "mongoose";
import Student from "../models/feedback/Student.js";
import Faculty from "../models/Faculty.js";
import UGProjects from "../models/UGProjects.js";
import AssistantDean from "../models/AssistantDean.js";
import BTP from "../models/BTP.js";
import Honors from "../models/Honors.js";
import BTPRegistration from "../models/BTPRegistration.js";
import HonorsRegistration from "../models/HonorsRegistration.js";
import APRegistration from "../models/APRegistration.js";
import BTPEvaluation from "../models/BTPEvaluation.js";
import HonorsEvaluation from "../models/HonorsEvaluation.js";
import AP from "../models/AP.js";
import APEvaluation from "../models/APEvaluation.js";
import ProgramChangeRequest from "../models/ProgramChangeRequest.js";
import { RequestError, applyEnrollment, closeEnrollment, notifyOutcome, honorsStartSemester } from "./enrollmentController.js";
import { notifyProgramChangeReceived, notifyRequestOutcome } from "../utils/programChangeMailer.js";
import { isFinal } from "../utils/evaluationRounds.js";

const PROGRAMS = {
  btp: { label: "BTP", model: "BTP", Project: BTP, Registration: BTPRegistration, Evaluation: BTPEvaluation, semesters: 2, credits: 4 },
  honors: { label: "Honors", model: "Honors", Project: Honors, Registration: HonorsRegistration, Evaluation: HonorsEvaluation, semesters: 4, credits: 8 },
};
const OTHER_PROGRAM = { btp: "honors", honors: "btp" };
// Enrollment requests also cover Additional Projects, which have no drop / switch.
const PROGRAM_LABELS = { btp: "BTP", honors: "Honors", ap: "Additional Project" };
const DEFAULT_EVALUATION_CONFIG = [{ maxMarks: 50 }, { maxMarks: 50 }];

// Who approves what, and in which order: utils/requestStages.js.
const OPEN_STATUSES = REVIEW_OPEN;
// What the student who made a request sees as still open (and can withdraw).
const STUDENT_OPEN_STATUSES = ALL_OPEN;
// The two reviewers, and the statuses each one's queue holds.
const REVIEWERS = {
  assistantdean: { role: "AssistantDean", statuses: ASSISTANT_DEAN_STAGES },
  faculty: { role: "Faculty", statuses: ["pending_faculty"] },
};
// Every project model, for edits and requests that can touch any of them.
const PROJECT_SOURCES = {
  BTP: { program: "btp", label: "BTP", Project: BTP, Registration: BTPRegistration, Evaluation: BTPEvaluation },
  Honors: { program: "honors", label: "Honors", Project: Honors, Registration: HonorsRegistration, Evaluation: HonorsEvaluation },
  AP: { program: "ap", label: "Additional Project", Project: AP, Registration: APRegistration, Evaluation: APEvaluation },
};
const sourceOfProgram = (program) => Object.values(PROJECT_SOURCES).find((s) => s.program === program);
// Request types UG Projects starts themselves (the student didn't ask).
const startedByUGProjects = (request) => request.history?.[0]?.role === "UGProjects";


const GUIDE_CHANGE_REASON = "Current guide is no longer available on campus";

// Updates a project's topic and records who changed it.
function setTopic(project, name, about, actor) {
  project.name = name;
  project.about = about || "";
  project.topicHistory.push({ name, about: about || "", role: actor.role, email: actor.email, at: new Date() });
}

function evaluationsPerSemester(project) {
  return (project.evaluationConfig?.length ? project.evaluationConfig : DEFAULT_EVALUATION_CONFIG).length;
}

// Every program the student currently has a project in - at most one, since
// BTP and Honors are mutually exclusive (enforced on topic approval).
async function findEnrollments(studentId) {
  const enrollments = [];
  for (const program of Object.keys(PROGRAMS)) {
    const registration = await PROGRAMS[program].Registration.findOne({ student: studentId }).populate({
      path: "project",
      populate: { path: "guide", select: "name email" },
    });
    if (registration?.project) enrollments.push({ program, registration, project: registration.project });
  }
  return enrollments;
}

// The student's semester context for a project: the semester it started in
// and the one they're in now (both null if their batch is unknown).
async function semesterContext(student, program, project) {
  const evaluations = await PROGRAMS[program].Evaluation.find({ projectRef: project._id }, "time");
  return {
    startSemester: projectStartSemester(student.batch, project, evaluations),
    currentSemester: studentSemesterOn(student.batch, new Date()),
  };
}

// What the student may request, and why not when they can't. A switch that
// continues the project keeps its original start semester, so the other
// program must be allowed to start then; a fresh start begins now.
function requestOptions(program, project, { startSemester, currentSemester }) {
  const target = OTHER_PROGRAM[program];
  const targetLabel = PROGRAMS[target].label;
  // A finished BTP can still be extended into Honors.
  const switchable = project.status === "active" || (program === "btp" && project.status === "completed");
  const closed = `Not available for a completed ${PROGRAMS[program].label} project.`;

  const continueProblem = !switchable
    ? closed
    : startWindowProblem(target, startSemester) &&
      `${startWindowProblem(target, startSemester)} Your ${PROGRAMS[program].label} started in Semester ${startSemester}.`;
  // BTP -> Honors keeps the BTP marks either way, so even a new Honors topic
  // counts from when the BTP started. Honors -> BTP has no new-topic option:
  // it always continues the project, keeping the first 2 semesters.
  const freshProblem = !switchable
    ? closed
    : program === "btp"
    ? continueProblem
    : `Switching to ${targetLabel} keeps your current project; there is no new topic option.`;

  return {
    allowed: {
      drop: project.status === "active",
      switch: !continueProblem || !freshProblem,
      // Only when the current guide has left the institute.
      guide_change: project.status === "active",
      topic_change: project.status === "active",
    },
    switchModes: { continue: !continueProblem, fresh: !freshProblem },
    reasons: {
      drop: project.status === "active" ? null : closed,
      switch: continueProblem && freshProblem ? continueProblem : null,
      continue: continueProblem || null,
      fresh: freshProblem || null,
      guide_change: project.status === "active" ? null : closed,
      topic_change: project.status === "active" ? null : closed,
    },
  };
}

function programSummary(program) {
  const { label, credits, semesters } = PROGRAMS[program];
  return { program, label, credits, semesters };
}

function formatRequest(request) {
  return {
    _id: request._id,
    program: request.program,
    programLabel: PROGRAM_LABELS[request.program],
    targetLabel: request.type === "switch" ? PROGRAMS[OTHER_PROGRAM[request.program]].label : null,
    newGuide: request.newGuide ? { name: request.newGuide.name, email: request.newGuide.email } : null,
    newTopic: request.newTopic?.name ? { name: request.newTopic.name, about: request.newTopic.about } : null,
    // enrollment: the topic request on its way to becoming a project
    enrollment: request.enrollment?.topicName
      ? {
          topicName: request.enrollment.topicName,
          topicAbout: request.enrollment.topicAbout,
          message: request.enrollment.message,
          proposed: !!request.enrollment.proposed,
          evaluationConfig: (request.enrollment.evaluationConfig || []).map((slot) => ({ maxMarks: slot.maxMarks })),
        }
      : null,
    type: request.type,
    switchMode: request.switchMode || null,
    reason: request.reason,
    status: request.status,
    history: request.history,
    createdAt: request.createdAt,
    student: request.student
      ? { name: request.student.name, email: request.student.email, rollNumber: request.student.rollNumber }
      : null,
    guide: request.guide ? { name: request.guide.name, email: request.guide.email } : null,
    project: request.project ? { _id: request.project._id, name: request.project.name } : null,
    projectModel: request.projectModel || null,
    // "UGProjects" for a guide change or removal UG Projects asked for.
    startedBy: request.history?.[0]?.role || "Student",
  };
}

// What a student sees of a request: the same fields, but the reviewers in its history are
// named only by role, so staff email addresses don't reach students.
function formatRequestForStudent(request) {
  return {
    ...formatRequest(request),
    history: (request.history || []).map((h) => ({ role: h.role, action: h.action, remark: h.remark, at: h.at })),
  };
}

function populateRequest(query) {
  return query
    .populate("student", "name email rollNumber")
    .populate("guide", "name email")
    .populate("newGuide", "name email")
    .populate("project", "name evaluationConfig");
}

// The project's evaluation rounds, oldest first. Marks are only included once
// released to the student, matching what the BTP/Honors pages show.
async function evaluationsFor(program, projectId) {
  const evaluations = await PROGRAMS[program].Evaluation.find({ projectRef: projectId }).sort({ time: 1 });
  return evaluations.map((ev) => {
    const entry = ev.marksgiven?.[0];
    // Final marks count once the guide has saved them, whether or not the
    // student has been shown them yet.
    const marks = isFinal(ev) ? Number(entry?.totalgrade ?? entry?.guidemarks) : NaN;
    return {
      time: ev.time,
      maxMarks: ev.maxMarks ?? 50,
      released: ev.canstudentsee,
      finalized: isFinal(ev),
      marks: Number.isFinite(marks) ? marks : null,
    };
  });
}

// Reviewers see how far the project has got, so they know what a switch
// would carry over.
async function withEvaluationSummary(request) {
  return {
    ...formatRequest(request),
    evaluations: {
      done: request.project ? await (request.program === "ap" ? APEvaluation : PROGRAMS[request.program].Evaluation).countDocuments({ projectRef: request.project._id }) : 0,
      perSemester: request.project ? evaluationsPerSemester(request.project) : DEFAULT_EVALUATION_CONFIG.length,
    },
  };
}

// ---------- Student ----------

export const getStudentProgramChange = async (req, res) => {
  try {
    const student = await Student.findOne({ email: req.user.email });
    if (!student) return res.status(404).json({ message: "Student not found" });

    const enrollments = await findEnrollments(student._id);
    // Topic requests on their way to becoming a project show on the BTP / Honors pages instead.
    const requests = await populateRequest(ProgramChangeRequest.find({ student: student._id, type: { $nin: ["enrollment", "delete"] } }).sort({ createdAt: -1 }));
    const openRequests = requests.filter((r) => STUDENT_OPEN_STATUSES.includes(r.status));
    // Topic changes wait on the guide alongside any other request.
    const isTopicChange = (r) => r.type === "topic_change";

    const programs = await Promise.all(
      enrollments.map(async ({ program, project }) => {
        const openRequest = openRequests.find((r) => r.program === program && !isTopicChange(r));
        const pendingTopicChange = openRequests.find((r) => r.program === program && isTopicChange(r));
        return {
          ...programSummary(program),
          target: programSummary(OTHER_PROGRAM[program]),
          project: { _id: project._id, name: project.name, about: project.about, status: project.status },
          guide: project.guide ? { name: project.guide.name, email: project.guide.email } : null,
          evaluationsPerSemester: evaluationsPerSemester(project),
          evaluations: await evaluationsFor(program, project._id),
          ...(await (async () => {
            const context = await semesterContext(student, program, project);
            const options = requestOptions(program, project, context);
            // One topic change at a time: wait for the guide's answer.
            if (pendingTopicChange) {
              options.allowed.topic_change = false;
              options.reasons.topic_change = "Your guide hasn't answered your last topic change yet.";
            }
            return { ...context, ...options };
          })()),
          openRequest: openRequest ? formatRequestForStudent(openRequest) : null,
          pendingTopicChange: pendingTopicChange ? formatRequestForStudent(pendingTopicChange) : null,
        };
      })
    );

    return res.status(200).json({
      programs,
      pastRequests: requests.filter((r) => !openRequests.includes(r)).map(formatRequestForStudent),
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: "Error loading program change details" });
  }
};

export const createProgramChangeRequest = async (req, res) => {
  try {
    // A topic change is a program change request that goes straight to the guide.
    if (req.body.type === "topic_change") {
      req.body = { program: req.body.program, name: req.body.newTopic?.name, about: req.body.newTopic?.about };
      return updateTopicAsStudent(req, res);
    }
    const { program, type, switchMode, newGuideId, newTopic } = req.body;
    // A guide change always has the same reason, so the student doesn't type one.
    const reason = type === "guide_change" ? GUIDE_CHANGE_REASON : req.body.reason;
    if (!PROGRAMS[program]) return res.status(400).json({ message: "Choose BTP or Honors" });
    if (!["drop", "switch", "guide_change"].includes(type)) return res.status(400).json({ message: "Choose a change to request" });
    if (type === "switch" && !["continue", "fresh"].includes(switchMode)) {
      return res.status(400).json({ message: "Choose whether to continue your project or start fresh" });
    }
    if (type === "guide_change" && newTopic && !newTopic.name?.trim()) {
      return res.status(400).json({ message: "Enter a title for the new topic" });
    }
    if (!reason?.trim()) return res.status(400).json({ message: "A reason is required" });

    const student = await Student.findOne({ email: req.user.email });
    if (!student) return res.status(404).json({ message: "Student not found" });

    const { label } = PROGRAMS[program];
    const enrollment = (await findEnrollments(student._id)).find((e) => e.program === program);
    if (!enrollment) return res.status(400).json({ message: `You are not on a ${label} project` });

    const open = await ProgramChangeRequest.findOne({
      student: student._id,
      program,
      type: { $nin: ["topic_change", "delete"] },
      status: { $in: OPEN_STATUSES },
    });
    if (open) {
      return res.status(400).json({
        message: startedByUGProjects(open) ? `UG Projects has a ${label} guide change open for your project` : `You already have an open ${label} request`,
      });
    }

    const { project } = enrollment;
    const options = requestOptions(program, project, await semesterContext(student, program, project));
    if (!options.allowed[type]) {
      return res.status(400).json({ message: options.reasons[type] || `This change isn't available for your ${label} project` });
    }
    if (type === "switch" && !options.switchModes[switchMode]) {
      return res.status(400).json({ message: options.reasons[switchMode] });
    }

    let newGuide = null;
    if (type === "guide_change") {
      newGuide = await Faculty.findById(newGuideId);
      if (!newGuide) return res.status(400).json({ message: "Choose a faculty member to propose as your new guide" });
      if (newGuide._id.equals(project.guide._id)) return res.status(400).json({ message: "Choose a different faculty member from your current guide" });
    }

    const request = await ProgramChangeRequest.create({
      student: student._id,
      program,
      type,
      switchMode: type === "switch" ? switchMode : undefined,
      project: project._id,
      projectModel: PROGRAMS[program].model,
      guide: project.guide._id,
      newGuide: newGuide?._id,
      newTopic: type === "guide_change" && newTopic ? { name: newTopic.name.trim(), about: newTopic.about?.trim() } : undefined,
      reason: reason.trim(),
      status: firstStatus(type),
      history: [{ role: "Student", email: req.user.email, action: "submitted" }],
    });
    notifyProgramChangeReceived(request, request.status);

    const to = type === "guide_change" ? newGuide.name : "your guide";
    return res.status(201).json({ message: `Request sent to ${to}. The Assistant Dean Academics approves it after them.`, requestId: request._id });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: "Error submitting request" });
  }
};

export const withdrawProgramChangeRequest = async (req, res) => {
  try {
    const requestId = oid(req.body.requestId);
    if (!requestId) return res.status(400).json({ message: "Request ID required" });

    const student = await Student.findOne({ email: req.user.email });
    if (!student) return res.status(404).json({ message: "Student not found" });

    const request = await ProgramChangeRequest.findOneAndUpdate(
      { _id: requestId, student: student._id, status: { $in: STUDENT_OPEN_STATUSES }, "history.0.role": "Student" },
      {
        $set: { status: "withdrawn" },
        $push: { history: { role: "Student", email: req.user.email, action: "withdrawn" } },
      }
    );
    if (!request) return res.status(400).json({ message: "No open request to withdraw" });
    if (request.type === "enrollment") await closeEnrollment(request, "withdrawn");

    return res.status(200).json({ message: "Request withdrawn" });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: "Error withdrawing request" });
  }
};

// ---------- Reviewers (Faculty, Assistant Dean) ----------

// reviewer: "faculty" or "assistantdean". Faculty see requests for projects
// they guide, and guide changes that propose them as the new guide.
export const listForReviewer = (reviewer) => async (req, res) => {
  try {
    const { role, statuses } = REVIEWERS[reviewer];
    const scope = {};
    if (role === "Faculty") {
      const faculty = await Faculty.findOne({ email: req.user.email });
      if (!faculty) return res.status(404).json({ message: "Faculty not found" });
      scope.$or = [
        { type: { $ne: "guide_change" }, guide: faculty._id },
        { type: "guide_change", newGuide: faculty._id },
      ];
    }

    const [pending, history] = await Promise.all([
      populateRequest(ProgramChangeRequest.find({ ...scope, status: { $in: statuses } }).sort({ createdAt: 1 })),
      populateRequest(
        ProgramChangeRequest.find({ ...scope, history: { $elemMatch: { role, action: { $in: ["approved", "rejected"] } } }, status: { $nin: statuses } }).sort({ updatedAt: -1 })
      ),
    ]);

    return res.status(200).json({
      pending: await Promise.all(pending.map(withEvaluationSummary)),
      history: history.map(formatRequest),
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: "Error loading requests" });
  }
};

export const decideForReviewer = (reviewer) => async (req, res) => {
  const { role, statuses } = REVIEWERS[reviewer];
  const { decision } = req.body;
  const requestId = oid(req.body.requestId);
  const remark = typeof req.body.remark === "string" ? req.body.remark.slice(0, 2000) : undefined;
  if (!requestId) return res.status(400).json({ message: "Request ID required" });
  if (!["approve", "reject"].includes(decision)) return res.status(400).json({ message: "Decision must be approve or reject" });
  if (decision === "reject" && !remark?.trim()) return res.status(400).json({ message: "A reason is required to reject" });

  const entry = {
    role,
    email: req.user.email,
    action: decision === "approve" ? "approved" : "rejected",
    remark: remark?.trim() || undefined,
  };

  try {
    const request = await ProgramChangeRequest.findById(requestId).populate("guide", "email").populate("newGuide", "email");
    if (!request) return res.status(404).json({ message: "Request not found" });
    if (!statuses.includes(request.status)) return res.status(400).json({ message: "This request is no longer waiting on you" });
    const stage = request.status;
    const next = nextStatus(request, role);
    const update = { $set: { status: decision === "approve" ? next : "rejected" }, $push: { history: entry } };

    // A guide change is decided by the proposed new guide, everything else by the current one.
    const decider = request.type === "guide_change" ? request.newGuide : request.guide;
    if (role === "Faculty" && decider?.email !== req.user.email) {
      return res.status(403).json({ message: "Only the faculty member this request is addressed to can decide it" });
    }

    // Matching on the expected status makes a double click or a second
    // reviewer acting on the same request a no-op instead of a double move.
    if (decision === "reject" || next !== "approved") {
      const updated = await ProgramChangeRequest.findOneAndUpdate({ _id: request._id, status: stage }, update, { new: true });
      if (!updated) return res.status(400).json({ message: "This request is no longer waiting on you" });
      if (decision === "reject" && updated.type === "enrollment") {
        await closeEnrollment(updated, "rejected");
        notifyOutcome(updated, "rejected", { rejectedBy: role, remark: entry.remark });
      }
      if (decision === "reject") notifyRequestOutcome(updated, "rejected");
      // `updated` already includes this approval in its history, which is the trail the next reviewer sees.
      if (decision === "approve") notifyProgramChangeReceived(updated, next);
      return res.status(200).json({ message: decision === "approve" ? "Request approved and forwarded" : "Request rejected" });
    }

    // Final approval: the request and the project change land together.
    const session = await mongoose.startSession();
    let applied = null;
    try {
      await session.withTransaction(async () => {
        applied = await ProgramChangeRequest.findOneAndUpdate({ _id: request._id, status: stage }, update, { session, new: true });
        if (!applied) throw new RequestError("This request is no longer waiting on you");
        await applyRequest(applied, session);
      });
    } finally {
      await session.endSession();
    }
    if (applied?.type === "enrollment") notifyOutcome(applied, "approved");
    else if (applied) notifyRequestOutcome(applied, "approved");
    return res.status(200).json({ message: "Request approved and applied" });
  } catch (err) {
    if (err instanceof RequestError || err.status === 400) return res.status(400).json({ message: err.message });
    console.error(err);
    return res.status(500).json({ message: "Error deciding request" });
  }
};

// ---------- Applying an approved request ----------

async function applyRequest(request, session) {
  if (request.type === "enrollment") return applyEnrollment(request, session);
  if (request.type === "delete") return applyRemoval(request, session);
  const from = PROGRAMS[request.program] || sourceOfProgram(request.program);
  const project = await from.Project.findById(request.project).session(session);
  if (!project || !["active", "completed"].includes(project.status)) {
    throw new RequestError(`This ${from.label} project is no longer open`);
  }
  if (request.type === "topic_change") {
    if (project.status !== "active") throw new RequestError(`This ${from.label} project is no longer active`);
    const student = await Student.findById(request.student).session(session);
    setTopic(project, request.newTopic.name, request.newTopic.about, { role: "Student", email: student.email });
    await project.save({ session });
    return;
  }
  if (request.type === "guide_change") {
    // Same project, new guide - every evaluation so far keeps counting.
    project.guide = request.newGuide;
    project.evaluators = project.evaluators.filter((e) => !e.evaluator.equals(request.newGuide));
    if (request.newTopic?.name) {
      const newGuide = await Faculty.findById(request.newGuide).session(session);
      setTopic(project, request.newTopic.name, request.newTopic.about, { role: "Faculty", email: newGuide.email });
    }
    await project.save({ session });
    return;
  }

  const registration = await from.Registration.findOne({ student: request.student }).session(session);

  if (request.type === "switch" && request.switchMode === "continue") {
    await carryProjectOver(request, project, registration, session);
  }

  // Marks stay in the database for now - what to do with a dropped
  // student's marks is still to be decided.
  project.status = request.type === "drop" ? "dropped" : "switched";
  await project.save({ session });
  if (registration) {
    registration.project = null;
    await registration.save({ session });
  }
}

// Recreates the project in the other program with the same topic, guide and
// evaluators, carrying over evaluations that fit the new program's length -
// all of them for BTP -> Honors, only Sem 1-2 for Honors -> BTP.
async function carryProjectOver(request, project, fromRegistration, session) {
  const to = PROGRAMS[OTHER_PROGRAM[request.program]];
  const from = PROGRAMS[request.program];

  let toRegistration = await to.Registration.findOne({ student: request.student }).session(session);
  if (toRegistration?.project) throw new RequestError(`Student already has a ${to.label} project`);
  if (!toRegistration) {
    [toRegistration] = await to.Registration.create([{ student: request.student }], { session });
  }

  const [newProject] = await to.Project.create(
    [
      {
        name: project.name,
        about: project.about,
        studentbatch: project.studentbatch,
        students: [{ student: toRegistration._id }],
        guide: project.guide,
        evaluators: project.evaluators.map((e) => ({ evaluator: e.evaluator })),
        updates: project.updates.map((u) => ({ update: u.update, remark: u.remark, time: u.time })),
        topicHistory: project.topicHistory.map((t) => ({ name: t.name, about: t.about, role: t.role, email: t.email, at: t.at })),
        status: "active",
        evaluationConfig: (project.evaluationConfig?.length ? project.evaluationConfig : DEFAULT_EVALUATION_CONFIG).map(
          (slot) => ({ maxMarks: slot.maxMarks })
        ),
      },
    ],
    { session }
  );
  toRegistration.project = newProject._id;
  await toRegistration.save({ session });

  const keep = evaluationsPerSemester(project) * to.semesters;
  const evaluations = (await from.Evaluation.find({ projectRef: project._id }).sort({ time: 1 }).session(session)).slice(0, keep);
  // Marks reference the student's registration, which differs per program.
  const studentRef = (id) => (fromRegistration && id.equals(fromRegistration._id) ? toRegistration._id : id);

  if (evaluations.length) {
    await to.Evaluation.insertMany(
      evaluations.map((ev) => ({
        projectRef: newProject._id,
        time: ev.time,
        canstudentsee: ev.canstudentsee,
        finalized: ev.finalized,
        remark: ev.remark,
        maxMarks: ev.maxMarks,
        resources: ev.resources.map((r) => ({ resourceURL: r.resourceURL })),
        marksgiven: ev.marksgiven.map((m) => ({ student: studentRef(m.student), guidemarks: m.guidemarks, totalgrade: m.totalgrade })),
        panelEvaluations: ev.panelEvaluations.map((pe) => ({
          evaluator: pe.evaluator,
          submitted: pe.submitted,
          submittedAt: pe.submittedAt,
          remark: pe.remark,
          panelmarks: pe.panelmarks.map((pm) => ({ student: studentRef(pm.student), marks: pm.marks })),
        })),
      })),
      { session }
    );
  }
}

// ---------- Topic edits (no approval needed) ----------

// A topic change is agreed between student and guide, so the student, the
// guide or UG Projects can update it directly. The project and its
// evaluations stay the same.
function validTopic(body) {
  const name = body.name?.trim();
  if (!name) return null;
  return { name, about: body.about?.trim() || "" };
}

// A student's topic edit goes to their guide, who approves it before it
// takes effect (see applyRequest). Guides and UG Projects edit directly.
export const updateTopicAsStudent = async (req, res) => {
  try {
    const topic = validTopic(req.body);
    if (!topic) return res.status(400).json({ message: "Enter a topic title" });
    if (!PROGRAMS[req.body.program]) return res.status(400).json({ message: "Choose BTP or Honors" });

    const student = await Student.findOne({ email: req.user.email });
    if (!student) return res.status(404).json({ message: "Student not found" });
    const enrollment = (await findEnrollments(student._id)).find((e) => e.program === req.body.program);
    if (!enrollment || enrollment.project.status !== "active") {
      return res.status(400).json({ message: "You don't have an active project to update" });
    }
    const { project } = enrollment;
    if (topic.name === project.name && topic.about === (project.about || "")) {
      return res.status(400).json({ message: "That is already your topic" });
    }

    const waiting = await ProgramChangeRequest.findOne({
      student: student._id,
      program: req.body.program,
      type: "topic_change",
      status: { $in: OPEN_STATUSES },
    });
    if (waiting) return res.status(400).json({ message: "Your guide hasn't responded to your last topic change yet" });

    const topicRequest = await ProgramChangeRequest.create({
      student: student._id,
      program: req.body.program,
      type: "topic_change",
      project: project._id,
      projectModel: PROGRAMS[req.body.program].model,
      guide: project.guide._id,
      newTopic: topic,
      reason: "Topic change",
      status: "pending_faculty",
      history: [{ role: "Student", email: req.user.email, action: "submitted" }],
    });
    notifyProgramChangeReceived(topicRequest, "pending_faculty");
    return res.status(201).json({ message: "Sent to your guide for approval" });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: "Error requesting topic change" });
  }
};

// role: "Faculty" (only for projects they guide) or "UGProjects" (any project).
export const updateTopicAsStaff = (role) => async (req, res) => {
  try {
    const topic = validTopic(req.body);
    if (!topic) return res.status(400).json({ message: "Enter a topic title" });
    const config = Object.values(PROGRAMS).find((p) => p.model === req.body.projectModel);
    if (!config || !req.body.projectId) return res.status(400).json({ message: "Project required" });

    const project = await config.Project.findById(req.body.projectId).populate("guide", "email");
    if (!project) return res.status(404).json({ message: "Project not found" });
    if (role === "Faculty" && project.guide?.email !== req.user.email) {
      return res.status(403).json({ message: "Only the project's guide can update its topic" });
    }
    if (project.status !== "active") return res.status(400).json({ message: "Only active projects can be updated" });

    setTopic(project, topic.name, topic.about, { role, email: req.user.email });
    await project.save();
    return res.status(200).json({ message: "Topic updated" });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: "Error updating topic" });
  }
};

// Every BTP / Honors / Additional Project on campus - who is doing it, under
// which faculty member. `statuses` limits which projects are listed; null
// lists all of them.
const listProjects = (statuses) => async (req, res) => {
  try {
    const rows = [];
    const sources = [...Object.entries(PROGRAMS).map(([program, config]) => [program, config.label, config.model, config.Project]), ["ap", "Additional Project", "AP", AP]];
    for (const [program, programLabel, projectModel, Project] of sources) {
      const projects = await Project.find(statuses ? { status: { $in: statuses } } : {})
        .populate("guide", "name email")
        .populate({ path: "students.student", populate: { path: "student", select: "name email rollNumber batch" } });
      for (const project of projects) {
        const student = project.students[0]?.student?.student;
        const team = project.students.map((s) => s.student?.student).filter(Boolean);
        rows.push({
          _id: project._id,
          program,
          programLabel,
          projectModel,
          status: project.status,
          name: project.name,
          about: project.about,
          guide: project.guide ? { name: project.guide.name, email: project.guide.email } : null,
          student: student ? { name: student.name, email: student.email, rollNumber: student.rollNumber, batch: student.batch } : null,
          team: team.map((s) => ({ name: s.name, rollNumber: s.rollNumber })),
          lastTopicChange: project.topicHistory?.at(-1) || null,
        });
      }
    }
    rows.sort((a, b) => (a.student?.name || "").localeCompare(b.student?.name || ""));
    return res.status(200).json({ projects: rows });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: "Error loading projects" });
  }
};

// UG Projects and the Assistant Dean see current and finished projects. Topics
// can be edited for active BTP / Honors projects (UG Projects only, in the UI).
export const listProjectsForUGProjects = listProjects(["active", "completed"]);

// Admins see every project, including dropped and discontinued ones. A
// switched one is left out: the project carries on in the other program and
// is listed there, so showing both would list the student twice. The switch
// itself is on the Dean's Program Change page.
export const listAllProjects = listProjects(["active", "completed", "dropped", "discontinued"]);

// The Dean's log: every request (new projects, topic and guide changes, drops
// and switches) with each step, who took it and when, newest first.
export const listAllRequests = async (req, res) => {
  try {
    const requests = await populateRequest(ProgramChangeRequest.find({}).sort({ createdAt: -1 }));
    const emails = [...new Set(requests.flatMap((r) => r.history.map((h) => h.email)))];
    const people = await Promise.all(
      [Faculty, UGProjects, AssistantDean, Student].map((Model) => Model.find({ email: { $in: emails } }, "name email"))
    );
    const names = new Map(people.flat().map((p) => [p.email, p.name]));
    return res.status(200).json({
      requests: requests.map((r) => ({
        ...formatRequest(r),
        updatedAt: r.updatedAt,
        history: r.history.map((h) => ({ role: h.role, name: names.get(h.email) || h.email, action: h.action, remark: h.remark, at: h.at })),
      })),
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: "Error loading program changes" });
  }
};

// One project's full picture for UG Projects and the Assistant Dean: who is
// doing it, under whom, every evaluation round with the marks given (released
// or not), and the progress updates.
export const getProjectDetail = async (req, res) => {
  try {
    const sources = {
      BTP: { Project: BTP, Evaluation: BTPEvaluation, program: "btp" },
      Honors: { Project: Honors, Evaluation: HonorsEvaluation, program: "honors" },
      AP: { Project: AP, Evaluation: APEvaluation, program: "ap" },
    };
    const source = sources[req.query.model];
    if (!source || !req.query.id) return res.status(400).json({ message: "Project required" });

    const project = await source.Project.findById(req.query.id)
      .populate("guide", "name email dept")
      .populate("evaluators.evaluator", "name email")
      .populate({ path: "students.student", populate: { path: "student", select: "name email rollNumber batch" } });
    if (!project) return res.status(404).json({ message: "Project not found" });

    const evaluations = await source.Evaluation.find({ projectRef: project._id })
      .sort({ time: 1 })
      .populate("panelEvaluations.evaluator", "name email");
    const student = project.students[0]?.student?.student;
    const number = (v) => (Number.isFinite(Number(v)) && v !== undefined && v !== null && v !== "" ? Number(v) : null);

    return res.status(200).json({
      project: {
        _id: project._id,
        program: source.program,
        name: project.name,
        about: project.about,
        status: project.status,
        guide: project.guide ? { name: project.guide.name, email: project.guide.email, dept: project.guide.dept } : null,
        evaluators: project.evaluators.map((e) => ({ name: e.evaluator?.name, email: e.evaluator?.email })),
        student: student ? { name: student.name, email: student.email, rollNumber: student.rollNumber, batch: student.batch } : null,
        team: project.students.map((s) => s.student?.student).filter(Boolean).map((s) => ({ name: s.name, rollNumber: s.rollNumber })),
        ...(() => {
          const start = projectStartSemester(student?.batch, project, evaluations);
          const end = projectEndSemester(source.program, start);
          return {
            startSemester: start,
            endSemester: end,
            startTerm: semesterCalendarLabel(student?.batch, start),
            endTerm: semesterCalendarLabel(student?.batch, end),
            // Entered by UG Projects rather than worked out from the dates.
            startEntered: !!project.startSemester,
          };
        })(),
        guideId: project.guide?._id || null,
        detailHistory: (project.detailHistory || []).map((d) => ({ field: d.field, from: d.from, to: d.to, role: d.role, at: d.at })),
        // A change on its way through the reviewers, so UG Projects doesn't start a second one.
        pending: await (async () => {
          const open = await ProgramChangeRequest.findOne({ project: project._id, status: { $in: ALL_OPEN } }).populate("newGuide", "name");
          return open ? { _id: open._id, type: open.type, status: open.status, newGuide: open.newGuide?.name || null, startedBy: open.history?.[0]?.role } : null;
        })(),
        evaluationsPerSemester: (project.evaluationConfig?.length || DEFAULT_EVALUATION_CONFIG.length),
        updates: [...(project.updates || [])].sort((a, b) => new Date(b.time) - new Date(a.time)).map((u) => ({ update: u.update, time: u.time })),
        topicHistory: (project.topicHistory || []).map((t) => ({ name: t.name, role: t.role, at: t.at })),
      },
      evaluations: evaluations.map((ev) => {
        const entry = ev.marksgiven?.[0];
        return {
          time: ev.time,
          maxMarks: ev.maxMarks ?? 50,
          released: !!ev.canstudentsee,
          finalized: isFinal(ev),
          remark: ev.remark || null,
          guideMarks: number(entry?.guidemarks),
          finalMarks: isFinal(ev) ? number(entry?.totalgrade ?? entry?.guidemarks) : null,
          panel: (ev.panelEvaluations || []).map((p) => ({
            name: p.evaluator?.name,
            submitted: !!p.submitted,
            marks: number(p.panelmarks?.[0]?.marks),
            remark: p.remark || null,
          })),
          // Teams: each member's final mark (marksgiven is per member).
          finals: project.students.length > 1
            ? project.students.map((s) => {
                const m = ev.marksgiven.find((g) => String(g.student) === String(s.student?._id));
                return { name: s.student?.student?.name, marks: isFinal(ev) ? number(m?.totalgrade ?? m?.guidemarks) : null };
              })
            : null,
        };
      }),
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: "Error loading project" });
  }
};

// Which of BTP / Honors the student currently has a project in (null if
// neither), so the sidebar can hide the program they're not part of.
export const getStudentEnrollment = async (req, res) => {
  try {
    const student = await Student.findOne({ email: req.user.email });
    if (!student) return res.status(404).json({ message: "Student not found" });
    const [enrollment] = await findEnrollments(student._id);
    const semester = studentSemesterOn(student.batch, new Date());
    const ap = await APRegistration.findOne({ student: student._id, project: { $ne: null } });
    const program = enrollment?.program || null;
    // Why each program can't be opened right now (null = available). The
    // sidebar shows these as locked items with the reason instead of hiding them.
    const locks = {
      btp: program === "honors" ? "You're enrolled in Honors, so BTP isn't available." : program === "btp" ? null : startWindowProblem("btp", semester),
      honors: program === "btp" ? "You're enrolled in BTP, so Honors isn't available." : program === "honors" ? null : startWindowProblem("honors", await honorsStartSemester(student)),
      ap: ap ? null : startWindowProblem("ap", semester),
    };
    return res.status(200).json({ program, semester, hasAP: !!ap, locks });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: "Error loading enrollment" });
  }
};

// Faculty a student can propose as a new guide.
export const listFacultyForStudent = async (req, res) => {
  try {
    const faculty = await Faculty.find({}, "name email dept").sort({ name: 1 });
    return res.status(200).json({ faculty: faculty.map((f) => ({ _id: f._id, name: f.name, email: f.email, dept: f.dept })) });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: "Error loading faculty" });
  }
};

// ---------- UG Projects ----------
// UG Projects no longer approves requests. They follow every request, edit a
// confirmed project's details directly, and start two kinds of request that
// go through the usual reviewers: a guide change (proposed new guide, then the
// Assistant Dean) and removing a project (the Assistant Dean).

// Every request, open or closed, with where it stands. Read-only.
export const listForUGProjects = async (req, res) => {
  try {
    const [open, closed] = await Promise.all([
      populateRequest(ProgramChangeRequest.find({ status: { $in: ALL_OPEN } }).sort({ createdAt: 1 })),
      populateRequest(ProgramChangeRequest.find({ status: { $nin: ALL_OPEN } }).sort({ updatedAt: -1 }).limit(500)),
    ]);
    return res.status(200).json({
      pending: await Promise.all(open.map(withEvaluationSummary)),
      history: closed.map(formatRequest),
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: "Error loading requests" });
  }
};

// Loads the project a UG Projects action is about, from { projectModel, projectId }.
async function projectFor(body) {
  const source = PROJECT_SOURCES[body?.projectModel];
  const id = oid(body?.projectId);
  if (!source || !id) throw new RequestError("Project required");
  const project = await source.Project.findById(id).populate("guide", "name email");
  if (!project) throw new RequestError("Project not found");
  const registrations = await source.Registration.find({ _id: { $in: project.students.map((s) => s.student) } });
  const student = registrations[0] ? await Student.findById(registrations[0].student) : null;
  return { source, project, registrations, student };
}

const cleanReason = (value) => (typeof value === "string" ? value.trim().slice(0, 2000) : "");

async function openRequestOn(projectId, types) {
  return ProgramChangeRequest.findOne({ project: projectId, type: { $in: types }, status: { $in: ALL_OPEN } });
}

const sendError = (res, err, fallback) => {
  if (err instanceof RequestError) return res.status(400).json({ message: err.message });
  console.error(err);
  return res.status(500).json({ message: fallback });
};

// Statuses UG Projects can set directly. Dropped / switched / removed only
// ever come from an approved request.
const EDITABLE_STATUSES = ["active", "completed", "discontinued"];

// POST /programchange/ugprojects/project/edit
// { projectModel, projectId, name, about, startSemester (number or null), status }
export const editProjectAsUGProjects = async (req, res) => {
  try {
    const { source, project, registrations, student } = await projectFor(req.body);
    if (!EDITABLE_STATUSES.includes(project.status)) {
      return res.status(400).json({ message: "Only projects that are in progress, completed or discontinued can be edited" });
    }
    const actor = { role: "UGProjects", email: req.user.email };
    const changes = [];

    const topic = validTopic(req.body);
    if (!topic) return res.status(400).json({ message: "Enter a project title" });
    if (topic.name.length > 200) return res.status(400).json({ message: "Project title is too long (200 characters max)" });
    if (topic.name !== project.name || topic.about !== (project.about || "")) {
      setTopic(project, topic.name, topic.about.slice(0, 2000), actor);
      changes.push("title");
    }

    if (req.body.startSemester !== undefined) {
      const value = req.body.startSemester === null || req.body.startSemester === "" ? null : Number(req.body.startSemester);
      const problem = value === null ? null : startSemesterProblem(source.program, value, student?.batch);
      if (problem) return res.status(400).json({ message: problem });
      if ((project.startSemester || null) !== value) {
        project.detailHistory.push({ field: "startSemester", from: String(project.startSemester ?? "auto"), to: String(value ?? "auto"), ...actor });
        project.startSemester = value ?? undefined;
        changes.push("start semester");
      }
    }

    const status = req.body.status;
    if (status !== undefined && status !== project.status) {
      if (!EDITABLE_STATUSES.includes(status)) return res.status(400).json({ message: "Choose In progress, Completed or Discontinued" });
      const ids = registrations.map((r) => r._id);
      if (status === "discontinued") {
        // Like a guide stopping: the students are free to start another project.
        await source.Registration.updateMany({ _id: { $in: ids }, project: project._id }, { $set: { project: null } });
      } else if (project.status === "discontinued") {
        // Reopening: every student must still be free.
        for (const reg of registrations) {
          const name = (await Student.findById(reg.student, "name"))?.name || "A student";
          if (reg.project && !reg.project.equals(project._id)) return res.status(400).json({ message: `${name} is already in another ${source.label} project` });
          const otherProgram = OTHER_PROGRAM[source.program];
          if (otherProgram && (await PROGRAMS[otherProgram].Registration.exists({ student: reg.student, project: { $ne: null } }))) {
            return res.status(400).json({ message: `${name} is already in ${otherProgram === "btp" ? "a BTP" : "an Honors"} project` });
          }
        }
        await source.Registration.updateMany({ _id: { $in: ids } }, { $set: { project: project._id } });
      }
      project.detailHistory.push({ field: "status", from: project.status, to: status, ...actor });
      project.status = status;
      changes.push("status");
    }

    if (!changes.length) return res.status(400).json({ message: "Nothing to save: no details were changed" });
    await project.save();
    return res.status(200).json({ message: `Saved: ${changes.join(", ")}` });
  } catch (err) {
    return sendError(res, err, "Error saving the project");
  }
};

// POST /programchange/ugprojects/guide  { projectModel, projectId, newGuideId, newTopic?, reason }
// Starts a guide change for the student: the proposed guide accepts, then the
// Assistant Dean approves.
export const requestGuideChangeAsUGProjects = async (req, res) => {
  try {
    const reason = cleanReason(req.body.reason);
    if (!reason) return res.status(400).json({ message: "A reason is required" });
    const { source, project, student } = await projectFor(req.body);
    if (project.status !== "active") return res.status(400).json({ message: "Only a project in progress can move to a new guide" });
    if (!student) return res.status(400).json({ message: "This project has no student" });
    const newGuide = await Faculty.findById(oid(req.body.newGuideId));
    if (!newGuide) return res.status(400).json({ message: "Choose the new guide" });
    if (newGuide._id.equals(project.guide._id)) return res.status(400).json({ message: "Choose a different faculty member from the current guide" });
    const newTopic = req.body.newTopic?.name?.trim() ? { name: req.body.newTopic.name.trim().slice(0, 200), about: req.body.newTopic.about?.trim().slice(0, 2000) } : undefined;

    // One change at a time per project, whoever asked for it.
    const open = await openRequestOn(project._id, ["drop", "switch", "guide_change", "delete"]);
    if (open) return res.status(400).json({ message: "This project already has a change waiting for a decision. See Requests." });

    const request = await ProgramChangeRequest.create({
      student: student._id,
      program: source.program,
      type: "guide_change",
      project: project._id,
      projectModel: Object.keys(PROJECT_SOURCES).find((k) => PROJECT_SOURCES[k] === source),
      guide: project.guide._id,
      newGuide: newGuide._id,
      newTopic,
      reason,
      status: firstStatus("guide_change"),
      history: [{ role: "UGProjects", email: req.user.email, action: "submitted", remark: reason }],
    });
    notifyProgramChangeReceived(request, request.status);
    return res.status(201).json({ message: `Sent to ${newGuide.name}. The Assistant Dean Academics approves it after them.` });
  } catch (err) {
    return sendError(res, err, "Error requesting the guide change");
  }
};

// POST /programchange/ugprojects/remove  { projectModel, projectId, reason }
// Asks the Assistant Dean to remove a project entered by mistake.
export const requestRemovalAsUGProjects = async (req, res) => {
  try {
    const reason = cleanReason(req.body.reason);
    if (!reason) return res.status(400).json({ message: "A reason is required" });
    const { source, project, student } = await projectFor(req.body);
    if (project.status === "removed") return res.status(400).json({ message: "This project has already been removed" });
    if (!student) return res.status(400).json({ message: "This project has no student" });
    if (await openRequestOn(project._id, ["delete"])) return res.status(400).json({ message: "Removing this project is already waiting for the Assistant Dean" });

    const request = await ProgramChangeRequest.create({
      student: student._id,
      program: source.program,
      type: "delete",
      project: project._id,
      projectModel: Object.keys(PROJECT_SOURCES).find((k) => PROJECT_SOURCES[k] === source),
      guide: project.guide._id,
      reason,
      status: firstStatus("delete"),
      history: [{ role: "UGProjects", email: req.user.email, action: "submitted", remark: reason }],
    });
    notifyProgramChangeReceived(request, request.status);
    return res.status(201).json({ message: "Sent to the Assistant Dean Academics for approval" });
  } catch (err) {
    return sendError(res, err, "Error requesting the removal");
  }
};

// POST /programchange/ugprojects/withdraw  { requestId } - a guide change or
// removal UG Projects asked for, while it is still open.
export const withdrawAsUGProjects = async (req, res) => {
  try {
    const requestId = oid(req.body.requestId);
    if (!requestId) return res.status(400).json({ message: "Request ID required" });
    const request = await ProgramChangeRequest.findOneAndUpdate(
      { _id: requestId, status: { $in: REVIEW_OPEN }, "history.0.role": "UGProjects" },
      { $set: { status: "withdrawn" }, $push: { history: { role: "UGProjects", email: req.user.email, action: "withdrawn" } } }
    );
    if (!request) return res.status(400).json({ message: "No open request of yours to withdraw" });
    return res.status(200).json({ message: "Request withdrawn" });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: "Error withdrawing the request" });
  }
};

// Final approval of a removal: the project is closed as "removed" and its
// students are free to start again. Evaluations stay in the database.
async function applyRemoval(request, session) {
  const source = PROJECT_SOURCES[request.projectModel];
  const project = await source.Project.findById(request.project).session(session);
  if (!project || project.status === "removed") throw new RequestError("This project has already been removed");
  project.detailHistory.push({ field: "status", from: project.status, to: "removed", role: "AssistantDean", email: request.history.at(-1)?.email || "" });
  project.status = "removed";
  await project.save({ session });
  await source.Registration.updateMany(
    { _id: { $in: project.students.map((s) => s.student) }, project: project._id },
    { $set: { project: null } },
    { session }
  );
  // Anything else still open on this project can no longer happen.
  await ProgramChangeRequest.updateMany(
    { project: project._id, _id: { $ne: request._id }, status: { $in: ALL_OPEN } },
    { $set: { status: "rejected" }, $push: { history: { role: "AssistantDean", email: request.history.at(-1)?.email || "", action: "rejected", remark: "The project was removed" } } },
    { session }
  );
}
