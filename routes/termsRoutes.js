const express = require('express');
const router = express.Router();
const termsController = require('../controllers/termsController');
const { protect, adminOnly } = require('../middleware/authMiddleware');

router.get('/:role', termsController.getTermsByRole);
router.post('/accept', protect, termsController.acceptTerms);
router.get('/admin/all', protect, adminOnly, termsController.adminGetAllTerms);
router.put('/admin/:role', protect, adminOnly, termsController.adminUpdateTerms);

module.exports = router;
