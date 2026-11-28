import express from "express";
const router = express.Router();
router.post("/", (req, res) => {
  res.json({ success: true, score: 88, message: "Growth audit generated successfully" });
});
export default router;
