import { authMiddleware } from "../controllers/authController.js";
import Admin from "../models/Admin.js";

// Server-side twin of the frontend's VITE_HIDE_PROGRAMS switch. BTP, Honors,
// Additional Project, Meetings and Program Change are closed to everyone
// except the allowed login emails, so their APIs can't be called directly
// while the pages are hidden. Closed unless HIDE_PROGRAMS=false (set that in a
// local .env to work on these modules). Allowed: the UG Projects office and
// the Assistant Dean (by role, which the login check confirms against the
// database), the Dean (an Admin with isDean), prod.admin, and the comma-separated emails in
// PROGRAMS_ALLOWED_EMAILS. Data is not touched.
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

const DEFAULT_ALLOWED = ["prod.admin@iiits.in"];
const ALLOWED_ROLES = ["UGProjects", "AssistantDean"];

// Read per request: index.js loads .env after the imports.
function allowedEmails() {
  const extra = (process.env.PROGRAMS_ALLOWED_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return [...DEFAULT_ALLOWED, ...extra];
}

export const hiddenProgramsGate = (req, res, next) => {
  if (process.env.HIDE_PROGRAMS === "false") return next();
  // Same login check as every route; then only allowed roles and emails get through.
  return authMiddleware(req, res, async () => {
    if (ALLOWED_ROLES.includes(req.user?.role)) return next();
    const email = String(req.user?.email || "").toLowerCase();
    if (allowedEmails().includes(email)) return next();
    try {
      if (req.user?.role === "Admin" && (await Admin.exists({ email, isDean: true }))) return next();
    } catch (err) {
      console.error("Hidden programs check failed:", err);
      return res.status(500).json({ message: "Something went wrong. Please try again." });
    }
    return res.status(404).json({ message: "Not found" });
  });
};
