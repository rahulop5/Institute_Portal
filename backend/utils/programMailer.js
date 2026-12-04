import nodemailer from "nodemailer";
import Student from "../models/feedback/Student.js";
import Faculty from "../models/Faculty.js";
import { programsHidden } from "./hiddenPrograms.js";

// Emails the student and their guide when a topic request becomes a project
// (or is turned down). Best effort: a mail problem never blocks the approval.
// Set PROGRAM_EMAILS=off to disable (used when testing against dummy accounts).
// Nothing is sent while the programs are hidden (HIDE_PROGRAMS).
let transporter = null;
const getTransporter = () => {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      service: "gmail",
      auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS },
    });
  }
  return transporter;
};

const esc = (s = "") =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const ROLE_LABEL = { UGProjects: "UG Projects", AssistantDean: "the Assistant Dean Academics", Faculty: "the guide" };

export async function notifyEnrollment(request, outcome, { rejectedBy, remark } = {}) {
  if (programsHidden() || process.env.PROGRAM_EMAILS === "off" || !process.env.EMAIL_USER || !process.env.EMAIL_PASS) return;
  const [student, guide] = await Promise.all([Student.findById(request.student), Faculty.findById(request.guide)]);
  const to = [student?.email, guide?.email].filter(Boolean);
  if (!to.length) return;

  const topic = request.enrollment?.topicName || "the project";
  // "BTP project", "Honors project", but "Additional Project" on its own.
  const program = { btp: "BTP", honors: "Honors", ap: "Additional Project" }[request.program] || "BTP";
  const project = request.program === "ap" ? program : `${program} project`;
  const approved = outcome === "approved";
  // A project UG Projects entered for a student already working with the guide.
  const addedByUGProjects = request.history?.[0]?.role === "UGProjects";
  const who = `${esc(student?.name || "The student")} is working under ${esc(guide?.name || "the guide")}`;
  const subject = !approved
    ? `${program} request not approved: ${topic}`
    : addedByUGProjects
      ? `${project} added: ${topic}`
      : `${project} approved: ${topic}`;
  const line = !approved
    ? `The ${program} request for <b>${esc(topic)}</b> was not approved by ${esc(ROLE_LABEL[rejectedBy] || "a reviewer")}.${remark ? ` Reason: ${esc(remark)}` : ""}`
    : addedByUGProjects
      ? `UG Projects has added the ${project} <b>${esc(topic)}</b> to the portal. ${who}, and the project is now open on both of their pages, where its evaluations will appear.`
      : `The ${project} <b>${esc(topic)}</b> has been approved. ${who.replace("is working", "is now working")}, and the project is open on both of their pages.`;

  await getTransporter().sendMail({
    from: process.env.EMAIL_USER,
    to,
    subject,
    html: `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#222"><p>${line}</p><p style="color:#666">IIITS Institute Portal</p></div>`,
  });
}
