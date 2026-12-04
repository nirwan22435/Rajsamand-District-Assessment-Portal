import express from 'express';
import os from 'os';
import { ServiceUnavailableError } from './errorHandler';

export interface UpstreamNodeState {
  id: string;
  weight: number;
  activeConnections: number;
  totalRequests: number;
  totalFailures: number;
  consecutiveFailures: number;
  circuitOpenUntil: number;
  avgLatencyMs: number;
}

/**
 * Weighted Least-Connections + Circuit Breaker Load Balancer for upstream services
 * (e.g., Gemini AI model pool and SMTP delivery nodes).
 */
export class UpstreamLoadBalancer {
  private readonly nodes: UpstreamNodeState[];
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private roundRobinCursor = 0;

  constructor(
    nodeIds: Array<{ id: string; weight?: number }>,
    options: { failureThreshold?: number; cooldownMs?: number } = {}
  ) {
    this.failureThreshold = options.failureThreshold ?? 3;
    this.cooldownMs = options.cooldownMs ?? 30_000;
    this.nodes = nodeIds.map((n) => ({
      id: n.id,
      weight: n.weight ?? 1,
      activeConnections: 0,
      totalRequests: 0,
      totalFailures: 0,
      consecutiveFailures: 0,
      circuitOpenUntil: 0,
      avgLatencyMs: 0,
    }));
  }

  /**
   * Returns ordered candidate nodes prioritizing healthy circuits and lowest weighted connections.
   */
  public getOrderedCandidates(): UpstreamNodeState[] {
    const now = Date.now();
    const healthy = this.nodes.filter((n) => now >= n.circuitOpenUntil);
    const pool = healthy.length > 0 ? healthy : [...this.nodes];

    // Rotate tie-breaker cursor for round-robin fairness when loads are equal
    const startOffset = this.roundRobinCursor % pool.length;
    this.roundRobinCursor = (this.roundRobinCursor + 1) % Math.max(1, pool.length);

    return [...pool].sort((a, b) => {
      const scoreA = a.activeConnections / Math.max(1, a.weight);
      const scoreB = b.activeConnections / Math.max(1, b.weight);
      if (scoreA !== scoreB) return scoreA - scoreB;
      const idxA = (pool.indexOf(a) - startOffset + pool.length) % pool.length;
      const idxB = (pool.indexOf(b) - startOffset + pool.length) % pool.length;
      return idxA - idxB;
    });
  }

  public async executeWithFailover<T>(
    operation: (nodeId: string) => Promise<T>
  ): Promise<{ result: T; nodeId: string; attempts: number }> {
    const candidates = this.getOrderedCandidates();
    let lastError: unknown = null;
    let attempts = 0;

    for (const node of candidates) {
      attempts += 1;
      node.activeConnections += 1;
      node.totalRequests += 1;
      const started = performance.now();

      try {
        const result = await operation(node.id);
        const elapsed = performance.now() - started;
        node.consecutiveFailures = 0;
        node.circuitOpenUntil = 0;
        node.avgLatencyMs =
          node.avgLatencyMs === 0
            ? Math.round(elapsed * 100) / 100
            : Math.round((node.avgLatencyMs * 0.7 + elapsed * 0.3) * 100) / 100;
        return { result, nodeId: node.id, attempts };
      } catch (err) {
        lastError = err;
        node.totalFailures += 1;
        node.consecutiveFailures += 1;
        if (node.consecutiveFailures >= this.failureThreshold) {
          node.circuitOpenUntil = Date.now() + this.cooldownMs;
        }
      } finally {
        node.activeConnections = Math.max(0, node.activeConnections - 1);
      }
    }

    throw lastError || new Error('All load-balanced upstream nodes failed.');
  }

  public getSnapshot() {
    const now = Date.now();
    return this.nodes.map((n) => ({
      id: n.id,
      weight: n.weight,
      status: now < n.circuitOpenUntil ? 'CIRCUIT_OPEN' : 'HEALTHY',
      activeConnections: n.activeConnections,
      totalRequests: n.totalRequests,
      totalFailures: n.totalFailures,
      avgLatencyMs: n.avgLatencyMs,
    }));
  }
}

/**
 * Instance-level load shedding, concurrency guard, and graceful draining state for horizontal load balancers.
 */
export class InstanceLoadController {
  public readonly instanceId: string;
  public readonly maxConcurrentRequests: number;
  private activeRequests = 0;
  private totalServed = 0;
  private totalShed = 0;
  private isDraining = false;

  constructor(maxConcurrentRequests = 500) {
    this.maxConcurrentRequests = maxConcurrentRequests;
    const hostname = os.hostname().slice(0, 16);
    this.instanceId = `rdaa-${hostname}-pid${process.pid}`;
  }

  public startDraining() {
    this.isDraining = true;
  }

  public isReady(): boolean {
    return !this.isDraining && this.activeRequests < this.maxConcurrentRequests;
  }

  public getMetrics() {
    return {
      instanceId: this.instanceId,
      workerPid: process.pid,
      cpuCount: os.cpus().length,
      uptimeSeconds: Math.round(process.uptime()),
      activeRequests: this.activeRequests,
      maxConcurrentRequests: this.maxConcurrentRequests,
      loadUtilizationPercent: Math.round((this.activeRequests / this.maxConcurrentRequests) * 1000) / 10,
      totalServed: this.totalServed,
      totalShed: this.totalShed,
      draining: this.isDraining,
      ready: this.isReady(),
    };
  }

  public middleware(): express.RequestHandler {
    return (req, res, next) => {
      res.setHeader('X-Instance-Id', this.instanceId);

      // Always allow health probes through so orchestrators/load balancers can inspect readiness
      if (req.path === '/api/health/live' || req.path === '/api/health/ready') {
        return next();
      }

      if (this.isDraining) {
        this.totalShed += 1;
        res.setHeader('Connection', 'close');
        return next(new ServiceUnavailableError('Server instance is draining for maintenance. Retry on another node.', 3));
      }

      if (this.activeRequests >= this.maxConcurrentRequests) {
        this.totalShed += 1;
        return next(new ServiceUnavailableError('Server is experiencing peak traffic. Please retry shortly.', 2));
      }

      this.activeRequests += 1;
      this.totalServed += 1;

      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          this.activeRequests = Math.max(0, this.activeRequests - 1);
        }
      };

      res.on('finish', release);
      res.on('close', release);
      return next();
    };
  }
}

export const instanceLoadController = new InstanceLoadController(
  Math.max(200, Number(process.env.MAX_CONCURRENT_REQUESTS) || 500)
);

export const geminiModelPool = new UpstreamLoadBalancer(
  [
    { id: 'gemini-3.6-flash', weight: 3 },
    { id: 'gemini-3.7-flash', weight: 3 },
    { id: 'gemini-3.5-flash', weight: 2 },
    { id: 'gemini-3.1-flash-lite', weight: 2 },
    { id: 'gemini-3.8-flash', weight: 2 },
    { id: 'gemini-2.5-flash', weight: 1 },
  ],
  { failureThreshold: 3, cooldownMs: 30_000 }
);
