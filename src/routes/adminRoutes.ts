import { Router } from 'express';
import { authenticate, requireRole } from '../middleware/auth';
import * as admin from '../controllers/adminController';

const router = Router();
router.use(authenticate, requireRole('ADMIN'));

router.get('/login-activities', admin.listLoginActivities);
router.get('/login-activities/summary', admin.getLoginActivitiesSummary);

export default router;
