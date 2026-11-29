import { Router } from 'express';
import { getProduct, listCategories, listProducts } from '../controllers/productController';
import { getStoreProfile } from '../controllers/chatController';

const router = Router();
router.get('/store', getStoreProfile);
router.get('/categories', listCategories);
router.get('/products', listProducts);
router.get('/products/:id', getProduct);
export default router;