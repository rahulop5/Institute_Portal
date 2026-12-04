// Additional Project teams: the student who proposes can name teammates by
// email. The whole team goes through the usual approval (faculty -> UG
// Projects -> Assistant Dean) and becomes one project, evaluated once per
// round with marks for each member. A teammate can also be added after
// approval, before the first evaluation, through the same reviewers
// (guide -> UG Projects -> Assistant Dean) as a "team_add" request.
import Student from "../models/feedback/Student.js";
import AP from "../models/AP.js";
import APEvaluation from "../models/APEvaluation.js";
import APRegistration from "../models/APRegistration.js";
import APFacultyRequest from "../models/APFacultyRequest.js";
import ProgramChangeRequest from "../models/ProgramChangeRequest.js";
import { normEmail, oid } from "../utils/security.js";
import { studentSemesterOn, startWindowProblem } from "../utils/semesterUtils.js";

// The proposer plus up to two teammates.
export const MAX_AP_TEAM = 3;
const OPEN = ["pending_ugprojects", "pending_assistantdean", "pending_faculty"];

// Why this student can't join (or start) an Additional Project team right
// now, or null if they can. `except` is a request id to ignore (the one being
// approved).
export async function apTeamBlock(studentId, except = null) {
  const registration = await APRegistration.findOne({ student: studentId }, "project");
  if (registration?.project) return "is already in an Additional Project";
  const notThis = except ? { _id: { $ne: except } } : {};
  const open = await ProgramChangeRequest.findOne({
    ...notThis,
    program: "ap",
    status: { $in: OPEN },
    $or: [
      { type: "enrollment", student: studentId },
      { type: "enrollment", "enrollment.teammates": studentId },
      { type: "team_add", newMember: studentId },
    ],
  });
  return open ? "is already part of an Additional Project request under review" : null;
}

// Turns the emails a student typed into teammates, or explains what's wrong.
// `existing` counts members already on the team (for adding after approval).
export async function resolveTeammates(rawEmails, self, existing = 1) {
  const emails = [...new Set((Array.isArray(rawEmails) ? rawEmails : []).map(normEmail).filter(Boolean))];
  if (emails.includes(normEmail(self.email))) return { error: "You don't need to add yourself as a teammate." };
  if (existing + emails.length > MAX_AP_TEAM) return { error: `A team can have at most ${MAX_AP_TEAM} students.` };
  const students = [];
  for (const email of emails) {
    // One answer whether the email has no account or the student can't join, so this can't be
    // used to look up who is a student or what they are doing.
    const unavailable = { error: `${email} can't be added. Check the address with your teammate; they may not be able to join an Additional Project right now.` };
    const student = await Student.findOne({ email });
    if (!student) return unavailable;
    if (startWindowProblem("ap", studentSemesterOn(student.batch, new Date()))) return unavailable;
    if (await apTeamBlock(student._id)) return unavailable;
    students.push(student);
  }
  return { students };
}

const person = (s) => (s ? { _id: s._id, name: s.name, email: s.email, rollNumber: s.rollNumber } : null);

// Proposals and requests that list this student as a teammate, for their own
// Additional Project page. `respond` says what to send to accept or decline;
// it is null once they have accepted (or for a proposal already under review).
export async function teamInvitesFor(studentId) {
  const [inboxes, reviews, adds] = await Promise.all([
    APFacultyRequest.find({ requests: { $elemMatch: { teammates: studentId, forwarded: { $ne: true } } } }).populate("faculty", "name"),
    ProgramChangeRequest.find({ type: "enrollment", program: "ap", status: { $in: OPEN }, "enrollment.teammates": studentId })
      .populate("student", "name email")
      .populate("guide", "name"),
    ProgramChangeRequest.find({ type: "team_add", program: "ap", status: "pending_member", newMember: studentId })
      .populate("student", "name email")
      .populate("guide", "name")
      .populate("project", "name"),
  ]);
  const leads = await APRegistration.find({ _id: { $in: inboxes.flatMap((d) => d.requests.map((r) => r.student)) } }).populate("student", "name email");
  const leadOf = new Map(leads.map((r) => [String(r._id), r.student]));
  return [
    ...inboxes.flatMap((doc) =>
      doc.requests
        .filter((r) => !r.forwarded && r.teammates?.some((t) => t.equals(studentId)))
        .map((r) => {
          const accepted = !r.acceptedTeammates || r.acceptedTeammates.some((t) => t.equals(studentId));
          return {
            lead: person(leadOf.get(String(r.student))), title: r.proposalTitle, faculty: doc.faculty?.name,
            status: accepted ? "with_faculty" : "awaiting_you",
            respond: accepted ? null : { kind: "proposal", facultyId: doc.faculty?._id, leadId: r.student },
          };
        })
    ),
    ...reviews.map((r) => ({ lead: person(r.student), title: r.enrollment?.topicName, faculty: r.guide?.name, status: r.status, respond: null })),
    ...adds.map((r) => ({
      lead: person(r.student), title: r.project?.name, faculty: r.guide?.name, status: "awaiting_you",
      respond: { kind: "team_add", requestId: r._id },
    })),
  ];
}

// The invited student accepts or declines. Returns { status, message }.
// Declining a proposal takes them off it; declining a team_add closes it.
// Accepting a team_add sends it on to the guide.
export async function respondToInvite(student, body) {
  const accept = body?.accept === true;
  if (body?.accept !== true && body?.accept !== false) return { status: 400, message: "Say whether you accept" };

  if (body.kind === "team_add") {
    const requestId = oid(body.requestId);
    if (!requestId) return { status: 400, message: "Invalid request" };
    const request = await ProgramChangeRequest.findOne({ _id: requestId, type: "team_add", status: "pending_member", newMember: student._id });
    if (!request) return { status: 404, message: "Invitation not found" };
    if (accept) {
      const block = await apTeamBlock(student._id);
      if (block) return { status: 400, message: `You ${block.replace(/^is /, "are ")}.` };
      request.status = "pending_faculty";
    } else {
      request.status = "rejected";
    }
    request.history.push({ role: "Student", email: student.email, action: accept ? "approved" : "rejected", remark: accept ? "Agreed to join" : "Declined to join" });
    await request.save();
    return { status: 200, message: accept ? "Accepted. Your request now goes to the guide." : "Invitation declined", request, sentOn: accept };
  }

  if (body.kind === "proposal") {
    const facultyId = oid(body.facultyId);
    const leadId = oid(body.leadId);
    if (!facultyId || !leadId) return { status: 400, message: "Invalid request" };
    const match = { faculty: facultyId, requests: { $elemMatch: { student: leadId, teammates: student._id, forwarded: { $ne: true } } } };
    if (accept) {
      const block = await apTeamBlock(student._id);
      if (block) return { status: 400, message: `You ${block.replace(/^is /, "are ")}.` };
      const r = await APFacultyRequest.updateOne(match, { $addToSet: { "requests.$[r].acceptedTeammates": student._id } }, { arrayFilters: [{ "r.student": leadId }] });
      if (!r.matchedCount) return { status: 404, message: "Invitation not found" };
      return { status: 200, message: "Accepted. The faculty member can send the proposal on once everyone has agreed." };
    }
    const r = await APFacultyRequest.updateOne(match, {
      $pull: { "requests.$[r].teammates": student._id, "requests.$[r].acceptedTeammates": student._id },
    }, { arrayFilters: [{ "r.student": leadId }] });
    if (!r.matchedCount) return { status: 404, message: "Invitation not found" };
    // Keep the proposer's own copy of the proposal in step.
    await APRegistration.updateOne(
      { _id: leadId },
      { $pull: { "requests.$[r].teammates": student._id } },
      { arrayFilters: [{ "r.faculty": facultyId }] }
    );
    return { status: 200, message: "Invitation declined. You've been taken off the proposal." };
  }
  return { status: 400, message: "Invalid request" };
}

// Team members as people, for pages.
export async function teammatesOf(ids = []) {
  if (!ids.length) return [];
  const students = await Student.find({ _id: { $in: ids } }, "name email rollNumber");
  return students.map(person);
}

// Puts every member of an approved team onto the new project. Runs inside the
// approval transaction; `members` are Student ids other than the proposer.
export async function joinTeam(project, members, session, exceptRequest) {
  for (const studentId of members) {
    const block = await apTeamBlock(studentId, exceptRequest);
    if (block) {
      const s = await Student.findById(studentId, "name");
      throw Object.assign(new Error(`${s?.name || "A teammate"} ${block}`), { status: 400 });
    }
    let registration = await APRegistration.findOne({ student: studentId }).session(session);
    if (!registration) [registration] = await APRegistration.create([{ student: studentId }], { session });
    project.students.push({ student: registration._id });
    registration.project = project._id;
    registration.requests = [];
    await registration.save({ session });
    // Their own proposals elsewhere are no longer needed.
    await APFacultyRequest.updateMany({ "requests.student": registration._id }, { $pull: { requests: { student: registration._id } } }, { session });
  }
  await project.save({ session });
}

// Why a team member can't ask to add someone right now, or null.
export async function addTeammateProblem(project) {
  if (project.status !== "active") return "Teammates can only be added to a project in progress.";
  if (await APEvaluation.exists({ projectRef: project._id })) return "Teammates can only be added before the first evaluation.";
  if (project.students.length >= MAX_AP_TEAM) return `A team can have at most ${MAX_AP_TEAM} students.`;
  if (await ProgramChangeRequest.exists({ type: "team_add", project: project._id, status: { $in: [...OPEN, "pending_member"] } }))
    return "A teammate request for this project is already under review.";
  return null;
}

// Final approval of a "team_add" request: the new member joins the project.
export async function applyTeamAdd(request, session) {
  const project = await AP.findById(request.project).session(session);
  if (!project) throw Object.assign(new Error("The project no longer exists"), { status: 400 });
  if (project.status !== "active") throw Object.assign(new Error("The project is no longer in progress"), { status: 400 });
  if (await APEvaluation.exists({ projectRef: project._id }).session(session))
    throw Object.assign(new Error("The first evaluation has already happened, so no one can join now"), { status: 400 });
  if (project.students.length >= MAX_AP_TEAM) throw Object.assign(new Error(`The team already has ${MAX_AP_TEAM} students`), { status: 400 });
  await joinTeam(project, [request.newMember], session, request._id);
}
