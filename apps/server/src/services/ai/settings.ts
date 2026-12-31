import { eq } from 'drizzle-orm';
import type { AppDb } from '../../db/index.js';
import { appSettings } from '../../db/schema.js';

export interface AiSettings {
  inboundAutoTranslate: boolean;
  draftTranslate: boolean;
  workingLanguage: string;
}

export const AI_SETTING_KEYS = {
  inbound: 'ai_translation_inbound_global',
  draft: 'ai_translation_draft_global',
  workingLanguage: 'ai_working_language',
} as const;

export function getSettingValue(db: AppDb, key: string): string | undefined {
  return db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, key)).get()?.value;
}

export function setSettingValue(db: AppDb, key: string, value: string): void {
  db.insert(appSettings).values({ key, value }).onConflictDoUpdate({ target: appSettings.key, set: { value } }).run();
}

export function getAiSettings(db: AppDb): AiSettings {
  return {
    inboundAutoTranslate: getSettingValue(db, AI_SETTING_KEYS.inbound) === '1',
    draftTranslate: getSettingValue(db, AI_SETTING_KEYS.draft) === '1',
    workingLanguage: getSettingValue(db, AI_SETTING_KEYS.workingLanguage)?.trim() || 'zh-CN',
  };
}

export function saveAiSettings(db: AppDb, patch: Partial<AiSettings>): AiSettings {
  if (patch.inboundAutoTranslate !== undefined) setSettingValue(db, AI_SETTING_KEYS.inbound, patch.inboundAutoTranslate ? '1' : '0');
  if (patch.draftTranslate !== undefined) setSettingValue(db, AI_SETTING_KEYS.draft, patch.draftTranslate ? '1' : '0');
  if (patch.workingLanguage !== undefined) setSettingValue(db, AI_SETTING_KEYS.workingLanguage, patch.workingLanguage);
  return getAiSettings(db);
}

export function userDraftKey(userId: number): string {
  return 'ai_translation_draft_user_' + userId;
}

export function getUserDraftTranslate(db: AppDb, userId: number): boolean {
  return getSettingValue(db, userDraftKey(userId)) === '1';
}

export function setUserDraftTranslate(db: AppDb, userId: number, enabled: boolean): void {
  setSettingValue(db, userDraftKey(userId), enabled ? '1' : '0');
}

export function isDraftTranslateAllowed(db: AppDb, userId: number): boolean {
  return getAiSettings(db).draftTranslate && getUserDraftTranslate(db, userId);
}
