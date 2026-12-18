const { Router } = require('express');
const bookRoutes = require('./books');
const userRoutes = require('./users');
const { protect } = require('../middleware/auth');

const router = Router();
router.use('/books', bookRoutes);
router.use(protect);               // everything below needs auth
router.use('/users', userRoutes);

module.exports = router;
