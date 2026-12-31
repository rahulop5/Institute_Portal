import mongoose from "mongoose";
import Feedback from "../../models/feedback/Feedback.js";
import Enrollment from "../../models/feedback/Enrollment.js";
import Course from "../../models/feedback/Course.js";
import Student from "../../models/feedback/Student.js";
import Faculty from "../../models/Faculty.js";
import Analytics from "../../models/feedback/Analytics.js";
import Question from "../../models/feedback/Question.js";
import { getCurrentSemester } from "../../utils/semesterUtils.js";
import FeedbackConfig from "../../models/feedback/FeedbackConfig.js";

export const feedbackStudentDashboard = async (req, res) => {
  try {
    const stu = await Student.findOne({
      email: req.user.email,
    });
    if (!stu) {
      return res.status(404).json({
        message: "No Student Found",
      });
    }
    const studentId = stu._id;

    const currentSemester = getCurrentSemester();

    // Check if feedback is open for the current semester
    const feedbackConfig = await FeedbackConfig.findOne({ semester: currentSemester });
    const isFeedbackOpen = feedbackConfig ? feedbackConfig.isOpen : true;

    // 1. Check if feedback instance already exists for this student + semester
    let feedbackInstance = await Feedback.findOne({
      student: studentId,
      semester: currentSemester,
    })
      .populate({
        path: "feedbacks.course",
        select: "name code",
      })
      .populate({
        path: "feedbacks.faculty",
        select: "name email dept",
      })
      .populate({
        path: "feedbacks.answers.question",
        select: "text type order isActive",
      });


    if (feedbackInstance) {
      // Already started / submitted
      if (feedbackInstance.submitted) {
        return res.status(200).json({
          email: stu.email,
          started: true,
          submitted: true,
          isFeedbackOpen,
          message: "Your feedback has been recorded",
        });
      }
      // If feedback is closed and student hasn't submitted yet
      if (!isFeedbackOpen) {
        return res.status(200).json({
          email: stu.email,
          started: true,
          submitted: false,
          isFeedbackOpen: false,
          message: "Feedback submission has been closed by the admin.",
        });
      }
      return res.status(200).json({
        email: stu.email,
        started: true,
        isFeedbackOpen,
        feedback: feedbackInstance,
      });
    }

    // If feedback is closed and student hasn't started yet
    if (!isFeedbackOpen) {
      return res.status(200).json({
        email: stu.email,
        started: false,
        submitted: false,
        isFeedbackOpen: false,
        message: "Feedback submission has been closed by the admin.",
      });
    }

    // 2. If not started → fetch student's enrolled courses + assigned faculty
    // Filter to only include courses from the current semester
    const enrollments = await Enrollment.find({ student: studentId }).populate({
      path: "course",
      match: { semester: currentSemester },
      populate: { path: "faculty", select: "name email dept" },
    });

    // Filter out enrollments where course is null (didn't match semester)
    const validEnrollments = enrollments.filter((e) => e.course != null);

    if (!validEnrollments.length) {
      return res.status(404).json({
        message: "Student is not enrolled in any courses for this semester",
      });
    }

    // Format data → courses with faculty
    const coursesWithFaculty = validEnrollments.map((enrollment) => ({
      courseId: enrollment.course._id,
      courseName: enrollment.course.name,
      courseCode: enrollment.course.code,
      faculty: enrollment.course.faculty.map((f) => ({
        facultyId: f._id,
        name: f.name,
        email: f.email,
        dept: f.dept,
      })),
    }));

    return res.status(200).json({
      email: stu.email,
      started: false,
      isFeedbackOpen,
      courses: coursesWithFaculty,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({
      message: "Error loading the student feedback dashboard",
    });
  }
};

export const selectFaculty = async (req, res) => {
  try {
    // Check if feedback is open
    const currentSemester = getCurrentSemester();
    const feedbackConfig = await FeedbackConfig.findOne({ semester: currentSemester });
    if (feedbackConfig && !feedbackConfig.isOpen) {
      return res.status(403).json({ message: "Feedback submission has been closed by the admin." });
    }

    const { selections } = req.body;
    // selections = [
    //   { courseId: "68db5b79...", facultyIds: ["68db66d7...", "68db66d8..."] },
    //   { courseId: "68db5b80...", facultyIds: ["68db66e1..."] },
    // ]

    const stu = await Student.findOne({ email: req.user.email });
    if (!stu) {
      return res.status(404).json({ message: "Student not found" });
    }

    const studentId = stu._id;
    const semester = getCurrentSemester();

    // Check if feedback already exists
    const existing = await Feedback.findOne({ student: studentId, semester });
    if (existing) {
      return res.status(400).json({ message: "Feedback already started" });
    }

    // Only this semester's courses can be given feedback (an old course's results are final)
    const enrollments = await Enrollment.find({ student: studentId }).populate({
      path: "course",
      match: { semester },
    });
    const enrolledCourseIds = enrollments.filter((e) => e.course).map((e) => e.course._id.toString());

    // Validation 1: Student enrolled in each selected course
    for (const sel of selections) {
      if (!enrolledCourseIds.includes(sel.courseId)) {
        return res.status(400).json({
          message: `Student not enrolled in course ${sel.courseId}`,
        });
      }

      const course = await Course.findById(sel.courseId).populate("faculty");
      if (!course) {
        return res
          .status(404)
          .json({ message: `Course ${sel.courseId} not found` });
      }

      // Validation 2: Each faculty must belong to that course
      const courseFacultyIds = course.faculty.map((f) => f._id.toString());
      for (const facId of sel.facultyIds) {
        if (!courseFacultyIds.includes(facId)) {
          return res.status(400).json({
            message: `Incorrect faculty selected for some course or courses`,
          });
        }
      }

      // Validation 3: Must select at least one faculty per course
      if (sel.facultyIds.length < 1) {
        return res.status(400).json({
          message: `At least one faculty must be selected for ${course.code}`,
        });
      }
    }

    // Fetch all questions for feedback initialization
    const questions = await Question.find();
    const answersTemplate = questions.map((q) => ({
      question: q._id,
      response: null,
    }));

    // Build facultyFeedbacks array
    const feedbacks = [];
    for (const sel of selections) {
      for (const facId of sel.facultyIds) {
        feedbacks.push({
          course: sel.courseId,
          faculty: facId,
          answers: answersTemplate,
          completed: false,
        });
      }
    }

    // Create Feedback document
    const newFeedback = new Feedback({
      student: studentId,
      semester,
      feedbacks,
      currentPage: 0,
      submitted: false,
    });

    await newFeedback.save();

    return res.status(201).json({
      message: "Feedback initialized successfully",
      feedbackId: newFeedback._id,
      totalFaculty: feedbacks.length,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({
      message: "Error selecting the faculty",
    });
  }
};

export const updateFeedback = async (req, res) => {
  try {
    // Check if feedback is open
    const currentSem = getCurrentSemester();
    const feedbackConfig = await FeedbackConfig.findOne({ semester: currentSem });
    if (feedbackConfig && !feedbackConfig.isOpen) {
      return res.status(403).json({ message: "Feedback submission has been closed by the admin." });
    }

    const { feedbacks, currentPage } = req.body;
    // console.log(feedbacks[0].answers);

    //  Identify the student
    const student = await Student.findOne({ email: req.user.email });
    if (!student) {
      return res.status(404).json({ message: "Student not found" });
    }

    // Find their feedback record for the current semester
    const feedback = await Feedback.findOne({ student: student._id, semester: getCurrentSemester() });
    if (!feedback) {
      return res.status(404).json({ message: "Feedback record not found" });
    }

    if (feedback.submitted) {
      return res.status(400).json({ message: "Feedback already submitted" });
    }
    // console.log(feedback.feedbacks)

    //  Update each page strictly
    for (const page of feedbacks) {
      const { courseId, facultyId, answers } = page;

      const existingEntry = feedback.feedbacks.find(
        (f) =>
          f.course.toString() === courseId &&
          f.faculty.toString() === facultyId
      );
      // console.log(existingEntry)

      if (!existingEntry) {
        return res.status(400).json({
          message: `No feedback entry found for course ${courseId} and faculty ${facultyId}`,
        });
      }

      for (const ans of answers) {
        if(ans.response===null){
          continue;
        }

        const existingAns = existingEntry.answers.find(
          (a) => a.question.toString() === ans.question
        );

        if (!existingAns) {
          return res.status(400).json({
            message: `Unknown question ${ans.question} for course ${courseId} and faculty ${facultyId}`,
          });
        }

        const question = await Question.findById(ans.question).select("type order");
        if (!question) {
          return res.status(400).json({
            message: `Question ${ans.question} not found in database`,
          });
        }

        // Validate response type
        if (question.type === "rating") {
          // Optional questions 14 and 15
          if ((question.order === 14 || question.order === 15) && (ans.response === null || ans.response === "")) {
            existingAns.response = null;
          } else {
            const val = Number(ans.response);
            if (!Number.isInteger(val) || val < 1 || val > 10) {
              return res.status(400).json({
                message: `Invalid rating (${ans.response}) for question ${question._id}. Expected 1–10.`,
              });
            }
            existingAns.response = val;
          }
        } else if (question.type === "text") {
          // Optional questions 16 and 17
          if ((question.order === 16 || question.order === 17) && (typeof ans.response !== "string" || ans.response.trim() === "")) {
             existingAns.response = "";
          } else {
            if (typeof ans.response !== "string" || ans.response.trim() === "") {
              return res.status(400).json({
                message: `Invalid text response for question ${question._id}`,
              });
            }
            existingAns.response = ans.response.trim();
          }
        }
      }

      // Mark as completed if all questions answered
      const everyAnswered = existingEntry.answers.every(
        (a) => a.response !== null && a.response !== ""
      );
      existingEntry.completed = everyAnswered;
    }

    // Update progress
    if (typeof currentPage === "number") {
      feedback.currentPage = currentPage;
    }

    await feedback.save();

    // Re-fetch fully populated updated instance for frontend
    const updatedFeedback = await Feedback.findById(feedback._id)
      .populate({
        path: "feedbacks.course feedbacks.faculty feedbacks.answers.question",
        select: "name code text type",
      })
      .lean();

    return res.status(200).json({
      message: "Feedback progress updated successfully",
      currentPage: feedback.currentPage,
      feedback: updatedFeedback,
    });
  } catch (err) {
    console.error("Error updating feedback:", err);
    return res.status(500).json({
      message: "Error saving feedback progress",
    });
  }
};

// Every submission updates its faculty's Analytics document, so students submitting at the same
// moment conflict and MongoDB asks all but one to retry. Submissions therefore run one after
// another, and a conflict that still happens (e.g. a second server process) is retried here.
// A failed attempt saves nothing, so a retry can't count a student twice.
const SUBMIT_RETRY_MS = 20 * 1000;
const SUBMIT_TURN_MS = 10 * 1000; // one stuck submission can't hold up the rest for longer
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isRetryable = (err) =>
  !!err?.hasErrorLabel?.("TransientTransactionError") || !!err?.hasErrorLabel?.("UnknownTransactionCommitResult");

let lastSubmission = Promise.resolve();
const inTurn = (work) => {
  const run = lastSubmission.then(work);
  const finished = run.catch(() => {});
  lastSubmission = lastSubmission.then(() => Promise.race([finished, wait(SUBMIT_TURN_MS)]));
  return run;
};

export const submitFeedback = (req, res) =>
  inTurn(async () => {
    const giveUpAt = Date.now() + SUBMIT_RETRY_MS;
    for (let attempt = 1; ; attempt++) {
      const err = await trySubmitFeedback(req, res);
      if (!err) return; // replied
      if (!isRetryable(err) || Date.now() > giveUpAt) {
        console.error("Error submitting feedback:", err);
        return res.status(500).json({
          message: "Error submitting feedback",
        });
      }
      await wait(Math.random() * Math.min(50 * attempt, 500));
    }
  });

// One attempt. Sends the reply, or returns the error if it failed (nothing is saved then).
const trySubmitFeedback = async (req, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    // Check if feedback is open
    const currentSem = getCurrentSemester();
    const feedbackConfig = await FeedbackConfig.findOne({ semester: currentSem }).session(session);
    if (feedbackConfig && !feedbackConfig.isOpen) {
      await session.abortTransaction();
      session.endSession();
      return void res.status(403).json({ message: "Feedback submission has been closed by the admin." });
    }

    const { feedbacks } = req.body;

    const student = await Student.findOne({ email: req.user.email }).session(session);
    if (!student) {
      await session.abortTransaction();
      session.endSession();
      return void res.status(404).json({ message: "Student not found" });
    }

    const feedback = await Feedback.findOne({ student: student._id, semester: getCurrentSemester() }).session(session);
    if (!feedback) {
      await session.abortTransaction();
      session.endSession();
      return void res.status(404).json({ message: "Feedback record not found" });
    }

    if (feedback.submitted) {
      await session.abortTransaction();
      session.endSession();
      return void res.status(400).json({ message: "Feedback already submitted" });
    }

    // Read once: looking up each question per answer made submissions slow and more likely to conflict
    const questionById = new Map(
      (await Question.find().select("type order").session(session)).map((q) => [q._id.toString(), q])
    );

    // --- Validation and population of responses ---
    for (const page of feedbacks) {
      const { courseId, facultyId, answers } = page;

      const existingEntry = feedback.feedbacks.find(
        (f) =>
          f.course.toString() === courseId &&
          f.faculty.toString() === facultyId
      );

      if (!existingEntry) {
        await session.abortTransaction();
        session.endSession();
        return void res.status(400).json({
          message: `No feedback entry found for course ${courseId} and faculty ${facultyId}`,
        });
      }

      for (const ans of answers) {
        const existingAns = existingEntry.answers.find(
          (a) => a.question.toString() === ans.question
        );

        if (!existingAns) {
          await session.abortTransaction();
          session.endSession();
          return void res.status(400).json({
            message: `Unknown question ${ans.question} for course ${courseId} and faculty ${facultyId}`,
          });
        }

        const question = questionById.get(ans.question);
        if (!question) {
          await session.abortTransaction();
          session.endSession();
          return void res.status(400).json({
            message: `Question ${ans.question} not found in database`,
          });
        }

        if (question.type === "rating") {
          // Optional questions 14 and 15
          if ((question.order === 14 || question.order === 15) && (ans.response === null || ans.response === "")) {
             existingAns.response = null;
          } else {
            const val = Number(ans.response);
            if (!Number.isInteger(val) || val < 1 || val > 10) {
              await session.abortTransaction();
              session.endSession();
              return void res.status(400).json({
                message: `Invalid rating (${ans.response}) for question ${question._id}. Expected 1–10.`,
              });
            }
            existingAns.response = val;
          }
        } else if (question.type === "text") {
          //  Text is now optional — only store if provided
          if (typeof ans.response === "string" && ans.response.trim() !== "") {
            existingAns.response = ans.response.trim();
          } else {
            existingAns.response = ""; // leave blank if not provided
          }
        }
      }

      //  Mark as completed only if all MANDATORY RATING questions are answered
      const everyAnswered = existingEntry.answers.map((a) => {
          const q = questionById.get(a.question.toString());
          if (!q) return false;
          
          // Optional questions: 14 and 15
          if (q.order === 14 || q.order === 15) {
            return true;
          }

          if (q.type === "rating") {
            return a.response !== null && a.response !== "";
          }
          return true; // text questions can be empty
        });

      existingEntry.completed = everyAnswered.every(Boolean);
    }

    // Reject if any page incomplete (mostly relies on frontend, but double check here)
    const incomplete = feedback.feedbacks.filter((f) => !f.completed);
    if (incomplete.length > 0) {
      // Just double check - maybe "completed" logic above is enough?
      // If we flagged it incomplete above, we fail here.
      // But if user skipped 14/15, we returned TRUE above, so it IS complete.
      await session.abortTransaction();
      session.endSession();
      return void res.status(400).json({
        message: "Cannot submit. Some mandatory feedback pages/questions are incomplete.",
        incompleteCount: incomplete.length,
      });
    }

    // --- Finalize submission ---
    feedback.submitted = true;
    feedback.currentPage = feedback.feedbacks.length;
    await feedback.save({ session });

    // --- Update Analytics ---
    for (const f of feedback.feedbacks) {
      const facultyId = f.faculty;
      const courseId = f.course;

      let analytics = await Analytics.findOne({ faculty: facultyId }).session(session);

      // Auto-create analytics document if missing for this faculty
      if (!analytics) {
        const allQuestions = await Question.find().session(session);
        const questionAnalytics = allQuestions.map((q) => ({
          question: q._id,
          average: 0,
          min: 0,
          max: 0,
          responseCount: 0,
          textResponses: [],
        }));
        analytics = new Analytics({
          faculty: facultyId,
          courses: [
            {
              course: courseId,
              questions: questionAnalytics,
              totalResponses: 0,
            },
          ],
        });
        await analytics.save({ session });
      }

      let courseEntry = analytics.courses.find(
        (c) => c.course.toString() === courseId.toString()
      );

      // Auto-create course analytics entry if missing
      if (!courseEntry) {
        const allQuestions = await Question.find().session(session);
        const questionAnalytics = allQuestions.map((q) => ({
          question: q._id,
          average: 0,
          min: 0,
          max: 0,
          responseCount: 0,
          textResponses: [],
        }));
        analytics.courses.push({
          course: courseId,
          questions: questionAnalytics,
          totalResponses: 0,
        });
        await analytics.save({ session });
        courseEntry = analytics.courses[analytics.courses.length - 1];
      }

      // --- Compute this student's average rating for the page ---
      const ratingAnswers = f.answers.filter(
        (a) => typeof a.response === "number"
      );
      const avgScore =
        ratingAnswers.length > 0
          ? ratingAnswers.reduce((sum, a) => sum + a.response, 0) /
            ratingAnswers.length
          : 0;

      // --- Update question analytics ---
      for (const ans of f.answers) {
        const question = questionById.get(ans.question.toString());
        if (!question) continue;

        let qEntry = courseEntry.questions.find(
          (q) => q.question.toString() === ans.question.toString()
        );

        if (!qEntry) {
          // Auto-create question analytics entry if missing
          courseEntry.questions.push({
            question: ans.question,
            average: 0,
            min: 0,
            max: 0,
            responseCount: 0,
            textResponses: [],
          });
          qEntry = courseEntry.questions[courseEntry.questions.length - 1];
        }

        if (question.type === "rating") {
          // Check if response exists (it might be skipped for optional Qs)
          if (ans.response !== null && ans.response !== "") {
            const val = Number(ans.response);
            
            // Backward Compatibility: If responseCount is missing, assume it matches totalResponses so far
            // Note: courseEntry.totalResponses IS THE OLD COUNT (before this increment)
            let currentQCount = qEntry.responseCount;
            if (currentQCount === undefined || currentQCount === null) {
              currentQCount = courseEntry.totalResponses; 
            }

            const newQCount = currentQCount + 1;

            // Update average, min, max using the QUESTION specific count
            qEntry.average =
              (qEntry.average * currentQCount + val) / newQCount;
            qEntry.min =
              newQCount === 1 ? val : Math.min(qEntry.min, val);
            qEntry.max =
              newQCount === 1 ? val : Math.max(qEntry.max, val);
            
            qEntry.responseCount = newQCount;
          }
          // If response is null (skipped), we do NOT update stats for this question
        } else if (question.type === "text") {
          // Only store if non-empty
          if (ans.response && ans.response.trim() !== "") {
            qEntry.textResponses.push({
              text: ans.response.trim().slice(0, 2000),
              score: parseFloat(avgScore.toFixed(2)),
            });
          }
        }
      }

      // Increment response count and save
      courseEntry.totalResponses += 1;
      courseEntry.lastUpdated = new Date();
      await analytics.save({ session });
    }

    await session.commitTransaction();
    session.endSession();

    return void res.status(200).json({
      message: "Feedback successfully submitted and analytics updated!",
    });
  } catch (err) {
    await session.abortTransaction().catch(() => {}); // already over if the commit itself failed
    session.endSession();
    return err;
  }
};  
// update the statistics of faculty with each submission