/**
 * Scentralizowana konfiguracja modeli Gemini AI.
 * Wartości można nadpisywać za pomocą zmiennych środowiskowych w .env lub panelu Cloud Run.
 */
export const AI_MODELS = {
  // Model audio-to-audio czasu rzeczywistego (WebSockets BidiGenerateContent) dla połączeń telefonicznych
  VOICE_LIVE: process.env.GEMINI_VOICE_MODEL || 'models/gemini-live-1',

  // Model Flash do zadań tekstowych i multimodalnych (symulator czatu, ekstrakcja bazy wiedzy)
  TEXT_FLASH: process.env.GEMINI_TEXT_MODEL || 'gemini-3.8-flash',

  // Model do audytu i moderacji tenanta (TOS, ocena ryzyka)
  MODERATION: process.env.GEMINI_MODERATION_MODEL || process.env.GEMINI_TEXT_MODEL || 'gemini-3.8-flash',
};

export type GeminiLiveApiVersion = 'v1alpha' | 'v1beta';
export type GeminiThinkingLevel = 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH';

export interface ResolvedVoiceModelConfig {
  model: string;
  apiVersion: GeminiLiveApiVersion;
  isCanary: boolean;
  reason: string;
  thinkingLevel?: GeminiThinkingLevel;
  enableSessionResumption: boolean;
  enableContextCompression: boolean;
}

const VALID_THINKING_LEVELS: readonly GeminiThinkingLevel[] = ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH'];

function normalizeLiveModelId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'models/gemini-live-1';
  return trimmed.startsWith('models/') ? trimmed : `models/${trimmed}`;
}

function normalizePhoneLast9(phone?: string | null): string {
  if (!phone || typeof phone !== 'string') return '';
  const digits = phone.replace(/\D/g, '');
  return digits.length >= 9 ? digits.slice(-9) : '';
}

function parseThinkingLevel(raw?: unknown): GeminiThinkingLevel {
  if (typeof raw !== 'string') return 'MINIMAL';
  const upper = raw.trim().toUpperCase() as GeminiThinkingLevel;
  return VALID_THINKING_LEVELS.includes(upper) ? upper : 'MINIMAL';
}

/**
 * Wyznacza konfigurację modelu głosowego Gemini Live dla konkretnego połączenia (routing canary).
 *
 * Zmienne środowiskowe Cloud Run (puste = wyłączone, natychmiastowy rollback bez buildu):
 * - GEMINI_VOICE_MODEL: domyślny model produkcyjny (np. models/gemini-live-1)
 * - GEMINI_VOICE_THINKING_LEVEL: domyślny poziom rozumowania MINIMAL | LOW | MEDIUM | HIGH (domyślnie MINIMAL)
 * - GEMINI_VOICE_CANARY_MODEL: model testowy canary (domyślnie models/gemini-live-1)
 * - GEMINI_VOICE_CANARY_PHONES: lista numerów oddzielona przecinkami (np. +48459568507)
 * - GEMINI_VOICE_CANARY_TENANTS: lista ID tenantów oddzielona przecinkami
 * - GEMINI_VOICE_CANARY_THINKING_LEVEL: legacy alias dla poziomu rozumowania canary (MINIMAL | LOW | MEDIUM | HIGH)
 *
 * Dla modeli spoza rodziny gemini-live-1 / gemini-4-live (np. gemini-3.8-live) zachowuje
 * w 100% dotychczasowy protokół v1alpha bez dodatkowych pól w setupMessage.
 */
export function resolveVoiceModelConfig(params: {
  tenant?: { id?: string; assignedPhoneNumber?: string | null; personalSchedule?: any } | null;
  dialedNumber?: string | null;
}): ResolvedVoiceModelConfig {
  const { tenant, dialedNumber } = params;
  const baseModel = normalizeLiveModelId(process.env.GEMINI_VOICE_MODEL || AI_MODELS.VOICE_LIVE);

  let selectedModel = baseModel;
  let isCanary = false;
  let reason = 'default';

  const schedule = (tenant?.personalSchedule && typeof tenant.personalSchedule === 'object')
    ? (tenant.personalSchedule as Record<string, any>)
    : null;

  // 1. Najwyższy priorytet: jawne nadpisanie w personalSchedule tenanta (bez migracji DB)
  if (typeof schedule?.voiceModelOverride === 'string' && schedule.voiceModelOverride.trim().length > 0) {
    selectedModel = normalizeLiveModelId(schedule.voiceModelOverride);
    isCanary = selectedModel !== baseModel;
    reason = 'tenant_override';
  } else {
    // 2. Routing canary przez zmienne środowiskowe Cloud Run (numer docelowy / przypisany numer tenanta / ID tenanta)
    const canaryPhones = (process.env.GEMINI_VOICE_CANARY_PHONES || '')
      .split(',')
      .map(s => normalizePhoneLast9(s))
      .filter(Boolean);
    const canaryTenants = (process.env.GEMINI_VOICE_CANARY_TENANTS || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);

    if (canaryPhones.length > 0 || canaryTenants.length > 0) {
      const dialedLast9 = normalizePhoneLast9(dialedNumber);
      const assignedLast9 = normalizePhoneLast9(tenant?.assignedPhoneNumber);
      const canaryModel = normalizeLiveModelId(process.env.GEMINI_VOICE_CANARY_MODEL || 'models/gemini-live-1');

      if (dialedLast9 && canaryPhones.includes(dialedLast9)) {
        selectedModel = canaryModel;
        isCanary = true;
        reason = `canary_phone:${dialedLast9}`;
      } else if (assignedLast9 && canaryPhones.includes(assignedLast9)) {
        selectedModel = canaryModel;
        isCanary = true;
        reason = `canary_assigned_phone:${assignedLast9}`;
      } else if (tenant?.id && canaryTenants.includes(tenant.id)) {
        selectedModel = canaryModel;
        isCanary = true;
        reason = `canary_tenant:${tenant.id}`;
      }
    }
  }

  // Nowe możliwości (v1beta, thinkingLevel, sessionResumption, contextWindowCompression)
  // aktywujemy wyłącznie dla gemini-live-1 / gemini-4-live, aby nie zmieniać ani jednego bajtu
  // w połączeniach produkcyjnych na gemini-3.8-live.
  const isLive1OrNewer = /^models\/gemini-(live-1|4-live)/.test(selectedModel);

  if (!isLive1OrNewer) {
    return {
      model: selectedModel,
      apiVersion: process.env.GEMINI_VOICE_API_VERSION === 'v1beta' ? 'v1beta' : 'v1alpha',
      isCanary,
      reason,
      enableSessionResumption: false,
      enableContextCompression: false
    };
  }

  const thinkingLevel = parseThinkingLevel(
    schedule?.voiceThinkingLevelOverride ?? process.env.GEMINI_VOICE_THINKING_LEVEL ?? process.env.GEMINI_VOICE_CANARY_THINKING_LEVEL ?? 'MINIMAL'
  );

  return {
    model: selectedModel,
    apiVersion: 'v1beta',
    isCanary,
    reason,
    thinkingLevel,
    enableSessionResumption: true,
    enableContextCompression: true
  };
}
