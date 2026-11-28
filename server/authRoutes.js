import express from "express";
const router = express.Router();
router.post("/login", (req, res) => {
  res.json({ success: true, token: "mock-jwt-token" });
});
router.post("/signup", (req, res) => {
  res.json({ success: true, token: "mock-jwt-token" });
});
export default router;
