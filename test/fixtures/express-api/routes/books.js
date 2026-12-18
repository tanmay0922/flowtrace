const express = require('express');
const ctrl = require('../controllers/books');
const { protect, admin } = require('../middleware/auth');
const router = express.Router();

router.get('/', ctrl.list);
router.route('/:id')
  .get(ctrl.get)
  .put(protect, admin, ctrl.update);
router.post('/', protect, ctrl.create);

module.exports = router;
