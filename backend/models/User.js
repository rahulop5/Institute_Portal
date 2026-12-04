import mongoose from "mongoose";

const userschema=new mongoose.Schema({
    name: {type: String, required: false},
    email: {type: String, required: true, unique: true},
    password: {type: String, required: true},
    role: {
        type: String,
        enum: ["Student", "Faculty", "UGProjects", "AssistantDean", "PrivilegedUser", "Admin"],
        required: true,
    },
    referenceId: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
        refPath: "role",
    },
    lastlogin: {type: Date, required: true},
    resetOtp: { type: String },
    resetOtpExpire: { type: Date },
    lastOtpSentAt: { type: Date },
    otpAttemptCount: { type: Number, default: 0 },
    otpVerifyAttempts: { type: Number, default: 0 },
    // Tokens issued before this are rejected (set on password change / reset).
    passwordChangedAt: { type: Date },
    mustSetPassword: { type: Boolean, default: false },
});

export default mongoose.model("User", userschema);
