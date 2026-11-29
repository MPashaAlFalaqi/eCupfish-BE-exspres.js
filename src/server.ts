import http from 'http';
import app from './app';
import { env } from './config/env';
import { initSocket } from './realtime/socket';
import { startAuctionWorker } from './realtime/auctionWorker';
import { verifyMailer } from './utils/mailer';

const httpServer = http.createServer(app);
initSocket(httpServer);
startAuctionWorker();

httpServer.listen(env.port, () => {
  console.log(`Server eCupFish berjalan di http://localhost:${env.port}`);
  void verifyMailer();
});
