import fs from "fs";
import csv from "csv-parser";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import Course from "../../models/feedback/Course.js";
import Faculty from "../../models/Faculty.js";
import User from "../../models/User.js";
import Student from "../../models/feedback/Student.js";
import Enrollment from "../../models/feedback/Enrollment.js";
import Question from "../../models/feedback/Question.js";
import Analytics from "../../models/feedback/Analytics.js";
import Feedback from "../../models/feedback/Feedback.js";
import Admin from "../../models/Admin.js";
import BTP from "../../models/BTP.js";
import Honors from "../../models/Honors.js";
import AP from "../../models/AP.js";
import BTPEvaluation from "../../models/BTPEvaluation.js";
import HonorsEvaluation from "../../models/HonorsEvaluation.js";
import APEvaluation from "../../models/APEvaluation.js";
import BTPTopic from "../../models/BTPTopic.js";
import HonorsTopic from "../../models/HonorsTopic.js";
import APFacultyRequest from "../../models/APFacultyRequest.js";
import APRegistration from "../../models/APRegistration.js";
import MeetingSlot from "../../models/MeetingSlot.js";
import MeetingRequestLog from "../../models/MeetingRequestLog.js";
import ProgramChangeRequest from "../../models/ProgramChangeRequest.js";
import BTPRegistration from "../../models/BTPRegistration.js";
import HonorsRegistration from "../../models/HonorsRegistration.js";
import { getCurrentSemester, getCalendarSemester, getPreviousSemester, sortSemestersDesc, pickFacultySemester, isValidSemesterCode } from "../../utils/semesterUtils.js";
import { loadReportAnalytics, enrollmentCounts, reportCourses, buildFacultyReport } from "../../utils/feedbackReport.js";
import { canManageRecords, canControlFeedback, sendTemporaryStudentPassword, sendLoginEmailChangedNotice } from "../authController.js";
import FeedbackConfig from "../../models/feedback/FeedbackConfig.js";
import { protectCourseStats } from "../../utils/feedbackPrivacy.js";

// A random password nobody knows; the account is claimed through "Forgot password".
// Low bcrypt cost is fine: 192 random bits can't be guessed, and bulk uploads stay fast.

const unusablePassword = () => bcrypt.hash(crypto.randomBytes(24).toString("base64url"), 6);

//dashboard
// Every semester code that has courses, newest first.
async function sortedSemesters() {
  const all = await Course.distinct("semester");
  return all.sort((a, b) => {
    const yearA = parseInt(a.substring(1), 10);
    const yearB = parseInt(b.substring(1), 10);
    if (yearA !== yearB) return yearB - yearA;
    return a.charAt(0) === "M" ? -1 : 1;
  });
}

// A department head (HOD) covers only some departments; the Dean, staff and
// super-admins cover all of them. For an HOD, a faculty member's own department
// decides what they see: every course a faculty member of their department
// teaches, with only that faculty member's ratings (a course shared with
// another department's faculty is split by faculty). Course.department and
// the students enrolled don't matter.
const isHod = (admin) =>
  !Course.schema.path("department").enumValues.every((d) => admin.departments.includes(d));

// Retired faculty: kept in the database (their past feedback stays), but left
// out of faculty lists and pickers and can't be assigned to a course again.
// They still appear in a semester where they taught a course.
// Listed by Faculty _id.
const RETIRED_FACULTY_IDS = ["6943cf63a076b3ca92a4c4cc"];
const isRetired = (faculty) => !!faculty?._id && RETIRED_FACULTY_IDS.includes(String(faculty._id));
const retiredMessage = (list) =>
  `${list.map((f) => f.name || f.email).join(", ")} ${list.length === 1 ? "has" : "have"} retired and can't be assigned to a course.`;

// Semester courses taught by at least one faculty member of these departments.
async function courseFilterForHod(departments, semester) {
  const facultyIds = await Faculty.distinct("_id", { dept: { $in: departments } });
  return { semester, faculty: { $in: facultyIds } };
}

// Students enrolled in one semester's courses, split by whether they have
// submitted that semester's feedback (other semesters don't count). HODs only
// get the courses their department's faculty teach.
export const adminDashboardStudent = async (req, res) => {
  try {
    const semester = req.query.semester || getCurrentSemester();

    // Students' names, emails and who has submitted are shown only for the admin's own
    // departments. The Dean and super-admins oversee every department.
    const adminFn = await Admin.findOne({ email: req.user.email }).lean();
    if (!adminFn) {
      return res.status(404).json({ message: "Admin profile not found" });
    }
    const courseFilter = isHod(adminFn)
      ? await courseFilterForHod(adminFn.departments, semester)
      : { semester };

    const courses = await Course.find(courseFilter)
      .select("name code ug department")
      .lean();
    const enrollments = await Enrollment.find({
      course: { $in: courses.map((c) => c._id) },
    })
      .select("student course")
      .lean();

    // student id -> ids of their courses this semester
    const coursesByStudent = new Map();
    for (const e of enrollments) {
      const id = e.student.toString();
      if (!coursesByStudent.has(id)) coursesByStudent.set(id, []);
      coursesByStudent.get(id).push(e.course.toString());
    }

    const students = await Student.find({ _id: { $in: [...coursesByStudent.keys()] } })
      .select("name email rollNumber batch department")
      .lean();

    const submittedFeedbacks = await Feedback.find({ semester, submitted: true })
      .select("student")
      .lean();
    const submittedIds = new Set(submittedFeedbacks.map((f) => f.student.toString()));

    const submittedStudents = [];
    const unsubmittedStudents = [];
    for (const student of students) {
      const row = { ...student, courseIds: coursesByStudent.get(student._id.toString()) || [] };
      if (submittedIds.has(student._id.toString())) submittedStudents.push(row);
      else unsubmittedStudents.push(row);
    }

    return res.status(200).json({
      currentSemester: semester,
      availableSemesters: await sortedSemesters(),
      courses: courses.map((c) => ({
        id: c._id,
        name: c.name,
        code: c.code,
        ug: c.ug,
        department: c.department,
      })),
      totalStudents: students.length,
      totalSubmitted: submittedStudents.length,
      totalUnsubmitted: unsubmittedStudents.length,
      submittedStudents,
      unsubmittedStudents,
    });
  } catch (err) {
    console.error("Error fetching admin student dashboard:", err);
    return res.status(500).json({
      message: "Error fetching student dashboard",
    });
  }
};

// HODs: only faculty of their departments, with every course they teach.
// Everyone else: faculty of the admin's departments, plus faculty from other
// departments who teach a course in them this semester (only those courses count).
async function facultyInScope(adminFn, semester) {
  const adminDept = adminFn.departments || [];
  if (isHod(adminFn)) return Faculty.find({ dept: { $in: adminDept } }).lean();
  const teachingHere = await Course.distinct("faculty", {
    department: { $in: adminDept },
    semester,
  });
  return Faculty.find({
    $or: [{ dept: { $in: adminDept } }, { _id: { $in: teachingHere } }],
  }).lean();
}

// A department head sees a faculty member from another department only for
// the courses taught in the head's departments.
const courseFilterFor = (adminDept, faculty) =>
  adminDept.includes(faculty.dept) ? () => true : (course) => adminDept.includes(course.department);

// Downloadable feedback report (Excel/PDF are made in the browser).
// ?facultyId= gives one faculty member; without it, every faculty member in
// the admin's scope who has a course that semester. Staff never get ratings.
const feedbackReport = (single) => async (req, res) => {
  try {
    const adminFn = await Admin.findOne({ email: req.user.email }).lean();
    if (!adminFn) {
      return res.status(404).json({ message: "Admin profile not found" });
    }
    if (adminFn.isStaff) {
      return res.status(403).json({ message: "Access denied: Staff members cannot view faculty ratings." });
    }
    const semester = req.query.semester || getCurrentSemester();
    if (typeof semester !== "string" || !isValidSemesterCode(semester)) {
      return res.status(400).json({ message: "Invalid semester" });
    }
    const adminDept = adminFn.departments || [];

    let faculties;
    if (single) {
      const { facultyId } = req.query;
      if (typeof facultyId !== "string" || !mongoose.isValidObjectId(facultyId)) {
        return res.status(400).json({ message: "facultyId is required" });
      }
      const faculty = await Faculty.findById(facultyId).lean();
      if (!faculty) {
        return res.status(404).json({ message: "Faculty not found" });
      }
      // Same rule as viewFaculty, checked before any feedback is loaded.
      // HODs only get faculty of their own departments.
      if (
        !adminDept.includes(faculty.dept) &&
        (isHod(adminFn) ||
          !(await Course.exists({ faculty: faculty._id, department: { $in: adminDept } })))
      ) {
        return res.status(403).json({ message: "Access denied: Faculty belongs to another department" });
      }
      faculties = [faculty];
    } else {
      faculties = await facultyInScope(adminFn, semester);
    }

    const analyticsList = await loadReportAnalytics(faculties.map((f) => f._id));
    const analyticsOf = new Map(analyticsList.map((a) => [a.faculty.toString(), a]));
    const picked = faculties.map((f) => ({
      faculty: f,
      courses: reportCourses(analyticsOf.get(f._id.toString()), semester, courseFilterFor(adminDept, f)),
    }));
    const enrolled = await enrollmentCounts(picked.flatMap((p) => p.courses.map((c) => c.course._id)));

    const reports = picked
      // The all-faculty file lists only faculty with feedback that semester.
      .filter((p) => single || p.courses.length > 0)
      .map((p) => buildFacultyReport(p.faculty, p.courses, semester, enrolled))
      .sort((a, b) => a.faculty.department.localeCompare(b.faculty.department) || a.faculty.name.localeCompare(b.faculty.name));

    return res.status(200).json({ semester, generatedAt: new Date().toISOString(), reports });
  } catch (err) {
    console.error("Error building feedback report:", err);
    return res.status(500).json({ message: "Error building feedback report" });
  }
};
export const facultyFeedbackReportAdmin = feedbackReport(true);
export const allFacultyFeedbackReport = feedbackReport(false);

export const adminDashboardFaculty = async (req, res) => {
  try {
    // Get logged-in admin details
    const adminEmail = req.user.email;
    const adminFn = await Admin.findOne({ email: adminEmail });
    if (!adminFn) {
      return res.status(404).json({ message: "Admin profile not found" });
    }
    const adminDept = adminFn.departments;

    // Determine semester filter
    const semesterFilter = req.query.semester || getCurrentSemester();

    const faculties = await facultyInScope(adminFn, semesterFilter);

    // Courses each faculty member teaches this semester, for the course and
    // year filters. Faculty from another department only list courses in the
    // admin's departments.
    const semesterCourses = await Course.find({
      semester: semesterFilter,
      faculty: { $in: faculties.map((f) => f._id) },
    })
      .select("name code ug department faculty")
      .lean();
    // Each course carries its own score and response count (null/0 when it has
    // no feedback record yet), so the page can recompute a faculty member's
    // numbers for just the courses a filter picks.
    const coursesOf = (faculty, stats = new Map()) =>
      semesterCourses
        .filter((c) => c.faculty.some((id) => id.equals(faculty._id)))
        .filter((c) => adminDept.includes(faculty.dept) || adminDept.includes(c.department))
        .map((c) => {
          const st = stats.get(c._id.toString());
          return {
            id: c._id,
            name: c.name,
            code: c.code,
            ug: c.ug,
            department: c.department,
            counted: !!st,
            score: st ? st.avg : null,
            responses: st ? st.responses : 0,
          };
        });

    if (!faculties || faculties.length === 0) {
      return res
        .status(200)
        .json({ message: "No faculties found", faculties: [] });
    }

    const result = [];
    // HODs and the Dean only see faculty teaching this semester; staff and the
    // super-admins (who add faculty) see everyone.
    const hideIdle = !canManageRecords(adminFn);

    // For each faculty, gather analytics
    for (const faculty of faculties) {
      const ownDept = adminDept.includes(faculty.dept);
      if ((hideIdle || isRetired(faculty)) && coursesOf(faculty).length === 0) continue;
      const analytics = await Analytics.findOne({ faculty: faculty._id })
        .populate({
          path: "courses.course",
          select: "name code semester department",
        })
        .populate({
          path: "courses.questions.question",
          select: "type",
        })
        .lean();

      if (!analytics || analytics.courses.length === 0) {
        result.push({
          id: faculty._id,
          name: faculty.name,
          email: faculty.email,
          department: faculty.dept,
          empNo: faculty.emp_no,
          outsideDept: !ownDept,
          avgscore: 0,
          impress: 0,
          coursestaught: 0,
          courses: coursesOf(faculty),
        });
        continue;
      }

      let totalAvg = 0;
      let totalCourses = 0;
      let totalImpressions = 0;
      const courseStats = new Map();

      for (const c of analytics.courses) {
        if (!c.course) continue;
        // Filter by semester if the course has semester info
        if (semesterFilter && c.course.semester && c.course.semester !== semesterFilter) continue;
        // Faculty from another department: only their courses in this admin's departments
        if (!ownDept && !adminDept.includes(c.course.department)) continue;

        const qAverages = c.questions
          .filter((q) => q.question && q.question.type === "rating")
          .map((q) => q.average);
        const validAverages = qAverages.filter((a) => typeof a === "number");
        const courseAvg =
          validAverages.length > 0
            ? validAverages.reduce((a, b) => a + b, 0) / validAverages.length
            : 0;

        totalCourses++;
        totalAvg += courseAvg;
        totalImpressions += c.totalResponses;
        courseStats.set(c.course._id.toString(), {
          avg: parseFloat(courseAvg.toFixed(2)),
          responses: c.totalResponses,
        });
      }

      const overallAvg = totalCourses > 0 ? totalAvg / totalCourses : 0;

      result.push({
        id: faculty._id,
        name: faculty.name,
        email: faculty.email,
        department: faculty.dept,
        empNo: faculty.emp_no,
        outsideDept: !ownDept,
        avgscore: parseFloat(overallAvg.toFixed(2)),
        impress: totalImpressions,
        coursestaught: totalCourses,
        courses: coursesOf(faculty, courseStats),
      });
    }



    // Calculate department stats
    const totalFacultyScore = result.reduce((sum, f) => sum + f.avgscore, 0);
    const departmentAverage =
      result.length > 0
        ? parseFloat((totalFacultyScore / result.length).toFixed(2))
        : 0;

    let topFaculty = null;
    let bottomFaculty = null;

    if (result.length > 0) {
      // Sort by avgscore descending
      const sortedFaculty = [...result].sort((a, b) => b.avgscore - a.avgscore);
      topFaculty = sortedFaculty[0];
      bottomFaculty = sortedFaculty[sortedFaculty.length - 1];
    }

    // Fetch available semesters for dropdown
    const allSemesters = sortSemestersDesc(await Course.distinct("semester"));

    // Send final aggregated response
    return res.status(200).json({
      isStaff: adminFn.isStaff,
      isDean: adminFn.isDean,
      adminDepartments: adminDept,
      currentSemester: semesterFilter,
      availableSemesters: allSemesters,
      totalFaculties: faculties.length,
      departmentAverage: adminFn.isStaff ? "N/A" : departmentAverage,
      topFaculty: adminFn.isStaff ? null : topFaculty,
      bottomFaculty: adminFn.isStaff ? null : bottomFaculty,
      // Staff manage records and never see ratings: just each faculty member
      // and the courses they teach.
      faculties: adminFn.isStaff
        ? result.map((f) => ({
            ...f,
            avgscore: "N/A",
            impress: "N/A",
            coursestaught: f.courses.length,
            courses: f.courses.map(({ id, name, code, ug, department }) => ({ id, name, code, ug, department })),
          }))
        : result,
    });
  } catch (err) {
    console.error("Error fetching admin faculty dashboard:", err);
    return res.status(500).json({
      message: "Error fetching faculty dashboard data",
    });
  }
};

//update this with the new isreset thingy
export const adminDashboardCourse = async (req, res) => {
  try {
    // Get logged-in admin details
    const adminEmail = req.user.email;
    const adminFn = await Admin.findOne({ email: adminEmail });
    if (!adminFn) {
      return res.status(404).json({ message: "Admin profile not found" });
    }
    const adminDept = adminFn.departments;

    // Determine semester filter (query param or default to current)
    const semesterFilter = req.query.semester || getCurrentSemester();

    // HODs: courses their department's faculty teach this semester (whichever
    // department runs them). Everyone else: courses of the admin's departments.
    const courseFilter = isHod(adminFn)
      ? await courseFilterForHod(adminDept, semesterFilter)
      : { department: { $in: adminDept }, semester: semesterFilter };
    const courses = await Course.find(courseFilter).lean();

    // Fetch faculties for the admin's department
    const faculties = await Faculty.find({ dept: { $in: adminDept } }).lean();
    if (!faculties || faculties.length === 0) {
      return res
      .status(500)
      .json({ message: "No faculties found", faculties: [] });
    }
    
    const facultyEmails = faculties.filter((fac) => !isRetired(fac)).map((fac) => ({
      id: fac._id,
      email: fac.email,
      name: fac.name,
    }));
    
    // Fetch available semesters for dropdown
    const allSemesters = await Course.distinct("semester");
    allSemesters.sort((a, b) => {
      const yearA = parseInt(a.substring(1), 10);
      const yearB = parseInt(b.substring(1), 10);
      if (yearA !== yearB) return yearB - yearA;
      return a.charAt(0) === "M" ? -1 : 1;
    });

    if (!courses || courses.length === 0) {
      return res.status(200).json({ message: "No courses found", courses: [], availableFaculty: facultyEmails, currentSemester: semesterFilter, availableSemesters: allSemesters });
    }

    // Compute faculty count & enrollment strength for each course
    const courseData = await Promise.all(
      courses.map(async (course) => {
        const strength = await Enrollment.countDocuments({
          course: course._id,
        });
        return {
          id: course._id,
          name: course.name,
          code: course.code,
          coursetype: course.coursetype,
          facultycount: course.faculty?.length || 0,
          strength,
          isreset: course.isreset,
          ug: course.ug, 
          semester: course.semester,
          department: course.department,
        };
      })
    );

    // Group by ug
    const ugWiseCourses = courseData.reduce((acc, course) => {
      if (!acc[course.ug]) acc[course.ug] = [];
      acc[course.ug].push(course);
      return acc;
    }, {});

    // Separate based on isreset (optional — still kept)
    const activeCourses = courseData.filter((c) => !c.isreset);
    const resetCourses = courseData.filter((c) => c.isreset);

    return res.status(200).json({
      totalCourses: courses.length,
      currentSemester: semesterFilter,
      availableSemesters: allSemesters,
      ugWiseCourses,
      activeCourses,
      resetCourses,
      availableFaculty: facultyEmails,
      adminDepartments: adminDept,
    });
  } catch (err) {
    console.error("Error fetching admin course dashboard:", err);
    return res.status(500).json({
      message: "Error fetching course dashboard data",
    });
  }
};

//view individual course
export const viewCourse = async (req, res) => {
  try {
    const { courseId } = req.query;

    if (!courseId) {
      return res.status(400).json({ message: "courseId is required" });
    }

    // Fetch course with faculty details
    const course = await Course.findById(courseId)
      .populate("faculty", "name email dept role")
      .lean();

    if (!course) {
      return res.status(404).json({ message: "Course not found" });
    }

    // Check admin department
    const adminEmail = req.user.email;
    const adminFn = await Admin.findOne({ email: adminEmail });
    if (!adminFn) {
        return res.status(404).json({ message: "Admin profile not found" });
    }
    // HODs: allowed when one of the course's faculty is in their department.
    // Everyone else: when the course is in one of the admin's departments.
    const allowed = isHod(adminFn)
      ? course.faculty.some((f) => f && adminFn.departments.includes(f.dept))
      : adminFn.departments.includes(course.department);
    if (!allowed) {
        return res.status(403).json({ message: "Access denied: Course belongs to another department" });
    }

    // Get enrolled students
    const enrollments = await Enrollment.find({ course: courseId })
      .populate("student", "name email rollNumber")
      .lean();

    const students = enrollments.map((e) => e.student);

    // Fetch all faculties for assignment (always needed for edit modal)
    // Optimization: filtering by department to only show relevant faculty
    // But if cross-dept teaching is allowed, we might need all. 
    // Assuming dept scope for now based on admin restriction.
    const allFaculties = (await Faculty.find({ dept: { $in: adminFn.departments } }, "name email dept").lean())
      .filter((f) => !isRetired(f));

    return res.status(200).json({
      message: "Course details fetched successfully",
      course: {
        ...course,
        studentCount: students.length,
        facultyCount: course.faculty.length,
      },
      students,
      allAvailableFaculty: allFaculties, 
    });
  } catch (err) {
    console.error("Error in viewCourse:", err);
    return res
      .status(500)
      .json({ message: "Server error" });
  }
};

//view individual faculty
export const viewFaculty = async (req, res) => {
  try {
    const { facultyId } = req.query;

    if (!facultyId) {
      return res.status(400).json({ message: "facultyId is required" });
    }

    // Find faculty
    const faculty = await Faculty.findById(facultyId).lean();
    if (!faculty) {
      return res.status(404).json({ message: "Faculty not found" });
    }

    // Check admin department
    const adminEmail = req.user.email;
    const adminFn = await Admin.findOne({ email: adminEmail });
    if (!adminFn) {
        return res.status(404).json({ message: "Admin profile not found" });
    }
    // Allowed for faculty of the admin's departments, or faculty from another
    // department who teach a course in them (only those courses are shown).
    // Staff manage records only; a faculty member's ratings page is not for them.
    if (adminFn.isStaff) {
      return res.status(403).json({ message: "Access denied: Staff members cannot view faculty ratings." });
    }

    // HODs only see faculty of their own departments (with all their courses).
    const ownDept = adminFn.departments.includes(faculty.dept);
    if (
      !ownDept &&
      (isHod(adminFn) ||
        !(await Course.exists({ faculty: faculty._id, department: { $in: adminFn.departments } })))
    ) {
        return res.status(403).json({ message: "Access denied: Faculty belongs to another department" });
    }

    // Dropdown shows only the semesters this faculty was assigned a course in
    const allSemesters = sortSemestersDesc(
      await Course.distinct("semester", { faculty: faculty._id })
    );
    const semesterFilter = pickFacultySemester(req.query.semester, allSemesters);

    // Fetch analytics for this faculty
    const analytics = await Analytics.findOne({ faculty: facultyId })
      .populate({
        path: "courses.course",
        select: "name code semester department",
      })
      .populate({
        path: "courses.questions.question",
        select: "type",
      })
      .lean();

    if (!analytics || analytics.courses.length === 0) {
      return res.status(200).json({
        message: "No analytics found for this faculty",
        faculty: {
          name: faculty.name,
          email: faculty.email,
          department: faculty.dept,
          currentSemester: semesterFilter,
          availableSemesters: allSemesters,
          avgscore: 0,
          impress: 0,
          coursesTaught: 0,
          courses: [],
          // Set when this faculty member is from another department: only
          // their courses in these departments are shown and counted.
          limitedTo: ownDept ? null : adminFn.departments,
        },
      });
    }

    let totalAvg = 0;
    let totalCourses = 0;
    let totalImpressions = 0;

    const courses = analytics.courses
      .map((c) => {
        if (!c.course) return null;
        // Filter by semester
        if (c.course.semester && c.course.semester !== semesterFilter) return null;
        // Faculty from another department: only their courses in this admin's departments
        if (!ownDept && !adminFn.departments.includes(c.course.department)) return null;

        const validAverages = c.questions
          .filter((q) => q.question && q.question.type === "rating")
          .map((q) => q.average)
          .filter((a) => typeof a === "number");

        const avgscore =
          validAverages.length > 0
            ? validAverages.reduce((a, b) => a + b, 0) / validAverages.length
            : 0;

        totalCourses++;
        totalAvg += avgscore;
        totalImpressions += c.totalResponses || 0;

        return {
          courseId: c.course._id,
          name: c.course.name,
          code: c.course.code,
          avgscore: parseFloat(avgscore.toFixed(2)),
        };
      })
      .filter(Boolean);

    const overallAvg = totalCourses > 0 ? totalAvg / totalCourses : 0;

    // Send response
    const isStaff = adminFn.isStaff;

    if (isStaff) {
         return res.status(200).json({
            faculty: {
                name: faculty.name,
                email: faculty.email,
                department: faculty.dept,
                currentSemester: semesterFilter,
                availableSemesters: allSemesters,
                avgscore: "N/A",
                impress: "N/A",
                coursestaught: "N/A",
                courses: [],
            },
         });
    }

    return res.status(200).json({
      faculty: {
        name: faculty.name,
        email: faculty.email,
        department: faculty.dept,
        currentSemester: semesterFilter,
        availableSemesters: allSemesters,
        avgscore: parseFloat(overallAvg.toFixed(2)),
        impress: totalImpressions,
        coursestaught: totalCourses,
        courses: courses,
        limitedTo: ownDept ? null : adminFn.departments,
      },
    });
  } catch (err) {
    console.error("Error in viewFaculty:", err);
    return res.status(500).json({
      message: "Error fetching faculty details",
    });
  }
};


export const viewFaculty2 = async (req, res) => {
  try {
    const { facultyId } = req.query;

    if (!facultyId) {
      return res.status(400).json({ message: "facultyId is required" });
    }

    // Find faculty
    const faculty = await Faculty.findById(facultyId).lean();
    if (!faculty) {
      return res.status(404).json({ message: "Faculty not found" });
    }

    // Check admin department
    const adminEmail = req.user.email;
    const adminFn = await Admin.findOne({ email: adminEmail });
    if (!adminFn) {
        return res.status(404).json({ message: "Admin profile not found" });
    }
    if (!adminFn.departments.includes(faculty.dept)) {
        return res.status(403).json({ message: "Access denied: Faculty belongs to another department" });
    }

    // Fetch analytics for this faculty
    const analytics = await Analytics.findOne({ faculty: facultyId })
      .populate({
        path: "courses.course",
        select: "name code",
      })
      .populate({
        path: "courses.questions.question",
        select: "type",
      })
      .lean();

    if (!analytics || analytics.courses.length === 0) {
      return res.status(200).json({
        message: "No analytics found for this faculty",
        faculty: {
          name: faculty.name,
          email: faculty.email,
          department: faculty.dept,
          avgscore: 0,
          impress: 0,
          coursesTaught: 0,
          courses: [],
        },
      });
    }

    let totalAvg = 0;
    let totalCourses = 0;
    let totalImpressions = 0;

    const courses = analytics.courses
      .map((c) => {
        if (!c.course) return null;

        const validAverages = c.questions
          .filter((q) => q.question && q.question.type === "rating")
          .map((q) => q.average)
          .filter((a) => typeof a === "number");

        const avgscore =
          validAverages.length > 0
            ? validAverages.reduce((a, b) => a + b, 0) / validAverages.length
            : 0;

        totalCourses++;
        totalAvg += avgscore;
        totalImpressions += c.totalResponses || 0;

        return {
          courseId: c.course._id,
          name: c.course.name,
          code: c.course.code,
          avgscore: parseFloat(avgscore.toFixed(2)),
        };
      })
      .filter(Boolean);

    const overallAvg = totalCourses > 0 ? totalAvg / totalCourses : 0;

    // Send response
    const isStaff = adminFn.isStaff;

    // Send response
    if (isStaff) {
         return res.status(200).json({
            faculty: {
                name: faculty.name,
                email: faculty.email,
                department: faculty.dept,
                avgscore: "N/A",
                impress: "N/A",
                coursestaught: "N/A",
                courses: [], // Or empty array if courses should be hidden too
            },
         });
    }

    return res.status(200).json({
      faculty: {
        name: faculty.name,
        email: faculty.email,
        department: faculty.dept,
        avgscore: parseFloat(overallAvg.toFixed(2)),
        impress: totalImpressions,
        coursestaught: totalCourses,
        courses: courses,
      },
    });
  } catch (err) {
    console.error("Error in viewFaculty:", err);
    return res.status(500).json({
      message: "Error fetching faculty details",
    });
  }
};

//view faculty course statistics
export const viewFacultyCourseStatistics = async (req, res) => {
  try {
    const { facultyId, courseId } = req.query;

    if (!facultyId || !courseId) {
      return res
        .status(400)
        .json({ message: "facultyId and courseId are required" });
    }

    // Get analytics record for this faculty and course
    const analytics = await Analytics.findOne({ faculty: facultyId })
      .populate({
        path: "courses.course",
        select: "name code",
      })
      .populate({
        path: "courses.questions.question",
        select: "text order type",
      });

    // Check admin department against the requested faculty's department (analytics doesn't store dept, assume facultyId lookup needed or trust calling valid faculty)
    // Safest is to lookup faculty details:
    const facultyDoc = await Faculty.findById(facultyId);
    if (!facultyDoc) {
         return res.status(404).json({ message: "Faculty not found" });
    }
    
    const adminEmail = req.user.email;
    const adminFn = await Admin.findOne({ email: adminEmail });
    if (!adminFn) {
        return res.status(404).json({ message: "Admin profile not found" });
    }
    // Allowed if the faculty is in the admin's departments. HODs: only then
    // (a faculty member's rating goes to the head of their own department,
    // whichever department runs the course). Everyone else: also when the
    // course is in one of the admin's departments.
    if (!adminFn.departments.includes(facultyDoc.dept)) {
        if (isHod(adminFn)) {
            return res.status(403).json({ message: "Access denied: Faculty belongs to another department" });
        }
        const course = await Course.findById(courseId, "department").lean();
        if (!course || !adminFn.departments.includes(course.department)) {
            return res.status(403).json({ message: "Access denied: Faculty belongs to another department" });
        }
    }

    if (adminFn.isStaff) {
        return res.status(403).json({ message: "Access denied: Staff members cannot view detailed statistics." });
    }

    if (!analytics) {
      return res
        .status(404)
        .json({ message: "No analytics found for this faculty" });
    }

    const courseData = analytics.courses.find(
      (c) => c.course && c.course._id.toString() === courseId.toString()
    );

    if (!courseData) {
      return res.status(404).json({ message: "Course analytics not found" });
    }

    // Filter only rating questions
    const ratingQuestions = courseData.questions.filter(
      (q) => q.question && q.question.type === "rating"
    );

    // Calculate overall average
    const avgscore =
      ratingQuestions.length > 0
        ? ratingQuestions.reduce((sum, q) => sum + q.average, 0) /
          ratingQuestions.length
        : 0;

    // Calculate responses stats
    const totalResponses = courseData.totalResponses || 0;
    const totalEnrolled = await Enrollment.countDocuments({ course: courseId });
    const yetToSubmit = Math.max(totalEnrolled - totalResponses, 0);

    // Prepare only rating-based questions for frontend
    const questions = ratingQuestions.map((q, idx) => ({
      qno: q.question?.order ?? idx + 1,
      avgscore: parseFloat(q.average.toFixed(2)),
    }));

    // Find min & max (from rating questions only)
    let minQ = null;
    let maxQ = null;

    if (ratingQuestions.length > 0) {
      minQ = ratingQuestions.reduce(
        (min, q) => (q.average < min.average ? q : min),
        ratingQuestions[0]
      );
      maxQ = ratingQuestions.reduce(
        (max, q) => (q.average > max.average ? q : max),
        ratingQuestions[0]
      );
    }

    // Extract faculty & course feedbacks (orders 16 & 17)
    const facultyFeedbackQ = courseData.questions.find(
      (q) => q.question?.order === 16
    );
    const courseFeedbackQ = courseData.questions.find(
      (q) => q.question?.order === 17
    );

    const formattedDate = new Date(courseData.lastUpdated)
      .toISOString()
      .split("T")[0];

    const feedback = {
      faculty: (facultyFeedbackQ?.textResponses || []).map((resp) => ({
        text: resp.text,
        score: resp.score ?? null,
        date: formattedDate,
      })),
      course: (courseFeedbackQ?.textResponses || []).map((resp) => ({
        text: resp.text,
        score: resp.score ?? null,
        date: formattedDate,
      })),
    };

    // Send final response
    return res.status(200).json(protectCourseStats({
      name: courseData.course.name,
      coursecode: courseData.course.code,
      avgscore: parseFloat(avgscore.toFixed(2)),
      responses: {
        submitted: totalResponses,
        yettosubmit: yetToSubmit,
      },
      questions, // only rating questions (no 16/17)
      min: {
        score: parseFloat(minQ?.average?.toFixed(2)) || 0,
        question: minQ?.question?.order || "N/A",
      },
      max: {
        score: parseFloat(maxQ?.average?.toFixed(2)) || 0,
        question: maxQ?.question?.order || "N/A",
      },
      feedback,
    }));
  } catch (err) {
    console.error("Error fetching course statistics:", err);
    return res
      .status(500)
      .json({ message: "Error fetching course statistics" });
  }
};

//this entire function is atomic and cant be performed on local mongo server
export const addCourse = async (req, res) => {
  let session;
  try {
    session = await mongoose.startSession();
    session.startTransaction();
    const { name, code, facultyEmails, abbreviation, credits, coursetype, ug, department } =
      req.body;

    // Auto-set semester from today's date (not getCurrentSemester: while M26 feedback is
    // kept open in January, a new course still belongs to S27)
    const semester = getCalendarSemester();

    // Get logged-in admin's department
    const adminEmail = req.user.email;
    const adminFn = await Admin.findOne({ email: adminEmail }).session(session);
    if (!adminFn) {
      // Should ideally not happen if auth middleware is uniform, but safety check
      await session.abortTransaction();
      session.endSession();
      return res.status(404).json({ message: "Admin profile not found" });
    }
    const adminDept = adminFn.departments;

    // Validate required fields
    if (
      !name ||
      !code ||
      !facultyEmails ||
      !abbreviation ||
      !credits ||
      !ug ||
      !coursetype ||
      !department
    ) {
      return res.status(400).json({ message: "Missing required fields" });
    }

    // Verify admin has access to create course for this department
    if (!adminFn.departments.includes(department)) {
         await session.abortTransaction();
         session.endSession();
         return res.status(403).json({ message: "You are not authorized to create courses for this department." });
    }

    if (!req.file) {
      return res.status(400).json({ message: "CSV file is required" });
    }

    // Parse facultyEmails safely
    let facultyEmailsJSON;
    if (typeof facultyEmails === "string") {
      try {
        facultyEmailsJSON = JSON.parse(facultyEmails);
      } catch {
        return res.status(400).json({
          message: "Invalid facultyEmails format. Must be a JSON array.",
        });
      }
    } else {
      facultyEmailsJSON = facultyEmails;
    }

    // Find faculties
    const facultyDocs = await Faculty.find({
      email: { $in: facultyEmailsJSON },
    }).session(session);

    if (facultyDocs.length !== facultyEmailsJSON.length) {
      const found = facultyDocs.map((f) => f.email);
      const missing = facultyEmailsJSON.filter((e) => !found.includes(e));
      return res.status(400).json({
        message: "Some faculty emails not found",
        missing,
      });
    }
    const retiredAdded = facultyDocs.filter(isRetired);
    if (retiredAdded.length) {
      await session.abortTransaction();
      session.endSession();
      return res.status(400).json({ message: retiredMessage(retiredAdded) });
    }

    // Check for duplicate course code
    const existingCourse = await Course.findOne({ code }).session(session);
    if (existingCourse) {
      return res.status(400).json({ message: "Course code already exists" });
    }

    // Create new course with new fields
    const course = await Course.create(
      [
        {
          name,
          abbreviation,
          credits,
          coursetype,
          code,
          ug,
          semester,
          faculty: facultyDocs.map((f) => f._id),
          isreset: false,
          department: department, // Use the selected department
        },
      ],
      { session }
    );

    const courseId = course[0]._id;

    // Parse CSV → get student emails
    const filePath = req.file.path;
    const studentEmails = [];

    await new Promise((resolve, reject) => {
      fs.createReadStream(filePath)
        .pipe(csv())
        .on("data", (row) => {
          if (row.email && row.email.trim() !== "") {
            studentEmails.push(row.email.trim());
          }
        })
        .on("end", resolve)
        .on("error", reject);
    });

    if (studentEmails.length === 0) {
      await session.abortTransaction();
      return res
        .status(400)
        .json({ message: "No valid student emails found in CSV" });
    }

    // Find students
    const students = await Student.find({
      email: { $in: studentEmails },
    }).session(session);

    const foundEmails = students.map((s) => s.email);
    const missing = studentEmails.filter((e) => !foundEmails.includes(e));

    if (missing.length > 0) {
      return res.status(400).json({
        message: "Some student emails not found in database",
        missing,
      });
    }

    // Enroll students in this course
    const enrollments = students.map((s) => ({
      student: s._id,
      course: courseId,
    }));
    await Enrollment.insertMany(enrollments, { session });

    // Create analytics entries for each faculty
    const allQuestions = await Question.find().session(session);
    const questionAnalytics = allQuestions.map((q) => ({
      question: q._id,
      average: 0,
      min: 0,
      max: 0,
      responseCount: 0,
      textResponses: [],
    }));

    for (const faculty of facultyDocs) {
      let analytics = await Analytics.findOne({ faculty: faculty._id }).session(
        session
      );

      if (!analytics) {
        analytics = new Analytics({
          faculty: faculty._id,
          courses: [
            {
              course: courseId,
              questions: questionAnalytics,
              totalResponses: 0,
            },
          ],
        });
      } else {
        const alreadyHas = analytics.courses.some(
          (c) => c.course.toString() === courseId.toString()
        );
        if (!alreadyHas) {
          analytics.courses.push({
            course: courseId,
            questions: questionAnalytics,
            totalResponses: 0,
          });
        }
      }

      await analytics.save({ session });
    }

    // Commit transaction
      await session.commitTransaction();
    session.endSession();

    // Cleanup uploaded CSV
    fs.unlink(filePath, () => {});

    return res.status(201).json({
      message:
        "Course created, faculty assigned, students enrolled, and analytics initialized successfully",
      courseId,
      totalStudents: students.length,
    });
  } catch (err) {
    console.error("Error adding course:", err);
    if(session){
        await session.abortTransaction();
        session.endSession();
    }
    return res
      .status(500)
      .json({ message: "Error adding course" });
  }
};

//add faculty csv
export const addFacultyCSV = async (req, res) => {
  let session;
  try {
    session = await mongoose.startSession();
    session.startTransaction();
    if (!req.file) {
      return res.status(400).json({ message: "CSV file is required" });
    }

    const filePath = req.file.path;
    const facultyData = [];

    // Parse CSV
    await new Promise((resolve, reject) => {
      fs.createReadStream(filePath)
        .pipe(csv())
        .on("data", (row) => {
          if (row.email && row.name && row.dept && row.emp_no) {
            facultyData.push({
              emp_no: row.emp_no.trim(),
              email: row.email.trim().toLowerCase(),
              name: row.name.trim(),
              dept: row.dept.trim(),
              role: "faculty",
              achievements: [],
              custompermissions: [],
            });
          }
        })
        .on("end", resolve)
        .on("error", reject);
    });

    if (facultyData.length === 0) {
      await session.abortTransaction();
      session.endSession();
      fs.unlink(filePath, () => {});
      return res
        .status(400)
        .json({ message: "No valid faculty records found in CSV" });
    }
    const uploader = await Admin.findOne({ email: req.user.email });
    const outside = facultyData.filter((f) => !uploader?.departments.includes(f.dept));
    if (outside.length) {
      await session.abortTransaction();
      session.endSession();
      fs.unlink(filePath, () => {});
      return res.status(403).json({ message: `You can only add faculty to your own departments (${outside.length} row(s) are for another department).` });
    }

    // Filter out already existing faculty emails
    const emails = facultyData.map((f) => f.email);
    const existingFaculties = await Faculty.find({
      email: { $in: emails },
    }).session(session);
    const existingEmails = existingFaculties.map((f) => f.email);

    const newFacultyData = facultyData.filter(
      (f) => !existingEmails.includes(f.email)
    );

    if (newFacultyData.length === 0) {
      await session.abortTransaction();
      session.endSession();
      fs.unlink(filePath, () => {});
      return res
        .status(400)
        .json({ message: "All faculty already exist in the database" });
    }

    // Insert new faculties
    const facultyDocs = await Faculty.insertMany(newFacultyData, { session });

    // Create corresponding user accounts. Each gets its own random, never-shown password: people
    // set their own with "Forgot password" (OTP to their email). No shared default password.
    const userDocs = await Promise.all(facultyDocs.map(async (fac) => ({
      name: fac.name,
      email: fac.email,
      password: await unusablePassword(),
      role: "Faculty",
      referenceId: fac._id,
      lastlogin: new Date(),
    })));

    await User.insertMany(userDocs, { session });

    // Commit transaction
    await session.commitTransaction();
    session.endSession();

    // Cleanup uploaded CSV
    fs.unlink(filePath, () => {});

    return res.status(201).json({
      message: "Faculties added and user accounts created successfully",
      added: facultyDocs.length,
      skipped: existingEmails.length,
    });
  } catch (err) {
    console.error("Error adding faculty:", err);
    if(session){
        await session.abortTransaction();
        session.endSession();
    }
    return res
      .status(500)
      .json({ message: "Error adding faculty" });
  }
};

const FACULTY_DEPTS = Faculty.schema.path("dept").enumValues;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Staff may only move a login to an institute address (every login is one).
const INSTITUTE_EMAIL_RE = /^[^\s@]+@iiits\.in$/;
const NOT_INSTITUTE = "Use an @iiits.in email address.";

// After staff move a login to a new email, tell the old address (best effort).
const noticeEmailChange = (oldEmail, newEmail, name) =>
  sendLoginEmailChangedNotice({ oldEmail, newEmail, name }).catch((err) =>
    console.error("Could not send the email-change notice:", err?.message)
  );

// Edit one faculty member's details. Their login (User) follows the new
// name and email. Staff can only touch faculty of their own departments, and
// can only move them to another of their departments.
export const updateFaculty = async (req, res) => {
  const { facultyId } = req.body || {};
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const empNo = typeof req.body?.emp_no === "string" ? req.body.emp_no.trim() : "";
  const dept = typeof req.body?.dept === "string" ? req.body.dept.trim() : "";

  if (typeof facultyId !== "string" || !mongoose.Types.ObjectId.isValid(facultyId)) {
    return res.status(400).json({ message: "A valid facultyId is required" });
  }
  if (!name || !email || !empNo || !dept) {
    return res.status(400).json({ message: "Name, email, employee number and department are all required" });
  }
  if (!EMAIL_RE.test(email)) {
    return res.status(400).json({ message: "That email address doesn't look right" });
  }
  if (!FACULTY_DEPTS.includes(dept)) {
    return res.status(400).json({ message: `Department must be one of ${FACULTY_DEPTS.join(", ")}` });
  }

  let session;
  try {
    const faculty = await Faculty.findById(facultyId);
    if (!faculty) return res.status(404).json({ message: "Faculty not found" });

    const admin = await Admin.findOne({ email: req.user.email });
    if (!admin?.departments.includes(faculty.dept) || !admin.departments.includes(dept)) {
      return res.status(403).json({ message: "You can only edit faculty of your own departments" });
    }

    const [emailFaculty, emailUser, empFaculty] = await Promise.all([
      Faculty.findOne({ email, _id: { $ne: faculty._id } }).select("_id"),
      User.findOne({ email, referenceId: { $ne: faculty._id } }).select("_id"),
      Faculty.findOne({ emp_no: empNo, _id: { $ne: faculty._id } }).select("_id"),
    ]);
    if (emailFaculty || emailUser) {
      return res.status(409).json({ message: `${email} is already used by another account` });
    }
    const oldEmail = faculty.email;
    const emailChanged = oldEmail !== email;
    if (emailChanged && !INSTITUTE_EMAIL_RE.test(email)) {
      return res.status(400).json({ message: NOT_INSTITUTE });
    }
    if (empFaculty) {
      return res.status(409).json({ message: `Employee number ${empNo} is already used by another faculty member` });
    }

    session = await mongoose.startSession();
    session.startTransaction();
    faculty.name = name;
    faculty.email = email;
    faculty.emp_no = empNo;
    faculty.dept = dept;
    await faculty.save({ session });
    // A new login email signs the faculty member out everywhere and voids any
    // password-reset code sent to the old address.
    await User.updateOne(
      { role: "Faculty", referenceId: faculty._id },
      emailChanged
        ? {
            $set: { name, email, passwordChangedAt: new Date(), otpAttemptCount: 0, otpVerifyAttempts: 0 },
            $unset: { resetOtp: "", resetOtpExpire: "", lastOtpSentAt: "" },
          }
        : { $set: { name, email } },
      { session }
    );
    await session.commitTransaction();
    session.endSession();
    if (emailChanged) noticeEmailChange(oldEmail, email, name);

    return res.status(200).json({ message: `Saved ${name}`, faculty: { id: faculty._id, name, email, emp_no: empNo, dept } });
  } catch (err) {
    console.error("Error updating faculty:", err);
    if (session) {
      await session.abortTransaction().catch(() => {});
      session.endSession();
    }
    if (err?.code === 11000) {
      return res.status(409).json({ message: "That email or employee number is already in use" });
    }
    return res.status(500).json({ message: "Error updating faculty" });
  }
};

// Everything that can point at a faculty member, with a readable label.
// Deleting a faculty member who appears in any of these would leave broken
// records behind, so delete is only allowed when every count is zero.
async function facultyUsage(id) {
  const project = (Model) => Model.countDocuments({ $or: [{ guide: id }, { "evaluators.evaluator": id }] });
  const checks = [
    ["course", "courses", Course.countDocuments({ $or: [{ faculty: id }, { coordinator: id }] })],
    ["feedback score record", "feedback score records", Analytics.countDocuments({ faculty: id })],
    ["feedback form", "feedback forms", Feedback.countDocuments({ faculty: id })],
    ["BTP project", "BTP projects", project(BTP)],
    ["Honors project", "Honors projects", project(Honors)],
    ["AP project", "AP projects", project(AP)],
    ["project evaluation", "project evaluations", Promise.all(
      [BTPEvaluation, HonorsEvaluation, APEvaluation].map((M) => M.countDocuments({ "panelEvaluations.evaluator": id }))
    ).then((n) => n.reduce((a, b) => a + b, 0))],
    ["project topic list", "project topic lists", Promise.all(
      [BTPTopic.countDocuments({ faculty: id }), HonorsTopic.countDocuments({ faculty: id }), APFacultyRequest.countDocuments({ faculty: id })]
    ).then((n) => n.reduce((a, b) => a + b, 0))],
    ["AP request", "AP requests", APRegistration.countDocuments({ "requests.faculty": id })],
    ["meeting record", "meeting records", Promise.all(
      [MeetingSlot.countDocuments({ faculty: id }), MeetingRequestLog.countDocuments({ faculty: id })]
    ).then((n) => n.reduce((a, b) => a + b, 0))],
    ["program change request", "program change requests", ProgramChangeRequest.countDocuments({ $or: [{ guide: id }, { newGuide: id }] })],
  ];
  const counts = await Promise.all(checks.map(([, , p]) => p));
  return checks
    .map(([one, many], i) => ({ label: counts[i] === 1 ? one : many, count: counts[i] }))
    .filter((u) => u.count > 0);
}

// Delete a faculty member and their login - only when nothing refers to them
// (e.g. someone added by mistake). Otherwise say what they're still linked to.
export const deleteFaculty = async (req, res) => {
  const { facultyId } = req.query;
  if (typeof facultyId !== "string" || !mongoose.Types.ObjectId.isValid(facultyId)) {
    return res.status(400).json({ message: "A valid facultyId is required" });
  }
  let session;
  try {
    const faculty = await Faculty.findById(facultyId);
    if (!faculty) return res.status(404).json({ message: "Faculty not found" });

    const admin = await Admin.findOne({ email: req.user.email });
    if (!admin?.departments.includes(faculty.dept)) {
      return res.status(403).json({ message: "You can only delete faculty of your own departments" });
    }

    const usage = await facultyUsage(faculty._id);
    if (usage.length) {
      const list = usage.map((u) => `${u.count} ${u.label}`).join(", ");
      return res.status(409).json({
        message: `Can't delete ${faculty.name}: still linked to ${list}. Edit their details instead.`,
        usage,
      });
    }

    session = await mongoose.startSession();
    session.startTransaction();
    await Faculty.deleteOne({ _id: faculty._id }, { session });
    await User.deleteOne({ role: "Faculty", referenceId: faculty._id }, { session });
    await session.commitTransaction();
    session.endSession();

    return res.status(200).json({ message: `Deleted ${faculty.name}`, deletedFacultyId: faculty._id });
  } catch (err) {
    console.error("Error deleting faculty:", err);
    if (session) {
      await session.abortTransaction().catch(() => {});
      session.endSession();
    }
    return res.status(500).json({ message: "Error deleting faculty" });
  }
};

const studentDepartmentsFor = (admin) => {
  const departments = admin?.departments || [];
  // The MDS department administers both MDS and AI&DS student records.
  return departments.includes("MDS") ? [...new Set([...departments, "AI&DS"])] : departments;
};

export const listStudentRecords = async (req, res) => {
  try {
    const admin = await Admin.findOne({ email: req.user.email });
    const departments = studentDepartmentsFor(admin);
    const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 100) : "";
    const searchPattern = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    const filter = { department: { $in: departments } };
    if (search) filter.$or = ["name", "email", "rollNumber"].map((field) => ({ [field]: searchPattern }));
    const pageSize = 50;
    const requestedPage = Number(req.query.page);
    const total = await Student.countDocuments(filter);
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? Math.min(requestedPage, pageCount) : 1;
    const students = await Student.find(filter).select("name email rollNumber batch department")
      .sort({ rollNumber: 1 }).skip((page - 1) * pageSize).limit(pageSize).lean();
    return res.json({ students, departments, page, pageCount, total });
  } catch (err) {
    console.error("Error listing student records:", err);
    return res.status(500).json({ message: "Could not load student records" });
  }
};

export const updateStudent = async (req, res) => {
  const { studentId } = req.body || {};
  const fields = Object.fromEntries(["name", "email", "rollNumber", "department", "batch"].map((key) => [
    key, typeof req.body?.[key] === "string" ? req.body[key].trim() : "",
  ]));
  fields.email = fields.email.toLowerCase();
  if (typeof studentId !== "string" || !mongoose.isObjectIdOrHexString(studentId) ||
      !fields.name || !EMAIL_RE.test(fields.email) || !fields.rollNumber || !fields.department ||
      !/^\d{4}$/.test(fields.batch)) {
    return res.status(400).json({ message: "Enter a name, valid email, roll number, department and four-digit batch year." });
  }
  try {
    const result = await mongoose.connection.transaction(async (session) => {
      const student = await Student.findById(studentId).session(session);
      if (!student) return { status: 404, message: "Student not found" };
      const departments = studentDepartmentsFor(await Admin.findOne({ email: req.user.email }).session(session));
      if (!departments.includes(student.department) || !departments.includes(fields.department)) {
        return { status: 403, message: "You can only edit students in your own departments." };
      }
      const duplicate = await Student.exists({
        _id: { $ne: student._id },
        $or: [{ email: fields.email }, { rollNumber: fields.rollNumber }],
      }).session(session);
      if (duplicate) return { status: 409, message: "That email or roll number is already in use." };

      const login = await User.findOne({ role: "Student", referenceId: student._id }).session(session);
      if (await User.exists({ email: fields.email, _id: { $ne: login?._id ?? null } }).session(session)) {
        return { status: 409, message: "That email is already used by another login." };
      }

      let temporaryPassword;
      const oldEmail = login?.email ?? student.email;
      if (oldEmail !== fields.email && !INSTITUTE_EMAIL_RE.test(fields.email)) {
        return { status: 400, message: NOT_INSTITUTE };
      }
      if (login) {
        if (login.email !== fields.email) {
          login.passwordChangedAt = new Date();
          login.resetOtp = undefined;
          login.resetOtpExpire = undefined;
          login.lastOtpSentAt = undefined;
          login.otpAttemptCount = 0;
          login.otpVerifyAttempts = 0;
          if (login.mustSetPassword) {
            temporaryPassword = crypto.randomBytes(24).toString("base64url");
            login.password = await bcrypt.hash(temporaryPassword, 6);
          }
        }
        login.email = fields.email;
        login.name = fields.name;
        await login.save({ session });
      }
      student.set(fields);
      await student.save({ session });
      return { status: 200, message: "Student details saved.", temporaryPassword, oldEmail };
    });
    const { status, message, temporaryPassword, oldEmail } = result;
    if (status !== 200) return res.status(status).json({ message });
    if (oldEmail && oldEmail !== fields.email) noticeEmailChange(oldEmail, fields.email, fields.name);
    if (temporaryPassword) {
      try {
        const delivery = await sendTemporaryStudentPassword(fields, temporaryPassword);
        if (!delivery.accepted?.length) throw new Error("Student email not accepted");
      } catch {
        return res.json({ message, warning: "The new email was saved, but the temporary password email could not be sent." });
      }
    }
    return res.json({ message });
  } catch (err) {
    if (err?.code === 11000) return res.status(409).json({ message: "That email or roll number is already in use." });
    console.error("Error updating student:", err);
    return res.status(500).json({ message: "Could not update student" });
  }
};

export const deleteStudent = async (req, res) => {
  const { studentId } = req.params;
  if (!mongoose.isObjectIdOrHexString(studentId)) {
    return res.status(400).json({ message: "A valid student ID is required." });
  }
  try {
    const result = await mongoose.connection.transaction(async (session) => {
      const student = await Student.findById(studentId).session(session);
      if (!student) return { status: 404, message: "Student not found" };
      const departments = studentDepartmentsFor(await Admin.findOne({ email: req.user.email }).session(session));
      if (!departments.includes(student.department)) {
        return { status: 403, message: "You can only delete students in your own departments." };
      }
      const id = student._id;
      const references = [
        [Enrollment, { student: id }, "course enrollments"],
        [Feedback, { student: id }, "feedback records"],
        [BTPRegistration, { student: id }, "BTP registrations"],
        [HonorsRegistration, { student: id }, "Honors registrations"],
        [APRegistration, { student: id }, "AP registrations"],
        [MeetingSlot, { requestedBy: id }, "meetings"],
        [MeetingRequestLog, { student: id }, "meeting requests"],
        [ProgramChangeRequest, { student: id }, "program change requests"],
      ];
      // MongoDB transactions do not support parallel operations on one session.
      const linked = [];
      for (const [Model, filter, label] of references) {
        if (await Model.exists(filter).session(session)) linked.push(label);
      }
      if (linked.length) {
        return { status: 409, message: `This student is still linked to ${linked.join(", ")}. You can edit their details instead.` };
      }
      await User.deleteOne({ role: "Student", referenceId: id }, { session });
      await student.deleteOne({ session });
      return { status: 200, message: "Student and linked login deleted." };
    });
    return res.status(result.status).json({ message: result.message });
  } catch (err) {
    console.error("Error deleting student:", err);
    return res.status(500).json({ message: "Could not delete student" });
  }
};

//add students
export const addStudentsCSV = async (req, res) => {
  let session;
  try {
    session = await mongoose.startSession();
    session.startTransaction();

    if (!req.file) {
      return res.status(400).json({ message: "CSV file is required" });
    }

    const filePath = req.file.path;
    const studentsData = [];

    // Parse CSV
    await new Promise((resolve, reject) => {
      fs.createReadStream(filePath)
        .pipe(csv())
        .on("data", (row) => {
          if (row.email && row.name && row.rollNumber && row.department && row.batch) {
            studentsData.push({
              name: row.name.trim(),
              email: row.email.trim().toLowerCase(),
              rollNumber: row.rollNumber.trim(),
              department: row.department?.trim() || "",
              batch: row.batch?.trim() || "",
            });
          }
        })
        .on("end", resolve)
        .on("error", reject);
    });

    if (studentsData.length === 0) {
      await session.abortTransaction();
      fs.unlink(filePath, () => {});
      return res
        .status(400)
        .json({ message: "No valid student data found in CSV" });
    }
    const uploader = await Admin.findOne({ email: req.user.email });
    const departments = studentDepartmentsFor(uploader);
    const outside = studentsData.filter((st) => !departments.includes(st.department));
    if (outside.length) {
      await session.abortTransaction();
      fs.unlink(filePath, () => {});
      return res.status(403).json({ message: `You can only add students to your own departments (${outside.length} row(s) are for another department).` });
    }

    // Filter out existing students
    const emails = studentsData.map((s) => s.email);
    const rollNumbers = studentsData.map((s) => s.rollNumber);

    const existingStudents = await Student.find({
      $or: [{ email: { $in: emails } }, { rollNumber: { $in: rollNumbers } }],
    }).session(session);

    const existingEmails = existingStudents.map((s) => s.email);
    const existingRolls = existingStudents.map((s) => s.rollNumber);

    const newStudents = studentsData.filter(
      (s) =>
        !existingEmails.includes(s.email) &&
        !existingRolls.includes(s.rollNumber)
    );

    if (newStudents.length === 0) {
      await session.abortTransaction();
      fs.unlink(filePath, () => {});
      return res
        .status(400)
        .json({ message: "All students in CSV already exist" });
    }

    // Insert new students
    const createdStudents = await Student.insertMany(newStudents, { session });

    // Create corresponding user accounts
    const users = [];
    const invitations = [];
    for (const student of createdStudents) {
      const temporaryPassword = crypto.randomBytes(24).toString("base64url");
      invitations.push({ student, temporaryPassword });
      users.push({
        name: student.name,
        email: student.email,
        password: await bcrypt.hash(temporaryPassword, 6),
        mustSetPassword: true,
        role: "Student",
        referenceId: student._id,
        lastlogin: new Date(),
      });
    }

    await User.insertMany(users, { session });

    await session.commitTransaction();
    session.endSession();
    session = undefined;

    // Deliver only after the account exists. Never include the credential in the response.
    const failedInvitationRollNumbers = [];
    for (let offset = 0; offset < invitations.length; offset += 8) {
      const results = await Promise.allSettled(
        invitations.slice(offset, offset + 8).map(async ({ student, temporaryPassword }) => {
          const delivery = await sendTemporaryStudentPassword(student, temporaryPassword);
          if (!delivery.accepted.length) throw new Error("SMTP did not accept the invitation");
        })
      );
      results.forEach((result, index) => {
        if (result.status === "rejected") {
          failedInvitationRollNumbers.push(createdStudents[offset + index].rollNumber);
        }
      });
    }

    // Cleanup
    fs.unlink(filePath, () => {});

    return res.status(201).json({
      message: `Successfully added ${createdStudents.length} new students.`,
      totalAdded: createdStudents.length,
      skippedExisting: existingStudents.length,
      failedInvitationRollNumbers,
    });
  } catch (err) {
    console.error("Error adding students:", err);
    if(session){
        await session.abortTransaction();
        session.endSession();
    }
    fs.unlink(req.file?.path || "", () => {});
    return res
      .status(500)
      .json({ message: "Error adding students" });
  }
};

//clear students and faculty to that course
export const resetCourse = async (req, res) => {
  let session;
  try {
    session = await mongoose.startSession();
    session.startTransaction();
    const { courseId } = req.query;

    if (!courseId) {
      return res.status(400).json({ message: "courseId is required" });
    }

    const course = await Course.findById(courseId).session(session);
    if (!course) {
      return res.status(404).json({ message: "Course not found" });
    }

    // Check admin department
    const adminEmail = req.user.email;
    const adminFn = await Admin.findOne({ email: adminEmail }).session(session);
    if (!adminFn) {
        return res.status(404).json({ message: "Admin profile not found" });
    }
    if (!adminFn.departments.includes(course.department)) {
        return res.status(403).json({ message: "Access denied: Course belongs to another department" });
    }

    // Remove all faculty assignments
    course.faculty = [];
    course.isreset = true;

    await course.save({ session });

    // Delete all enrollments for this course
    await Enrollment.deleteMany({ course: courseId }).session(session);

    // Remove this course from all faculty analytics (to ensure fresh start)
    await Analytics.updateMany(
      { "courses.course": courseId },
      { $pull: { courses: { course: courseId } } }
    ).session(session);

    await session.commitTransaction();
    session.endSession();

    return res.status(200).json({
      message:
        "Course reset successfully — all faculty and enrollments removed",
    });
  } catch (err) {
    console.error("Error in resetCourse:", err);
    if (session) {
        await session.abortTransaction();
        session.endSession();
    }
    return res
      .status(500)
      .json({ message: "Error resetting course" });
  }
};

//delete a course and all related data (transactional)
export const deleteCourse = async (req, res) => {
  let session;
  try {
    session = await mongoose.startSession();
    session.startTransaction();

    const { courseId } = req.query;

    if (!courseId) {
      return res.status(400).json({ message: "courseId is required" });
    }

    // Check if the course exists
    const course = await Course.findById(courseId).session(session);
    if (!course) {
      return res.status(404).json({ message: "Course not found" });
    }

    // Check admin department
    const adminEmail = req.user.email;
    const adminFn = await Admin.findOne({ email: adminEmail }).session(session);
    if (!adminFn) {
        return res.status(404).json({ message: "Admin profile not found" });
    }
    if (!adminFn.departments.includes(course.department)) {
        return res.status(403).json({ message: "Access denied: Course belongs to another department" });
    }

    // 1. Delete the course itself
    await Course.findByIdAndDelete(courseId).session(session);

    // 2. Delete all enrollments for this course
    await Enrollment.deleteMany({ course: courseId }).session(session);

    // 3. Remove this course from all faculty analytics
    await Analytics.updateMany(
      { "courses.course": courseId },
      { $pull: { courses: { course: courseId } } }
    ).session(session);

    // 4. Clean up feedback entries that reference this course
    await Feedback.updateMany(
      { "feedbacks.course": courseId },
      { $pull: { feedbacks: { course: courseId } } }
    ).session(session);

    await session.commitTransaction();
    session.endSession();

    return res.status(200).json({
      message: "Course and related data deleted successfully",
      deletedCourseId: courseId,
    });
  } catch (err) {
    console.error("Error deleting course:", err);
    if (session) {
      await session.abortTransaction();
      session.endSession();
    }
    return res.status(500).json({
      message: "Error deleting course",
    });
  }
};


//add faculty and students to a reset course
export const addFacultyStudentstoCourse = async (req, res) => {
  let session;
  try {
    session = await mongoose.startSession();
    session.startTransaction();
    const { courseId, facultyEmails } = req.body;

    if (!courseId || !facultyEmails) {
      return res.status(400).json({ message: "Missing required fields" });
    }

    if (!req.file) {
      return res.status(400).json({ message: "CSV file is required" });
    }

    let facultyEmailsJSON;
    if (typeof facultyEmails === "string") {
      try {
        facultyEmailsJSON = JSON.parse(facultyEmails);
      } catch {
        return res.status(400).json({
          message: "Invalid facultyEmails format. Must be a JSON array.",
        });
      }
    } else {
      facultyEmailsJSON = facultyEmails;
    }

    const course = await Course.findById(courseId).session(session);
    if (!course) {
      return res.status(404).json({ message: "Course not found" });
    }

    // Check admin department
    const adminEmail = req.user.email;
    const adminFn = await Admin.findOne({ email: adminEmail }).session(session);
    if (!adminFn) {
        await session.abortTransaction();
        session.endSession();
        return res.status(404).json({ message: "Admin profile not found" });
    }
    if (!adminFn.departments.includes(course.department)) {
        await session.abortTransaction();
        session.endSession();
        return res.status(403).json({ message: "Access denied: Course belongs to another department" });
    }

    // Faculties
    const facultyDocs = await Faculty.find({
      email: { $in: facultyEmailsJSON },
    }).session(session);

    if (facultyDocs.length !== facultyEmailsJSON.length) {
      const found = facultyDocs.map((f) => f.email);
      const missing = facultyEmailsJSON.filter((e) => !found.includes(e));
      return res.status(400).json({
        message: "Some faculty emails not found",
        missing,
      });
    }

    const facultyIds = facultyDocs.map((f) => f._id);
    const currentIds = course.faculty.map((f) => f.toString());
    const retiredAdded = facultyDocs.filter((f) => isRetired(f) && !currentIds.includes(f._id.toString()));
    if (retiredAdded.length) {
      await session.abortTransaction();
      session.endSession();
      return res.status(400).json({ message: retiredMessage(retiredAdded) });
    }
    const newFacultyIds = facultyIds.filter(
      (id) => !currentIds.includes(id.toString())
    );

    course.faculty.push(...newFacultyIds);
    course.isreset = false;

    await course.save({ session });

    // Initialize Analytics for new faculty
    const allQuestions = await Question.find().session(session);
    const questionAnalytics = allQuestions.map((q) => ({
      question: q._id,
      average: 0,
      min: 0,
      max: 0,
      textResponses: [],
    }));

    for (const faculty of facultyDocs) {
      // Only init for NEWLY added faculty? 
      // Actually, if we reset, we cleared analytics. So we should init for ALL passed faculty.
      // But facultyDocs contains ALL requested. newFacultyIds checks dupes.
      // If course was reset, faculty list was empty, so all are new.
      // If course was NOT reset (just adding more), we should check.
      
      // Safety: check if analytics entry exists.
      let analytics = await Analytics.findOne({ faculty: faculty._id }).session(session);

      if (!analytics) {
        analytics = new Analytics({
          faculty: faculty._id,
          courses: [],
        });
      }

      const alreadyHas = analytics.courses.some(
        (c) => c.course.toString() === courseId.toString()
      );

      if (!alreadyHas) {
        analytics.courses.push({
          course: courseId,
          questions: questionAnalytics,
          totalResponses: 0,
        });
        await analytics.save({ session });
      }
    }

    // Students (CSV)
    const filePath = req.file.path;
    const studentEmails = [];

    await new Promise((resolve, reject) => {
      fs.createReadStream(filePath)
        .pipe(csv())
        .on("data", (row) => {
          if (row.email && row.email.trim() !== "") {
            studentEmails.push(row.email.trim());
          }
        })
        .on("end", resolve)
        .on("error", reject);
    });

    if (studentEmails.length === 0) {
      await session.abortTransaction();
      return res
        .status(400)
        .json({ message: "No valid student emails found in CSV" });
    }

    const students = await Student.find({
      email: { $in: studentEmails },
    }).session(session);

    const foundEmails = students.map((s) => s.email);
    const missingStudents = studentEmails.filter(
      (e) => !foundEmails.includes(e)
    );

    if (missingStudents.length > 0) {
      return res.status(400).json({
        message: "Some student emails not found in database",
        missing: missingStudents,
      });
    }

    const enrollments = students.map((s) => ({
      student: s._id,
      course: courseId,
    }));

    await Enrollment.insertMany(enrollments, { session });

    await session.commitTransaction();
    session.endSession();

    fs.unlink(filePath, () => {});

    return res.status(200).json({
      message: "Faculty and students successfully added to the course",
      totalFacultiesAdded: newFacultyIds.length,
      totalStudentsAdded: students.length,
      isreset: false,
    });
  } catch (err) {
    console.error("Error in addFacultyStudentstoCourse:", err);
    if(session){
        await session.abortTransaction();
        session.endSession();
    }
    return res
      .status(500)
      .json({ message: "Error adding faculty/students" });
  }
};


// Update course details (metadata + faculty)
export const updateCourseDetails = async (req, res) => {
  try {
    const { courseId, name, code, credits, coursetype, faculty, ug, semester } = req.body;

    if (!courseId) {
      return res.status(400).json({ message: "Course ID is required" });
    }

    // Check admin access (simplified for brevity, should match viewCourse logic)
    const adminEmail = req.user.email;
    const adminFn = await Admin.findOne({ email: adminEmail });
    const course = await Course.findById(courseId);

    if (!course) return res.status(404).json({ message: "Course not found" });
    if (!adminFn || !adminFn.departments.includes(course.department)) {
      return res.status(403).json({ message: "Access denied" });
    }

    // Update basic fields
    if (name) course.name = name;
    if (code) course.code = code;
    if (credits) course.credits = credits;
    if (coursetype) course.coursetype = coursetype;
    if (ug) course.ug = ug; // Allow updating UG level if passed
    if (semester) course.semester = semester; // Allow updating Semester if passed
    await course.validate();


    // Update faculty if provided
    if (faculty && Array.isArray(faculty)) {
        // faculty is expected to be an array of faculty IDs (or objects with IDs)
        // If frontend sends objects, extract IDs.
        const facultyIds = [...new Set(faculty.map(f => String(f && typeof f === 'object' ? f.id || f._id : f)))];
        if (facultyIds.length > 20 || facultyIds.some((id) => !mongoose.isValidObjectId(id))) {
          return res.status(400).json({ message: "Invalid faculty list" });
        }
        if ((await Faculty.countDocuments({ _id: { $in: facultyIds } })) !== facultyIds.length) {
          return res.status(400).json({ message: "One of those faculty members doesn't exist" });
        }
        // Retired faculty already on the course may stay; they can't be newly added.
        const currentIds = course.faculty.map((id) => id.toString());
        const retiredAdded = (await Faculty.find({ _id: { $in: facultyIds } }, "name email").lean())
          .filter((f) => isRetired(f) && !currentIds.includes(f._id.toString()));
        if (retiredAdded.length) {
          return res.status(400).json({ message: retiredMessage(retiredAdded) });
        }
        course.faculty = facultyIds;

        // Initialize analytics for any newly assigned faculty
        const allQuestions = await Question.find();
        const questionAnalytics = allQuestions.map((q) => ({
          question: q._id,
          average: 0,
          min: 0,
          max: 0,
          responseCount: 0,
          textResponses: [],
        }));

        for (const facId of facultyIds) {
          let analytics = await Analytics.findOne({ faculty: facId });

          if (!analytics) {
            analytics = new Analytics({
              faculty: facId,
              courses: [],
            });
          }

          const alreadyHas = analytics.courses.some(
            (c) => c.course.toString() === courseId.toString()
          );

          if (!alreadyHas) {
            analytics.courses.push({
              course: courseId,
              questions: questionAnalytics,
              totalResponses: 0,
            });
            await analytics.save();
          }
        }
    }

    await course.save();

    return res.status(200).json({ message: "Course details updated successfully", course });
  } catch (err) {
    if (err?.code === 11000) return res.status(409).json({ message: "That course code is already in use." });
    if (err?.name === "ValidationError" || err?.name === "CastError") {
      return res.status(400).json({ message: "Enter valid course details." });
    }
    console.error("Error updating course details:", err);
    return res.status(500).json({ message: "Server error" });
  }
};

// Update course students (add from CSV)
export const updateCourseStudents = async (req, res) => {
  let session;
  try {
    session = await mongoose.startSession();
    session.startTransaction();

    const { courseId } = req.body;
    
    if (!courseId) {
        throw new Error("Course ID is required");
    }

    if (!req.file) {
      throw new Error("CSV file is required");
    }

    // Check course existence
    const course = await Course.findById(courseId).session(session);
    if (!course) {
       throw new Error("Course not found");
    }
    const adminFn = await Admin.findOne({ email: req.user.email });
    if (!adminFn || !adminFn.departments.includes(course.department)) {
      await session.abortTransaction();
      session.endSession();
      if (req.file?.path) fs.unlink(req.file.path, () => {});
      return res.status(403).json({ message: "Access denied: course belongs to another department" });
    }


    // Parse CSV
    const filePath = req.file.path;
    const studentEmails = [];

    await new Promise((resolve, reject) => {
      fs.createReadStream(filePath)
        .pipe(csv())
        .on("data", (row) => {
          if (row.email && row.email.trim() !== "") {
            studentEmails.push(row.email.trim());
          }
        })
        .on("end", resolve)
        .on("error", reject);
    });

    if (studentEmails.length === 0) {
       fs.unlink(filePath, () => {});
       throw new Error("No valid student emails found");
    }

    // Find valid students
    const students = await Student.find({ email: { $in: studentEmails } }).session(session);
    const validStudentIds = students.map(s => s._id);

    // Filter out students already enrolled in this course to avoid duplicates?
    // Enrollment is unique compound index usually? 
    // Let's check if we need to filter.
    // If we just want to ADD new ones, we can find existing and exclude.
    
    const existingEnrollments = await Enrollment.find({
        course: courseId,
        student: { $in: validStudentIds }
    }).session(session);

    const existingStudentIds = new Set(existingEnrollments.map(e => e.student.toString()));
    const newStudentIds = validStudentIds.filter(id => !existingStudentIds.has(id.toString()));

    if (newStudentIds.length > 0) {
        const newEnrollments = newStudentIds.map(sid => ({
            student: sid,
            course: courseId
        }));
        await Enrollment.insertMany(newEnrollments, { session });
    }

    await session.commitTransaction();
    session.endSession();
    fs.unlink(filePath, () => {});

    return res.status(200).json({ 
        message: `Successfully added ${newStudentIds.length} new students.`,
        totalAdded: newStudentIds.length 
    });

  } catch (err) {
    if (session) {
        await session.abortTransaction();
        session.endSession();
    }
    if (req.file) fs.unlink(req.file.path, () => {});
    console.error("Error updating course students:", err);
    return res.status(500).json({ message: "Error updating students" });
  }
};

// Student forms of these semesters must be kept: Analytics has the faculty's scores and
// comments, but not each student's answers. A reset refuses to delete them.
const KEPT_SEMESTERS = ["S26", "M26"];
const keptMessage = (semester) => `${semester} feedback is protected, so it can't be deleted.`;

//Reset the feedback system — deletes feedback for a specific semester
// If ?semester is provided, deletes that semester's feedback
// Otherwise deletes the PREVIOUS semester's feedback
// Step 1 of a reset: which semester would be cleared and how many forms that
// deletes. Nothing is changed here.
export const resetFeedbackPreview = async (req, res) => {
  try {
    const semester = getPreviousSemester();
    if (KEPT_SEMESTERS.includes(semester)) {
      return res.status(409).json({ message: keptMessage(semester), semester });
    }
    const [total, submitted] = await Promise.all([
      Feedback.countDocuments({ semester }),
      Feedback.countDocuments({ semester, submitted: true }),
    ]);
    return res.status(200).json({ semester, total, submitted });
  } catch (err) {
    console.error("Error previewing feedback reset:", err);
    return res.status(500).json({
      message: "Error checking what a reset would delete",
    });
  }
};

// Step 2: deletes the previous semester's feedback forms, but only when the
// request body repeats that semester code (confirmSemester), so a stray click
// or call can't do it. Analytics are kept.
export const resetFeedback = async (req, res) => {
  try {
    const targetSemester = getPreviousSemester();

    if (KEPT_SEMESTERS.includes(targetSemester)) {
      return res.status(409).json({ message: keptMessage(targetSemester), semester: targetSemester });
    }

    if (req.body?.confirmSemester !== targetSemester) {
      return res.status(400).json({
        message: `To reset, confirm the semester code ${targetSemester}.`,
        semester: targetSemester,
      });
    }

    const result = await Feedback.deleteMany({ semester: targetSemester });

    return res.status(200).json({
      message: `Feedback reset successfully for semester ${targetSemester}.`,
      semester: targetSemester,
      deletedCount: result.deletedCount,
    });
  } catch (err) {
    console.error("Error resetting feedback:", err);
    return res.status(500).json({
      message: "Error resetting feedback system",
    });
  }
};

// Get all distinct semesters from Course collection
export const getAvailableSemesters = async (req, res) => {
  try {
    const semesters = await Course.distinct("semester");

    // Sort: newest first (e.g. S26, M25, S25, M24...)
    semesters.sort((a, b) => {
      const yearA = parseInt(a.substring(1), 10);
      const yearB = parseInt(b.substring(1), 10);
      if (yearA !== yearB) return yearB - yearA;
      // Same year: S (Spring) comes after M (Monsoon) chronologically
      // But since Spring starts Jan and Monsoon starts Jul,
      // within the same year code: M comes after S in chronological time
      return a.charAt(0) === "M" ? -1 : 1;
    });

    return res.status(200).json({
      currentSemester: getCurrentSemester(),
      semesters,
    });
  } catch (err) {
    console.error("Error fetching semesters:", err);
    return res.status(500).json({
      message: "Error fetching available semesters",
    });
  }
};

// Toggle feedback open/close for the current semester
export const toggleFeedback = async (req, res) => {
  try {
    const adminEmail = req.user.email;
    const semester = getCurrentSemester();

    // Find or create config for this semester
    let config = await FeedbackConfig.findOne({ semester });

    if (!config) {
      // First time — create with default open=true, then toggle to closed
      config = new FeedbackConfig({
        semester,
        isOpen: false,
        closedAt: new Date(),
        closedBy: adminEmail,
      });
      await config.save();
      return res.status(200).json({
        message: `Feedback has been closed for semester ${semester}`,
        isOpen: false,
      });
    }

    // Toggle the state
    config.isOpen = !config.isOpen;
    if (!config.isOpen) {
      config.closedAt = new Date();
      config.closedBy = adminEmail;
    } else {
      config.closedAt = null;
      config.closedBy = null;
    }
    await config.save();

    return res.status(200).json({
      message: config.isOpen
        ? `Feedback has been opened for semester ${semester}`
        : `Feedback has been closed for semester ${semester}`,
      isOpen: config.isOpen,
    });
  } catch (err) {
    console.error("Error toggling feedback:", err);
    return res.status(500).json({
      message: "Error toggling feedback status",
    });
  }
};

// Get the feedback open/close status for the current semester
export const getFeedbackStatus = async (req, res) => {
  try {
    const semester = getCurrentSemester();
    const config = await FeedbackConfig.findOne({ semester });

    // If no config exists, feedback is open by default
    return res.status(200).json({
      semester,
      isOpen: config ? config.isOpen : true,
      closedAt: config?.closedAt || null,
      closedBy: config?.closedBy || null,
    });
  } catch (err) {
    console.error("Error fetching feedback status:", err);
    return res.status(500).json({
      message: "Error fetching feedback status",
    });
  }
};
