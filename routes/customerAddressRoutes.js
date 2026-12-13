const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const {
  getSavedAddresses,
  addSavedAddress,
  updateSavedAddress,
  deleteSavedAddress,
  setDefaultAddress,
} = require('../controllers/customerAddressController');

router.use(protect);

router.route('/')
  .get(getSavedAddresses)
  .post(addSavedAddress);

router.route('/:id')
  .put(updateSavedAddress)
  .delete(deleteSavedAddress);

router.route('/:id/default')
  .patch(setDefaultAddress);

module.exports = router;
