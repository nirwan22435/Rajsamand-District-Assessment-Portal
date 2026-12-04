import cluster from 'cluster';
import os from 'os';

/**
 * Multi-core Node.js Cluster Load Balancer Entry Point.
 * Distributes incoming HTTP traffic across CPU workers using round-robin scheduling,
 * automatically respawns crashed workers, and supports graceful zero-downtime shutdown.
 *
 * Run via: npm run start:cluster (or set WEB_CONCURRENCY=<num>)
 */
const requestedWorkers = Number(process.env.WEB_CONCURRENCY) || Math.min(os.cpus().length, 4);
const workerCount = Math.max(1, requestedWorkers);

if (cluster.isPrimary) {
  cluster.schedulingPolicy = cluster.SCHED_RR;
  console.log(`[Cluster LB] Primary PID ${process.pid} starting ${workerCount} worker(s) with Round-Robin scheduling.`);

  let shuttingDown = false;

  for (let i = 0; i < workerCount; i++) {
    cluster.fork();
  }

  cluster.on('exit', (worker, code, signal) => {
    console.warn(`[Cluster LB] Worker PID ${worker.process.pid} exited (code=${code}, signal=${signal}).`);
    if (!shuttingDown) {
      console.log('[Cluster LB] Spawning replacement worker to maintain pool capacity...');
      cluster.fork();
    }
  });

  const gracefulShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Cluster LB] Received ${signal}. Gracefully draining workers...`);
    for (const id of Object.keys(cluster.workers || {})) {
      cluster.workers?.[id]?.process.kill(signal as NodeJS.Signals);
    }
    setTimeout(() => process.exit(0), 10_000).unref();
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
} else {
  // Worker process executes the Express application
  import('../server').catch((err) => {
    console.error(`[Cluster Worker ${process.pid}] Startup failed:`, err);
    process.exit(1);
  });
}
