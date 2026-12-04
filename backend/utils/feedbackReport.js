// Builds the downloadable feedback report (Excel / PDF are made in the browser
// from this JSON). Read-only: nothing here changes feedback data.
import Analytics from "../models/feedback/Analytics.js";
import Enrollment from "../models/feedback/Enrollment.js";
import { protectCourseStats } from "./feedbackPrivacy.js";

const round2 = (n) => (typeof n === "number" ? parseFloat(n.toFixed(2)) : null);

// Analytics for several faculty, with what a report needs populated.
export async function loadReportAnalytics(facultyIds) {
  return Analytics.find({ faculty: { $in: facultyIds } })
    .populate({ path: "courses.course", select: "name code semester department ug" })
    .populate({ path: "courses.questions.question", select: "text order type" })
    .lean();
}

// Enrolled-student count per course id (one query for all courses).
export async function enrollmentCounts(courseIds) {
  if (courseIds.length === 0) return new Map();
  const rows = await Enrollment.aggregate([
    { $match: { course: { $in: courseIds } } },
    { $group: { _id: "$course", n: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [r._id.toString(), r.n]));
}

// The Analytics.courses entries of one faculty member that go in the report.
// `keepCourse(course)` lets a department head limit a faculty member from
// another department to the courses taught in the head's departments.
export function reportCourses(analytics, semester, keepCourse = () => true) {
  return (analytics?.courses || []).filter(
    (c) => c.course && c.course.semester === semester && keepCourse(c.course)
  );
}

// One course: per-question scores (with text) and all comments with the
// writer's average rating, as on the course statistics page.
export function buildCourseReport(c, enrolled) {
  const rating = c.questions
    .filter((q) => q.question && q.question.type === "rating")
    .sort((a, b) => (a.question.order ?? 0) - (b.question.order ?? 0));
  const averages = rating.map((q) => q.average).filter((a) => typeof a === "number");
  const avgscore = averages.length ? averages.reduce((a, b) => a + b, 0) / averages.length : 0;
  const textOf = (order) =>
    (c.questions.find((q) => q.question?.order === order)?.textResponses || []).map((r) => ({
      text: r.text,
      score: r.score ?? null,
    }));
  // Comments are shuffled the same way as on screen.
  const { feedback } = protectCourseStats({ feedback: { faculty: textOf(16), course: textOf(17) } });

  return {
    courseId: c.course._id,
    name: c.course.name,
    code: c.course.code,
    semester: c.course.semester,
    department: c.course.department,
    ug: c.course.ug,
    avgscore: round2(avgscore),
    submitted: c.totalResponses || 0,
    enrolled: enrolled ?? null,
    questions: rating.map((q) => ({
      qno: q.question.order,
      text: q.question.text,
      average: round2(q.average),
      min: round2(q.min),
      max: round2(q.max),
      responseCount: q.responseCount || 0,
    })),
    comments: feedback,
  };
}

// One faculty member's report for a semester. `courses` come from reportCourses.
export function buildFacultyReport(faculty, courses, semester, enrolledMap) {
  const built = courses.map((c) => buildCourseReport(c, enrolledMap.get(c.course._id.toString())));
  const avg = built.length ? built.reduce((s, c) => s + c.avgscore, 0) / built.length : 0;
  return {
    faculty: {
      id: faculty._id,
      name: faculty.name,
      email: faculty.email,
      department: faculty.dept,
      empNo: faculty.emp_no,
    },
    semester,
    avgscore: round2(avg),
    totalResponses: built.reduce((s, c) => s + c.submitted, 0),
    courses: built,
  };
}
