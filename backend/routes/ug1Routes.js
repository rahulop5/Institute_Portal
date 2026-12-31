import express from "express";
import { ug1Status, ug1OpenMiddleware, sendUg1Code, verifyUg1Code, setUg1Password } from "../controllers/ug1LoginController.js";
import { ug1SendLimiter, ug1CodeLimiter } from "../utils/rateLimits.js";

const router = express.Router();

router.get("/status", ug1Status);
router.post("/send-code", ug1OpenMiddleware, ug1SendLimiter, sendUg1Code);
router.post("/verify-code", ug1OpenMiddleware, ug1CodeLimiter, verifyUg1Code);
router.post("/set-password", ug1OpenMiddleware, ug1CodeLimiter, setUg1Password);

export default router;
