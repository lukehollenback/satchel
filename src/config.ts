import { isIPv6 } from "node:net";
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
  readonly ffmpegPath: string | null;
  readonly blenderPath: string | null;
  readonly bind: BindAddress;
  /** Without a slash at the end. */
  readonly publicBaseUrl: string;
  /** Null when Satchel makes its own and keeps it in `dataDir`. */
  readonly signingSecret: string | null;
  readonly uiPassword: string | null;
  /** Whether the web pages of licenses may be read (spec §7.1). */
  readonly licenseFetch: boolean;
}

export interface BindAddress {
  /** A name or an address, without the brackets of IPv6. */
  readonly host: string;
  /** 0 lets the system choose. */
  readonly port: number;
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

const bindSchema = z.string().transform((text, issues): BindAddress => {
  const [, address, name, digits] = /^(?:\[([^\]]+)\]|([^:[\]\s]+)):(\d{1,5})$/.exec(text) ?? [];
  const host = address ?? name ?? "";
  const port = Number(digits);
  if (host !== "" && port <= 65_535 && (address === undefined || isIPv6(address))) {
    return { host, port };
  }
  issues.addIssue("Expected an address and a port, such as 127.0.0.1:8480 or [::1]:8480.");
  return z.NEVER;
});

const baseUrlSchema = z
  .string()
  .refine((text) => {
    const url = URL.parse(text);
    const isWeb = url?.protocol === "http:" || url?.protocol === "https:";
    return isWeb && url.username === "" && url.password === "" && !/[?#]/.test(text);
  }, "Expected an http or https address, such as https://assets.example.com.")
  .transform((text) => new URL(text).href.replace(/\/+$/, ""));

const envSchema = z.object({
  LIBRARY_ROOT: z.string({ error: "Is required." }).min(1, "Is required."),
  DATA_DIR: z.string().min(1),
  JOB_CONCURRENCY: countSchema,
  EXTRACT_MAX_BYTES: sizeSchema,
  EXTRACT_MAX_FILES: countSchema,
  SEVENZIP_PATH: z.string().optional(),
  FFMPEG_PATH: z.string().optional(),
  BLENDER_PATH: z.string().optional(),
  BIND: bindSchema,
  PUBLIC_BASE_URL: baseUrlSchema,
  SIGNING_SECRET: z.string().min(32, "Expected at least 32 characters.").optional(),
  UI_PASSWORD: z.string().optional(),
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
    FFMPEG_PATH: env.FFMPEG_PATH || undefined,
    BLENDER_PATH: env.BLENDER_PATH || undefined,
    BIND: env.BIND || "127.0.0.1:8480",
    PUBLIC_BASE_URL: env.PUBLIC_BASE_URL || "http://localhost:8480",
    SIGNING_SECRET: env.SIGNING_SECRET || undefined,
    UI_PASSWORD: env.UI_PASSWORD || undefined,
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
    ffmpegPath: values.FFMPEG_PATH ?? null,
    blenderPath: values.BLENDER_PATH ?? null,
    bind: values.BIND,
    publicBaseUrl: values.PUBLIC_BASE_URL,
    signingSecret: values.SIGNING_SECRET ?? null,
    uiPassword: values.UI_PASSWORD ?? null,
    licenseFetch: values.LICENSE_FETCH === "true",
  };
}
