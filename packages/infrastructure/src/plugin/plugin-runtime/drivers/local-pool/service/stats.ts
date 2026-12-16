import type { PodStats, ServiceMetrics } from '../types';

import type { ServiceConfig } from './types';

const MAX_RESPONSE_TIME_SAMPLES = 1000;
const ERROR_RATE_WINDOW_MS = 5 * 60_000;
const MAX_OUTCOME_SAMPLES = 200;

export type RecentOutcomeStats = {
  total: number;
  failed: number;
  errorRate: number;
};

export class ServiceStats {
  private totalRequests = 0;
  private completedRequests = 0;
  private failedRequests = 0;
  private crashCount = 0;
  private responseTimes: number[] = [];
  private recentOutcomes: Array<{ at: number; failed: boolean }> = [];

  recordRequest(): void {
    this.totalRequests++;
  }

  recordCompleted(duration: number, now = Date.now()): void {
    this.completedRequests++;
    this.responseTimes.push(duration);
    // 只保留最近样本，避免长生命周期服务的指标数组无限增长。
    if (this.responseTimes.length > MAX_RESPONSE_TIME_SAMPLES) {
      this.responseTimes.shift();
    }
    this.recentOutcomes.push({ at: now, failed: false });
    this.pruneOutcomes(now);
  }

  recordFailed(now = Date.now()): void {
    this.failedRequests++;
    this.recentOutcomes.push({ at: now, failed: true });
    this.pruneOutcomes(now);
  }

  recordCrash(): void {
    this.crashCount++;
  }

  getRecentOutcomeStats(now = Date.now()): RecentOutcomeStats {
    this.pruneOutcomes(now);
    const total = this.recentOutcomes.length;
    if (total === 0) {
      return { total: 0, failed: 0, errorRate: 0 };
    }

    const failed = this.recentOutcomes.reduce((sum, entry) => sum + (entry.failed ? 1 : 0), 0);
    return {
      total,
      failed,
      errorRate: failed / total
    };
  }

  toMetrics(
    pods: PodStats,
    queueLength: number,
    config: ServiceConfig,
    now = Date.now()
  ): ServiceMetrics {
    const responseTime = this.getResponseTimeStats();
    const { errorRate } = this.getRecentOutcomeStats(now);

    return {
      pods,
      queueLength,
      responseTime,
      rps: 0,
      errorRate,
      crashCount: this.crashCount,
      totalRequests: this.totalRequests,
      maxPods: config.maxPods,
      minPods: config.minPods
    };
  }

  private pruneOutcomes(now: number): void {
    const cutoff = now - ERROR_RATE_WINDOW_MS;
    if (this.recentOutcomes.length > 0 && this.recentOutcomes[0]!.at < cutoff) {
      this.recentOutcomes = this.recentOutcomes.filter((entry) => entry.at >= cutoff);
    }
    if (this.recentOutcomes.length > MAX_OUTCOME_SAMPLES) {
      this.recentOutcomes = this.recentOutcomes.slice(-MAX_OUTCOME_SAMPLES);
    }
  }

  private getResponseTimeStats(): { avg: number; p95: number } {
    const sortedTimes = [...this.responseTimes].sort((a, b) => a - b);
    if (sortedTimes.length === 0) {
      return { avg: 0, p95: 0 };
    }

    const avg = sortedTimes.reduce((sum, duration) => sum + duration, 0) / sortedTimes.length;
    const p95Index = Math.floor(sortedTimes.length * 0.95);

    return {
      avg,
      p95: sortedTimes[p95Index] ?? sortedTimes[sortedTimes.length - 1]
    };
  }
}
