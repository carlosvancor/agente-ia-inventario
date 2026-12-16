import { Router } from "express";
import { postLogin, getMe } from "../controllers/auth.controller";
import { requireAuth } from "../middlewares/auth.middleware";
import { loginLimiter } from "../middlewares/rate-limit.middleware";

const router = Router();

// POST /api/auth/login  → { token, usuario }  (rate-limit anti fuerza bruta)
router.post("/login", loginLimiter, postLogin);

// GET  /api/auth/me     → datos del usuario autenticado
router.get("/me", requireAuth, getMe);

export default router;
