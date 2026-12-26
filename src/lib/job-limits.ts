const ANON_INSTANCE = "anon";

/** Finished jobs kept per browser instance. `0` means unlimited. */
export const DEFAULT_MAX_JOBS_PER_INSTANCE = 2_000;
/** Finished jobs kept across the whole process. `0` means unlimited. */
export const DEFAULT_MAX_JOBS = 5_000;
/** Fresh finished jobs stay pinned this long so a batch/ZIP can still fetch them. */
export const DEFAULT_JOB_KEEP_MS = 12 * 60 * 60 * 1000;
/** Job ids accepted by one ZIP request. `0` means unlimited. */
export const DEFAULT_MAX_ZIP_JOBS = 5_000;

export type JobLimitConfig = {
  maxJobs: number;
  maxJobsPerInstance: number;
  keepMs: number;
  maxZipJobs: number;
};

export type PrunableJob = {
  jobId: string;
  instanceId?: string;
  status: string;
  updatedAt: number;
};

/**
 * Parse a non-negative integer limit. Missing/invalid values keep `fallback`.
 * `0` is valid and means unlimited.
 */
export function parseLimit(raw: string | undefined, fallback: number): number {
  if (raw == null) return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (!/^\d+$/.test(trimmed)) return fallback;
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return value;
}

export function jobLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): JobLimitConfig {
  return {
    maxJobs: parseLimit(env.OCTAVA_MAX_JOBS, DEFAULT_MAX_JOBS),
    maxJobsPerInstance: parseLimit(env.OCTAVA_MAX_JOBS_PER_INSTANCE, DEFAULT_MAX_JOBS_PER_INSTANCE),
    keepMs: parseLimit(env.OCTAVA_JOB_KEEP_MS, DEFAULT_JOB_KEEP_MS),
    maxZipJobs: parseLimit(env.OCTAVA_MAX_ZIP_JOBS, DEFAULT_MAX_ZIP_JOBS),
  };
}

export function isIdleJobStatus(status: string): boolean {
  return status === "done" || status === "error" || status === "cancelled";
}

function isFresh(job: PrunableJob, now: number, keepMs: number): boolean {
  return keepMs > 0 && now - job.updatedAt <= keepMs;
}

/**
 * Pick finished jobs that may be deleted. Queued and running jobs are never
 * selected, and they do not count toward the finished-job caps.
 */
export function selectJobsToEvict(
  jobs: Iterable<PrunableJob>,
  limits: Pick<JobLimitConfig, "maxJobs" | "maxJobsPerInstance" | "keepMs">,
  now: number,
): string[] {
  const idle: PrunableJob[] = [];
  for (const job of jobs) {
    if (isIdleJobStatus(job.status)) idle.push(job);
  }

  const drop = new Set<string>();
  const evictableOldestFirst = (list: PrunableJob[]) =>
    list
      .filter((job) => !drop.has(job.jobId) && !isFresh(job, now, limits.keepMs))
      .sort((a, b) => a.updatedAt - b.updatedAt);

  if (limits.maxJobsPerInstance > 0) {
    const grouped = new Map<string, PrunableJob[]>();
    for (const job of idle) {
      const key = job.instanceId || ANON_INSTANCE;
      const bucket = grouped.get(key);
      if (bucket) bucket.push(job);
      else grouped.set(key, [job]);
    }
    for (const group of grouped.values()) {
      let over = group.length - limits.maxJobsPerInstance;
      if (over <= 0) continue;
      for (const old of evictableOldestFirst(group)) {
        if (over <= 0) break;
        drop.add(old.jobId);
        over -= 1;
      }
    }
  }

  if (limits.maxJobs > 0) {
    const remaining = idle.filter((job) => !drop.has(job.jobId));
    let over = remaining.length - limits.maxJobs;
    if (over > 0) {
      for (const old of evictableOldestFirst(remaining)) {
        if (over <= 0) break;
        drop.add(old.jobId);
        over -= 1;
      }
    }
  }

  return [...drop];
}

export function parseZipJobIds(raw: unknown, maxZipJobs = jobLimitsFromEnv().maxZipJobs): string[] {
  let ids: string[] = [];
  if (Array.isArray(raw)) {
    ids = raw.map((id) => String(id).trim()).filter(Boolean);
  } else if (typeof raw === "string") {
    ids = raw
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
  }
  if (maxZipJobs > 0 && ids.length > maxZipJobs) return ids.slice(0, maxZipJobs);
  return ids;
}
