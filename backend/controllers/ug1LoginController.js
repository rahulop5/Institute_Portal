// First-time login for UG1 students: they never received a password, so /ug1 on the site
// lets them prove their email with a code and choose one. Only their accounts can use it, and
// only until M26 ends (m26EndsAt). Everyone else keeps using /auth.
import bcrypt from "bcryptjs";
import crypto from "crypto";
import nodemailer from "nodemailer";
import User from "../models/User.js";
import Student from "../models/feedback/Student.js";
import { checkOtp, signToken } from "./authController.js";
import { str, normEmail } from "../utils/security.js";
import { m26EndsAt } from "../utils/semesterUtils.js";

// B.Tech 2026 batch: S2026 + program (001 CSE, 002 ECE, 003 AI&DS) + 4 digits.
const UG1_ROLL = /^S2026(001|002|003)\d{4}$/;
// 2025 batch students who take all the UG1 courses (and no others) in M26. Students with only a
// few UG1 courses to repeat are not included: they log in as usual.
const UG1_REPEAT_ROLLS = ["S20250010056", "S20250010235", "S20250020281", "S20250020308", "S20250020364"];
const CODE_TTL_MS = 10 * 60 * 1000;
const RESEND_AFTER_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_CODES_PER_DAY = 5;

// Same answer for every email, so the form can't be used to find accounts.
const CODE_SENT = { message: "If this is a UG1 student's email, a code has been sent to it." };
const CODE_INVALID = { message: "That code is wrong or has expired.", codeInvalid: true };

const isOpen = () => new Date() < m26EndsAt();

export const ug1Status = (req, res) => res.json({ open: isOpen(), closesAt: m26EndsAt() });

export const ug1OpenMiddleware = (req, res, next) => {
  if (!isOpen()) return res.status(410).json({ message: "This link has closed.", closed: true });
  next();
};

async function findUg1User(email) {
  const user = await User.findOne({ email, role: "Student" });
  if (!user) return null;
  const isUg1 = await Student.exists({
    _id: user.referenceId,
    $or: [{ rollNumber: UG1_ROLL }, { rollNumber: { $in: UG1_REPEAT_ROLLS } }],
  });
  return isUg1 ? user : null;
}

// A few reused connections: the whole batch may ask for codes at the same time, and Gmail
// refuses too many connections at once.
const mailer = nodemailer.createTransport({
  service: "gmail",
  pool: true,
  maxConnections: 3,
  auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS },
});
// Without a listener, a dropped idle connection would crash the server.
mailer.on("error", (error) => console.error("UG1 mail connection:", error.message));

export const sendUg1Code = async (req, res) => {
  try {
    const email = normEmail(req.body?.email);
    if (!email) return res.status(400).json({ message: "Enter your email" });
    const user = await findUg1User(email);
    if (!user) return res.json(CODE_SENT);

    const now = Date.now();
    const lastSent = user.lastOtpSentAt?.getTime() ?? 0;
    if (now - lastSent < RESEND_AFTER_MS) {
      return res.status(429).json({ message: "A code was sent less than a minute ago. Check your inbox, or wait a minute and try again." });
    }
    const sentToday = now - lastSent < DAY_MS ? user.otpAttemptCount || 0 : 0;
    if (sentToday >= MAX_CODES_PER_DAY) {
      return res.status(429).json({ message: "You've reached today's limit for codes. Try again tomorrow." });
    }

    const code = crypto.randomInt(100000, 1000000).toString();
    const resetOtp = await bcrypt.hash(code, 10); // only the hash is stored
    // updateOne, not save(): these accounts have a blank password, which save() rejects.
    // Matching lastOtpSentAt means two requests at once send one code, not two.
    const claimed = await User.updateOne(
      { _id: user._id, lastOtpSentAt: user.lastOtpSentAt ?? null },
      {
        $set: {
          resetOtp,
          resetOtpExpire: new Date(now + CODE_TTL_MS),
          otpVerifyAttempts: 0,
          lastOtpSentAt: new Date(now),
          otpAttemptCount: sentToday + 1,
        },
      }
    );
    if (!claimed.modifiedCount) return res.json(CODE_SENT);

    // Not awaited: the response time must not depend on whether the account exists.
    mailer
      .sendMail({
        from: process.env.EMAIL_USER,
        to: user.email,
        subject: "Your Institute Portal login code",
        text: `Hello from IIITS Portal Support,\n\nYour code to set up your Institute Portal login is: ${code}\n\nIt expires in 10 minutes. If you did not ask for this, ignore this email.`,
      })
      .catch(async (error) => {
        console.error("UG1 code email failed:", error.message);
        // Nothing arrived, so let them ask again straight away without losing one of today's codes.
        await User.updateOne(
          { _id: user._id, resetOtp },
          { $set: { otpAttemptCount: sentToday }, $unset: { resetOtp: "", resetOtpExpire: "", lastOtpSentAt: "" } }
        );
      })
      .catch((error) => console.error("UG1 code cleanup failed:", error.message));
    return res.json(CODE_SENT);
  } catch (err) {
    console.error("UG1 send code failed:", err);
    return res.status(500).json({ message: "Couldn't send the code. Try again." });
  }
};

// The account, if it is a UG1 one and the code is right. Uses up one of the code's tries.
async function checkUg1Code(body) {
  const email = normEmail(body?.email);
  if (!email || !(await findUg1User(email))) return null;
  return checkOtp(body);
}

export const verifyUg1Code = async (req, res) => {
  try {
    if (!(await checkUg1Code(req.body))) return res.status(400).json(CODE_INVALID);
    return res.json({ message: "Code verified" });
  } catch (err) {
    console.error("UG1 verify code failed:", err);
    return res.status(500).json({ message: "Couldn't check the code. Try again." });
  }
};

export const setUg1Password = async (req, res) => {
  try {
    const newPassword = str(req.body?.newPassword);
    if (!newPassword || newPassword.length < 8 || Buffer.byteLength(newPassword, "utf8") > 72) {
      return res.status(400).json({ message: "Use at least 8 characters and at most 72 UTF-8 bytes." });
    }
    const user = await checkUg1Code(req.body);
    if (!user) return res.status(400).json(CODE_INVALID);

    // Same change as /auth/reset-password; matching the code means it works only once.
    const updated = await User.findOneAndUpdate(
      { _id: user._id, password: user.password, resetOtp: user.resetOtp, resetOtpExpire: { $gt: new Date() } },
      {
        $set: { password: await bcrypt.hash(newPassword, 10), passwordChangedAt: new Date(), mustSetPassword: false, otpVerifyAttempts: 0 },
        $unset: { resetOtp: "", resetOtpExpire: "" },
      },
      { new: true }
    );
    if (!updated) return res.status(400).json(CODE_INVALID);
    return res.json({ name: "User", role: updated.role, token: signToken(updated) });
  } catch (err) {
    console.error("UG1 set password failed:", err);
    return res.status(500).json({ message: "Couldn't set your password. Try again." });
  }
};
