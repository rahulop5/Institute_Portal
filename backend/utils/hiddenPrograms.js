import { authMiddleware } from "../controllers/authController.js";

// Server-side twin of the frontend's VITE_HIDE_PROGRAMS switch. BTP, Honors,
// Additional Project, Meetings and Program Change are closed to everyone
// except the allowed logins, so their APIs can't be called directly while the
// pages are hidden. Closed unless HIDE_PROGRAMS=false (set that in a local
// .env to work on these modules). Allowed: the UG Projects office only (by
// role, which the login check confirms against the database), so they can add
// and look after projects before anyone else sees them; plus the
// comma-separated emails in PROGRAMS_ALLOWED_EMAILS. Everyone else, the
// Assistant Dean and the Dean included, gets a 404. Data is not touched:
// whatever UG Projects enters shows up for students, guides and the Assistant
// Dean once the programs are opened to them.
export const HIDDEN_PROGRAM_PATHS = [
  "/student/btp",
  "/staff/btp",
  "/faculty/btp",
  "/student/honors",
  "/faculty/honors",
  "/student/ap",
  "/faculty/ap",
  "/student/meetings",
  "/faculty/meetings",
  "/admin/meetings",
  "/programchange",
];

const ALLOWED_ROLES = ["UGProjects"];

// Read per request: index.js loads .env after the imports.
function allowedEmails() {
  const extra = (process.env.PROGRAMS_ALLOWED_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return extra;
}

export const hiddenProgramsGate = (req, res, next) => {
  if (process.env.HIDE_PROGRAMS === "false") return next();
  // Same login check as every route; then only allowed roles and emails get through.
  return authMiddleware(req, res, () => {
    if (ALLOWED_ROLES.includes(req.user?.role)) return next();
    const email = String(req.user?.email || "").toLowerCase();
    if (allowedEmails().includes(email)) return next();
    return res.status(404).json({ message: "Not found" });
  });
};

// While the programs are hidden, students and faculty can't open them, so they
// get no program emails either (a project UG Projects adds now is not announced).
export const programsHidden = () => process.env.HIDE_PROGRAMS !== "false";
