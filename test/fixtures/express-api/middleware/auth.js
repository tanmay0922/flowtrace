exports.protect = (req, res, next) => (req.headers.authorization ? next() : res.sendStatus(401));
exports.admin = (req, res, next) => (req.user?.isAdmin ? next() : res.sendStatus(403));
