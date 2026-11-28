import express from "express";
const router = express.Router();
router.post("/", (req, res) => {
  res.json({ success: true, message: "Enquiry received successfully" });
});
export default router;
