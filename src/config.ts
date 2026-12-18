import { join, resolve } from "node:path";

import { z } from "zod";

export interface Config {
  readonly libraryRoot: string;
  readonly downloadsDir: string;
  readonly dataDir: string;
  readonly jobConcurrency: number;
  readonly extractMaxBytes: number;
  readonly extractMaxFiles: number;
  readonly sevenZipPath: string | null;
  /** Whether the web pages of licenses may be read (spec §7.1). */
  readonly licenseFetch: boolean;
}

const SIZE_UNITS: Readonly<Record<string, number>> = {
  "": 1,
  KiB: 1024,
  MiB: 1024 ** 2,
  GiB: 1024 ** 3,
};

const sizeSchema = z
  .string()
  .regex(/^\d+(KiB|MiB|GiB)?$/, "Expected a byte count with an optional KiB, MiB or GiB suffix.")
  .transform((text) => {
    const [, digits = "", unit = ""] = /^(\d+)(.*)$/.exec(text) ?? [];
    return Number(digits) * (SIZE_UNITS[unit] ?? 1);
  })
  .refine(Number.isSafeInteger, "Expected a size that is below 2^53 bytes.")
  .refine((bytes) => bytes > 0, "Expected a size greater than zero.");

const countSchema = z
  .string()
  .regex(/^[1-9]\d*$/, "Expected a positive whole number.")
  .transform(Number);

const envSchema = z.object({
  LIBRARY_ROOT: z.string({ error: "Is required." }).min(1, "Is required."),
  DATA_DIR: z.string().min(1),
  JOB_CONCURRENCY: countSchema,
  EXTRACT_MAX_BYTES: sizeSchema,
  EXTRACT_MAX_FILES: countSchema,
  SEVENZIP_PATH: z.string().optional(),
  LICENSE_FETCH: z.enum(["true", "false"], "Expected true or false."),
});

/** Reads the environment into a typed config, failing fast and naming each bad variable. */
export function loadConfig(env: Record<string, string | undefined>): Config {
  const parsed = envSchema.safeParse({
    LIBRARY_ROOT: env.LIBRARY_ROOT,
    DATA_DIR: env.DATA_DIR ?? "./data",
    JOB_CONCURRENCY: env.JOB_CONCURRENCY ?? "2",
    EXTRACT_MAX_BYTES: env.EXTRACT_MAX_BYTES ?? "20GiB",
    EXTRACT_MAX_FILES: env.EXTRACT_MAX_FILES ?? "200000",
    SEVENZIP_PATH: env.SEVENZIP_PATH || undefined,
    LICENSE_FETCH: env.LICENSE_FETCH ?? "true",
  });
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join(" ");
    throw new Error(`Invalid configuration. ${problems}`);
  }
  const values = parsed.data;
  const libraryRoot = resolve(values.LIBRARY_ROOT);
  return {
    libraryRoot,
    downloadsDir: join(libraryRoot, "downloads"),
    dataDir: resolve(values.DATA_DIR),
    jobConcurrency: values.JOB_CONCURRENCY,
    extractMaxBytes: values.EXTRACT_MAX_BYTES,
    extractMaxFiles: values.EXTRACT_MAX_FILES,
    sevenZipPath: values.SEVENZIP_PATH ?? null,
    licenseFetch: values.LICENSE_FETCH === "true",
  };
}
