import express from "express";
import { authFacultyMiddleware } from "../../controllers/authController.js";
import { facultyDashboard, viewCourseStatistics, getAvailableFacultySemesters, facultyFeedbackReport } from "../../controllers/feedback/feedbackfacultyController.js";

const router=express.Router();

router.get("/dashboard", authFacultyMiddleware, facultyDashboard);
router.get("/course", authFacultyMiddleware, viewCourseStatistics);
router.get("/semesters", authFacultyMiddleware, getAvailableFacultySemesters);
router.get("/report", authFacultyMiddleware, facultyFeedbackReport);

export default router;