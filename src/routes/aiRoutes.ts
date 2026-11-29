import { Router } from 'express';
import { authenticate, requireRole } from '../middleware/auth';
import { handleUploadScanAi } from '../middleware/upload';
import { classifyBettaImage } from '../controllers/aiClassifyController';

const router = Router();

// Wajib login, hanya untuk role seller/admin (ADMIN)
router.use(authenticate, requireRole('ADMIN'));

router.post('/classify', handleUploadScanAi, classifyBettaImage);

export default router;

