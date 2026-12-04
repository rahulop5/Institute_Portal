import express from "express";
import {
    authStudentMiddleware,
    authFacultyMiddleware,
    authUGProjectsMiddleware,
    authAssistantDeanMiddleware,
    authAdminMiddleware,
    authMiddleware,
    requireDeanMiddleware,
} from "../controllers/authController.js";
import {
    getStudentProgramChange,
    createProgramChangeRequest,
    withdrawProgramChangeRequest,
    listForReviewer,
    decideForReviewer,
    updateTopicAsStudent,
    updateTopicAsStaff,
    listProjectsForUGProjects,
    listForUGProjects,
    editProjectAsUGProjects,
    requestGuideChangeAsUGProjects,
    requestRemovalAsUGProjects,
    withdrawAsUGProjects,
    listAllProjects,
    listAllRequests,
  getProjectDetail,
    listFacultyForStudent,
    getStudentEnrollment,
} from "../controllers/programChangeController.js";
import { linkStudent, linkStudentsBulk, linkOptions } from "../controllers/ugprojectsLinkController.js";
import { getTracking } from "../controllers/trackingController.js";
import { getNotifications } from "../controllers/notificationController.js";

const router = express.Router();

// Student
router.get("/student", authStudentMiddleware, getStudentProgramChange);
router.post("/student/request", authStudentMiddleware, createProgramChangeRequest);
router.post("/student/withdraw", authStudentMiddleware, withdrawProgramChangeRequest);
router.get("/student/faculty", authStudentMiddleware, listFacultyForStudent);
router.get("/student/enrollment", authStudentMiddleware, getStudentEnrollment);
router.post("/student/topic", authStudentMiddleware, updateTopicAsStudent);

// Topic edits - no approval needed
router.get("/ugprojects/projects", authUGProjectsMiddleware, listProjectsForUGProjects);
router.get("/ugprojects/project", authUGProjectsMiddleware, getProjectDetail);
router.get("/assistantdean/project", authAssistantDeanMiddleware, getProjectDetail);
// UG Projects: edit a confirmed project's details, or ask for a guide change /
// removal (decided by the new guide and / or the Assistant Dean).
router.post("/ugprojects/project/edit", authUGProjectsMiddleware, editProjectAsUGProjects);
router.post("/ugprojects/guide", authUGProjectsMiddleware, requestGuideChangeAsUGProjects);
router.post("/ugprojects/remove", authUGProjectsMiddleware, requestRemovalAsUGProjects);
router.post("/ugprojects/withdraw", authUGProjectsMiddleware, withdrawAsUGProjects);
// Admin: read-only view of every project
router.get("/admin/projects", authAdminMiddleware, listAllProjects);
// Dean only: every request and each step it went through
router.get("/admin/requests", authAdminMiddleware, requireDeanMiddleware, listAllRequests);
router.get("/admin/project", authAdminMiddleware, getProjectDetail);
router.post("/faculty/topic", authFacultyMiddleware, updateTopicAsStaff("Faculty"));

// Sidebar badges for whoever is signed in (UI only, no mail)
router.get("/notifications", authMiddleware, getNotifications);

// Where every student stands, from first request to finished project
router.get("/ugprojects/tracking", authUGProjectsMiddleware, getTracking);
router.get("/assistantdean/tracking", authAssistantDeanMiddleware, getTracking);

// UG Projects linking students straight to their guide (no request / accept chain)
router.get("/ugprojects/link/options", authUGProjectsMiddleware, linkOptions);
router.post("/ugprojects/link", authUGProjectsMiddleware, linkStudent);
router.post("/ugprojects/link/bulk", authUGProjectsMiddleware, linkStudentsBulk);

// UG Projects follows every request (read-only); see utils/requestStages.js
// for who approves what.
router.get("/ugprojects", authUGProjectsMiddleware, listForUGProjects);
router.get("/assistantdean/projects", authAssistantDeanMiddleware, listProjectsForUGProjects);
router.get("/assistantdean", authAssistantDeanMiddleware, listForReviewer("assistantdean"));
router.post("/assistantdean/decide", authAssistantDeanMiddleware, decideForReviewer("assistantdean"));
router.get("/faculty", authFacultyMiddleware, listForReviewer("faculty"));
router.post("/faculty/decide", authFacultyMiddleware, decideForReviewer("faculty"));

export default router;
