import { Router } from 'express';
import { me } from '../controllers/users';
const router = Router();
router.get('/me', me);
export default router;
