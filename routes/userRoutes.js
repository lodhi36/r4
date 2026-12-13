const express = require('express');
const { getFeedProfiles, blockUser, unblockUser, updateUserProfile, updatePhoneWithOtp } = require('../controllers/userController');
const { protect } = require('../middleware/authMiddleware');

const router = express.Router();

router.get('/feed', protect, getFeedProfiles);
router.post('/block/:id', protect, blockUser);
router.post('/unblock/:id', protect, unblockUser);
router.put('/update-profile', protect, updateUserProfile);
router.post('/update-profile', protect, updateUserProfile);
router.put('/:id', protect, updateUserProfile);
router.post('/update-phone', protect, updatePhoneWithOtp);

module.exports = router;
