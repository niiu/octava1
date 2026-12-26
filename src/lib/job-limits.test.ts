import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_JOB_KEEP_MS,
  DEFAULT_MAX_JOBS,
  DEFAULT_MAX_JOBS_PER_INSTANCE,
  DEFAULT_MAX_ZIP_JOBS,
  jobLimitsFromEnv,
  parseLimit,
  parseZipJobIds,
  selectJobsToEvict,
  type PrunableJob,
} from "./job-limits.ts";

function job(
  jobId: string,
  status: string,
  updatedAt: number,
  instanceId = "ins_aaaaaaaa",
): PrunableJob {
  return { jobId, status, updatedAt, instanceId };
}

describe("parseLimit", () => {
  it("keeps the fallback for missing or invalid values", () => {
    assert.equal(parseLimit(undefined, 48), 48);
    assert.equal(parseLimit("", 48), 48);
    assert.equal(parseLimit("nope", 48), 48);
    assert.equal(parseLimit("-1", 48), 48);
    assert.equal(parseLimit("1.5", 48), 48);
  });

  it("accepts 0 as unlimited and positive integers as caps", () => {
    assert.equal(parseLimit("0", 48), 0);
    assert.equal(parseLimit("130", 48), 130);
    assert.equal(parseLimit(" 2000 ", 48), 2000);
  });
});

describe("jobLimitsFromEnv", () => {
  it("uses defaults that cover a 130-track batch", () => {
    const limits = jobLimitsFromEnv({});
    assert.equal(limits.maxJobsPerInstance, DEFAULT_MAX_JOBS_PER_INSTANCE);
    assert.equal(limits.maxJobs, DEFAULT_MAX_JOBS);
    assert.equal(limits.keepMs, DEFAULT_JOB_KEEP_MS);
    assert.equal(limits.maxZipJobs, DEFAULT_MAX_ZIP_JOBS);
    assert.ok(limits.maxJobsPerInstance >= 130);
    assert.ok(limits.maxJobs >= 130);
    assert.ok(limits.maxZipJobs >= 130);
  });

  it("reads OCTAVA_* overrides including unlimited 0", () => {
    const limits = jobLimitsFromEnv({
      OCTAVA_MAX_JOBS: "0",
      OCTAVA_MAX_JOBS_PER_INSTANCE: "0",
      OCTAVA_JOB_KEEP_MS: "0",
      OCTAVA_MAX_ZIP_JOBS: "0",
    });
    assert.deepEqual(limits, {
      maxJobs: 0,
      maxJobsPerInstance: 0,
      keepMs: 0,
      maxZipJobs: 0,
    });
  });
});

describe("selectJobsToEvict", () => {
  const now = 1_700_000_000_000;
  const hour = 60 * 60 * 1000;

  it("never evicts queued or running jobs in a 130-track batch", () => {
    const jobs: PrunableJob[] = [];
    for (let i = 0; i < 80; i++) {
      jobs.push(job(`q${i}`, i === 0 ? "running" : "queued", now - i));
    }
    for (let i = 0; i < 50; i++) {
      jobs.push(job(`d${i}`, "done", now - 48 * hour - i));
    }
    const dropped = selectJobsToEvict(
      jobs,
      { maxJobs: 48, maxJobsPerInstance: 48, keepMs: 0 },
      now,
    );
    assert.equal(dropped.length, 2);
    assert.ok(dropped.every((id) => id.startsWith("d")));
    assert.equal(
      jobs.filter((item) => item.status === "queued" || item.status === "running").length,
      80,
    );
    assert.ok(!dropped.includes("q0"));
  });

  it("keeps a 130-file batch under the default caps", () => {
    const jobs: PrunableJob[] = [];
    for (let i = 0; i < 130; i++) {
      jobs.push(job(`d${i}`, "done", now - (130 - i) * 1000));
    }
    const dropped = selectJobsToEvict(
      jobs,
      {
        maxJobs: DEFAULT_MAX_JOBS,
        maxJobsPerInstance: DEFAULT_MAX_JOBS_PER_INSTANCE,
        keepMs: DEFAULT_JOB_KEEP_MS,
      },
      now,
    );
    assert.deepEqual(dropped, []);
  });

  it("does not prune fresh finished jobs even when a small cap is set", () => {
    const jobs: PrunableJob[] = [];
    for (let i = 0; i < 130; i++) {
      jobs.push(job(`d${i}`, "done", now - i * 1000));
    }
    const dropped = selectJobsToEvict(
      jobs,
      { maxJobs: 240, maxJobsPerInstance: 48, keepMs: 12 * hour },
      now,
    );
    assert.deepEqual(dropped, []);
  });

  it("evicts only stale finished jobs over the per-instance cap", () => {
    const jobs: PrunableJob[] = [
      job("old-a", "done", now - 20 * hour),
      job("old-b", "error", now - 19 * hour),
      job("fresh", "done", now - hour),
      job("queued", "queued", now - 30 * hour),
      job("running", "running", now - 30 * hour),
    ];
    const dropped = selectJobsToEvict(
      jobs,
      { maxJobs: 0, maxJobsPerInstance: 2, keepMs: 12 * hour },
      now,
    );
    assert.deepEqual(dropped, ["old-a"]);
  });

  it("treats 0 as unlimited and skips count-based eviction", () => {
    const jobs: PrunableJob[] = [];
    for (let i = 0; i < 200; i++) {
      jobs.push(job(`d${i}`, "done", now - 48 * hour - i));
    }
    const dropped = selectJobsToEvict(
      jobs,
      { maxJobs: 0, maxJobsPerInstance: 0, keepMs: 12 * hour },
      now,
    );
    assert.deepEqual(dropped, []);
  });
});

describe("parseZipJobIds", () => {
  it("keeps 130 ids from a POST body or GET query", () => {
    const ids = Array.from({ length: 130 }, (_, i) => `job_${i}`);
    assert.deepEqual(parseZipJobIds(ids, DEFAULT_MAX_ZIP_JOBS), ids);
    assert.deepEqual(parseZipJobIds(ids.join(","), DEFAULT_MAX_ZIP_JOBS), ids);
  });

  it("does not silently truncate at the old 40-id cap", () => {
    const ids = Array.from({ length: 80 }, (_, i) => `job_${i}`);
    assert.equal(parseZipJobIds(ids, DEFAULT_MAX_ZIP_JOBS).length, 80);
  });

  it("honors a configured cap and treats 0 as unlimited", () => {
    const ids = Array.from({ length: 10 }, (_, i) => `job_${i}`);
    assert.deepEqual(parseZipJobIds(ids, 4), ids.slice(0, 4));
    assert.deepEqual(parseZipJobIds(ids, 0), ids);
  });
});
