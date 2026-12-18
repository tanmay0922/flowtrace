const router = require('express').Router();
// never mounted anywhere — flowtrace should notice
router.delete('/purge', (req, res) => res.sendStatus(204));
module.exports = router;
