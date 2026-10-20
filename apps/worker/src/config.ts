import { isAbsolute } from "node:path";

export type WorkerConfig = {
  readonly port: number;
  readonly pollInterval: number;
} & (
  | { readonly enabled: false }
  | { readonly enabled: true; readonly databaseUrl: string; readonly privateObjectStorageRoot: string; readonly pncSynthetic?:true; readonly pncOcrPython?:string; readonly pncOcrPackages?:string }
);

export function parseWorkerConfig(env: Readonly<Record<string, string | undefined>>): WorkerConfig {
  if (env.WORKER_ENABLED !== "true" && env.WORKER_ENABLED !== "false") {
    throw new Error("WORKER_ENABLED must explicitly be true or false.");
  }
  function integer(name: string, fallback: string, maximum: number): number {
    const value = env[name] ?? fallback;
    if (!/^\d+$/u.test(value) || Number(value) < 1 || Number(value) > maximum) {
      throw new Error(`${name} must be an integer between 1 and ${maximum}.`);
    }
    return Number(value);
  }
  const common = {
    port: integer("WORKER_PORT", "3001", 65535),
    pollInterval: integer("WORKER_POLL_INTERVAL_MS", "250", 60000)
  };
  if (env.WORKER_ENABLED === "false") return { ...common, enabled: false };
  const databaseUrl = env.WORKER_DATABASE_URL;
  try {
    if (databaseUrl === undefined || !["postgres:", "postgresql:"].includes(new URL(databaseUrl).protocol)) {
      throw new Error("invalid database URL");
    }
  } catch {
    throw new Error("WORKER_DATABASE_URL must be a PostgreSQL URL when WORKER_ENABLED=true.");
  }
  const privateObjectStorageRoot = env.PRIVATE_OBJECT_STORAGE_ROOT;
  if (privateObjectStorageRoot === undefined || !isAbsolute(privateObjectStorageRoot)) {
    throw new Error("PRIVATE_OBJECT_STORAGE_ROOT must be an absolute path when WORKER_ENABLED=true.");
  }
  if(env.PNC_SYNTHETIC !== undefined && env.PNC_SYNTHETIC !== 'false' &&
 (env.PNC_SYNTHETIC !== 'true' || !['development','test','ci'].includes(env.BM_ENV ?? '')))throw new Error('PNC_SYNTHETIC requires an explicit local/test environment.');
 if((env.PNC_OCR_PYTHON===undefined)!==(env.PNC_OCR_PACKAGES===undefined)||env.PNC_OCR_PYTHON!==undefined&&(!isAbsolute(env.PNC_OCR_PYTHON)||!isAbsolute(env.PNC_OCR_PACKAGES??'')||env.PNC_SYNTHETIC==='true'))throw Error('PNC OCR requires absolute local Python/package paths and cannot use synthetic mode.');
 if(['staging','production'].includes(env.BM_ENV??'')&&(env.PNC_OCR_PYTHON!=='/usr/local/bin/python3.12'||env.PNC_OCR_PACKAGES!=='/opt/pnc-ocr/packages'))throw Error('PNC OCR requires the packaged container Python and package paths.');
 return { ...common, enabled: true, databaseUrl, privateObjectStorageRoot, ...(env.PNC_SYNTHETIC==='true'?{pncSynthetic:true as const}:{}),...(env.PNC_OCR_PYTHON&&env.PNC_OCR_PACKAGES?{pncOcrPython:env.PNC_OCR_PYTHON,pncOcrPackages:env.PNC_OCR_PACKAGES}:{}) };
}
