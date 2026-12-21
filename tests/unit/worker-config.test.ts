import { describe, expect, it } from "vitest";
import { parseWorkerConfig } from "../../apps/worker/src/config.js";
import { resolve } from "node:path";

const enabled = {
  WORKER_ENABLED: "true",
  WORKER_DATABASE_URL: "postgresql://synthetic:synthetic@127.0.0.1/bm_test",
  PRIVATE_OBJECT_STORAGE_ROOT: resolve(".local/synthetic-worker-evidence")
};
describe("explicit worker configuration", () => {
  it('configures license email without enabling general operational email', () => {
    const env = { ...enabled, BM_ENV: 'staging', PNC_OCR_PYTHON: '/usr/local/bin/python3.12', PNC_OCR_PACKAGES: '/opt/pnc-ocr/packages',
      LICENSE_REMINDER_EMAIL_ENABLED: 'true', LICENSE_REMINDER_EMAIL_FROM: 'test@example.invalid', RESEND_API_KEY: 'synthetic', APP_ORIGIN: 'https://staging.example.invalid' };
    expect(parseWorkerConfig(env)).toMatchObject({ licenseReminderEmail: { from: 'test@example.invalid', apiKey: 'synthetic' } });
    expect(parseWorkerConfig(env)).not.toHaveProperty('notificationEmail');
    expect(parseWorkerConfig({ ...env, LICENSE_REMINDER_EMAIL_ENABLED: 'false' })).not.toHaveProperty('licenseReminderEmail');
    for (const changes of [{ LICENSE_REMINDER_EMAIL_ENABLED: 'yes' }, { BM_ENV: 'test' }, { LICENSE_REMINDER_EMAIL_FROM: '' },
      { RESEND_API_KEY: '' }, { APP_ORIGIN: 'http://localhost' }]) {
      expect(() => parseWorkerConfig({ ...env, ...changes })).toThrow(/license reminder email/i);
    }
    expect(() => parseWorkerConfig({ ...env, NOTIFICATION_CAPTURE_ROOT: resolve('.local/capture') })).toThrow('Notification capture requires a local environment');
  });
  it('takes an optional Anthropic key for PNC reading and ignores a malformed one without failing or disclosing it',()=>{
    const key='sk-ant-api03-'+'a'.repeat(40);
    expect(parseWorkerConfig({...enabled,ANTHROPIC_API_KEY:key})).toMatchObject({pncClaudeApiKey:key});
    expect(parseWorkerConfig({...enabled,ANTHROPIC_API_KEY:`"${key}"`})).toMatchObject({pncClaudeApiKey:key});
    expect(parseWorkerConfig({...enabled})).not.toHaveProperty('pncClaudeApiKey');
    expect(parseWorkerConfig({...enabled,ANTHROPIC_API_KEY:''})).not.toHaveProperty('pncClaudeApiKey');
    expect(parseWorkerConfig({...enabled,ANTHROPIC_API_KEY:'not-a-key do-not-disclose'})).not.toHaveProperty('pncClaudeApiKey');
    // Personal keys from the Claude Console start with sk-ant-usr- (18 Nov 2026).
    expect(parseWorkerConfig({...enabled,ANTHROPIC_API_KEY:'sk-ant-usr-'+'b'.repeat(90)})).toMatchObject({pncClaudeApiKey:'sk-ant-usr-'+'b'.repeat(90)});
  });
  it('requires packaged OCR paths in deployed workers without disclosing supplied values',()=>{
    const paths={PNC_OCR_PYTHON:'/usr/local/bin/python3.12',PNC_OCR_PACKAGES:'/opt/pnc-ocr/packages'};
    expect(parseWorkerConfig({...enabled,BM_ENV:'staging',...paths})).toMatchObject({pncOcrPython:paths.PNC_OCR_PYTHON,pncOcrPackages:paths.PNC_OCR_PACKAGES});
    for(const BM_ENV of ['staging','production'])for(const supplied of [{},{...paths,PNC_OCR_PYTHON:''},{...paths,PNC_OCR_PACKAGES:'/private/do-not-disclose'},{...paths,PNC_OCR_PYTHON:'D:/python.exe'}]){
      expect(()=>parseWorkerConfig({...enabled,BM_ENV,...supplied})).toThrow('PNC OCR');
      try{parseWorkerConfig({...enabled,BM_ENV,...supplied});}catch(error){expect(String(error)).not.toContain('do-not-disclose');}
    }
  });
  it('requires paired absolute local OCR runtime paths and rejects synthetic/OCR ambiguity',()=>{
    const python=resolve('.local/python/python.exe'),packages=resolve('.local/rapidocr');
    expect(parseWorkerConfig({...enabled,PNC_OCR_PYTHON:python,PNC_OCR_PACKAGES:packages})).toMatchObject({pncOcrPython:python,pncOcrPackages:packages});
    expect(()=>parseWorkerConfig({...enabled,PNC_OCR_PYTHON:python})).toThrow('PNC OCR');
    expect(()=>parseWorkerConfig({...enabled,PNC_OCR_PYTHON:'https://example.invalid/python',PNC_OCR_PACKAGES:packages})).toThrow('PNC OCR');
    expect(()=>parseWorkerConfig({...enabled,PNC_OCR_PYTHON:python,PNC_OCR_PACKAGES:packages,PNC_SYNTHETIC:'true',BM_ENV:'test'})).toThrow('PNC OCR');
  });
  it("accepts valid enabled configuration", () => {
    expect(parseWorkerConfig(enabled)).toMatchObject({ enabled: true });
  });
  it.each([undefined, "", "TRUE", "0"])("rejects absent or ambiguous enable flag %s", (flag) => {
    expect(() => parseWorkerConfig({ ...enabled, WORKER_ENABLED: flag })).toThrow("WORKER_ENABLED");
  });
  it.each([undefined, "", "https://example.invalid"])("rejects enabled worker database %s", (database) => {
    expect(() => parseWorkerConfig({ ...enabled, WORKER_DATABASE_URL: database })).toThrow("WORKER_DATABASE_URL");
  });
  it.each([undefined, "", "relative/path"])("rejects enabled worker private storage root %s", (root) => {
    expect(() => parseWorkerConfig({ ...enabled, PRIVATE_OBJECT_STORAGE_ROOT: root }))
      .toThrow("PRIVATE_OBJECT_STORAGE_ROOT");
  });
  it("requires intentional disabled mode but no processing credentials in it", () => {
    expect(parseWorkerConfig({ WORKER_ENABLED: "false" })).toEqual({ enabled: false, port: 3001, pollInterval: 250, idlePollMax: 5000 });
  });
  it.each(["0", "-1", "250ms", "NaN", "60001"])("rejects invalid polling interval %s", (interval) => {
    expect(() => parseWorkerConfig({ ...enabled, WORKER_POLL_INTERVAL_MS: interval })).toThrow("WORKER_POLL_INTERVAL_MS");
  });
});
