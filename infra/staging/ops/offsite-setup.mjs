/**
 * One-time Backblaze setup (owner, 23 Dec 2026). The master key is used for these calls only: it is never written to
 * disk, printed or sent anywhere but Backblaze. Three narrower keys are made:
 *   server   write + read back, but NOT permanently delete: a stolen server key cannot destroy a backup
 *   recovery read only, kept by the owner away from the server
 *   monitor  may only list names (which encrypted sets exist), for the hourly check that runs on GitHub
 */
export const offsitePrefix = "laila26";
const hidden = (folder, days) => ({ fileNamePrefix: `${offsitePrefix}/${folder}/`, daysFromUploadingToHiding: days, daysFromHidingToDeleting: 1 });
// Backblaze removes old SETS by itself. There is no rule for laila26/objects/ (the photos): they are never removed.
export const offsiteLifecycle = [["hourly", 31], ["weekly", 62], ["monthly", 400]].flatMap(([tier, days]) => [hidden(`sets/${tier}`, days), hidden(`complete/${tier}`, days)]);
export const offsiteKeys = {
  server: ["listBuckets", "listFiles", "readFiles", "writeFiles"],
  recovery: ["listBuckets", "listFiles", "readFiles"],
  monitor: ["listFiles"]
};

export async function setUpBackblaze({ masterKeyId, masterKey, bucketName, fetcher = fetch }) {
  const problem = step => new Error(`Backblaze refused the step "${step}".`);
  const read = async (response, step) => {
    if (response.ok) return response.json();
    // Backblaze's own short code (for example "bad_auth_token", "duplicate_bucket_name") says what to fix; no key is in it.
    const code = (await response.json().catch(() => ({}))).code; const error = problem(step);
    if (/^[a-z_]{3,60}$/u.test(code ?? "")) error.message += ` Reason: ${code}`;
    throw error;
  };
  const account = await read(await fetcher("https://api.backblazeb2.com/b2api/v4/b2_authorize_account", { redirect: "error", signal: AbortSignal.timeout(30_000),
    headers: { authorization: "Basic " + Buffer.from(`${masterKeyId}:${masterKey}`).toString("base64") } }), "sign in");
  const api = account.apiInfo?.storageApi, apiUrl = new URL(api?.apiUrl ?? ""), s3Url = new URL(api?.s3ApiUrl ?? "");
  const region = /^s3\.([a-z0-9-]+)\.backblazeb2\.com$/u.exec(s3Url.hostname)?.[1];
  if (apiUrl.protocol !== "https:" || !apiUrl.hostname.endsWith(".backblazeb2.com") || s3Url.protocol !== "https:" || !region) throw problem("read account details");
  const call = async (name, body, step) => read(await fetcher(new URL(`/b2api/v4/${name}`, apiUrl).toString(), { method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
    headers: { authorization: account.authorizationToken, "content-type": "application/json" }, body: JSON.stringify({ accountId: account.accountId, ...body }) }), step);
  const bucket = await call("b2_create_bucket", { bucketName, bucketType: "allPrivate", fileLockEnabled: true, lifecycleRules: offsiteLifecycle }, "create the storage bucket");
  const locked = await call("b2_update_bucket", { bucketId: bucket.bucketId, defaultRetention: { mode: "governance", period: { duration: 30, unit: "days" } } }, "lock new backups for 30 days");
  const lock = locked.fileLockConfiguration?.value, retention = lock?.defaultRetention;
  if (lock?.isFileLockEnabled !== true || retention?.mode !== "governance" || retention?.period?.duration !== 30 || retention?.period?.unit !== "days" ||
      (locked.lifecycleRules ?? []).length !== offsiteLifecycle.length) throw problem("confirm the 30-day lock and clean-up rules");
  const keys = {};
  for (const [name, capabilities] of Object.entries(offsiteKeys)) {
    const made = await call("b2_create_key", { capabilities, keyName: `${offsitePrefix}-${name}`, bucketIds: [bucket.bucketId] }, `create the ${name} key`);
    if (JSON.stringify([...(made.capabilities ?? [])].sort()) !== JSON.stringify([...capabilities].sort())) throw problem(`confirm the ${name} key's limits`);
    keys[name] = { id: made.applicationKeyId, secret: made.applicationKey };
  }
  return { endpoint: s3Url.origin, region, bucket: bucketName, keys };
}
