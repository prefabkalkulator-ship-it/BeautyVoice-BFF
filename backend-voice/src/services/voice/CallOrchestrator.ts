import { WebSocket } from 'ws';
import twilio from 'twilio';
import { AudioPipeline } from './AudioPipeline';
import { VADService } from './VADService';
import { GeminiClient } from './GeminiClient';
import { resolveVoiceModelConfig } from '../../config/aiModels';
import { prisma } from '../../prisma';
import { PushService } from '../PushService';

import { BookingService } from '../BookingService';
import {
  ensurePolishSummary,
  shouldRecordTranscriptForTenant,
  isPiiRedactionEnabledForTenant,
  generateCallTranscriptFromMulaw,
  sanitizeTranscriptPII
} from '../LanguageSafetyService';
import { getPolishGenitive, detectPolishGender, normalizePolishNameToNominative, getPolishVocative } from '../../prompts/systemPrompt';
import { PersonalAssistantWorker } from '../../jobs/PersonalAssistantWorker';

const bookingService = new BookingService();

export class CallOrchestrator {
  private twilioWs: WebSocket;
  private streamSid: string = '';
  private callSid: string = '';
  private ownerPhone: string = '';
  private dialedNumber: string = '';
  private transferAttempted: boolean = false;
  private isPostTransferFallback: boolean = false;
  
  private vadService!: VADService;
  private geminiClient!: GeminiClient;
  
  // Adaptive Jitter Buffer (200ms) & Barge-In State
  private agentSpeaking: boolean = false;
  private isTurnCanceled: boolean = false;
  private isTurnStreaming: boolean = false;
  private turnAudioQueue: Uint8Array[] = [];
  private turnBufferedDurationMs: number = 0;
  private readonly PREBUFFER_THRESHOLD_MS: number = 200; // 200ms poduszka rozbiegowa (1600 bajtów 8kHz mulaw)

  // Inactivity / Silence Watchdog (20s) & EndCall state
  private lastActivityTime: number = Date.now();
  private silencePromptSent: boolean = false;
  private silenceFarewellSent: boolean = false;
  private silenceWatchdogInterval: NodeJS.Timeout | null = null;
  private readonly SILENCE_TIMEOUT_MS: number = 20000; // 20 sekund ciszy / szumu w tle
  private shouldHangupAfterTurn: boolean = false;
  private hangupTimeout: NodeJS.Timeout | null = null;
  private isTerminating: boolean = false;
  private isTerminatedAudio: boolean = false;
  private farewellAudioDurationMs: number = 0;
  private farewellStartTime: number = 0;
  private isWaitingForFarewellTurn: boolean = false;
  private currentTurnAudioDurationMs: number = 0;
  private turnStartTime: number = 0;
  private isAwaitingUserAfterAction: boolean = false;
  private lastActionTimestamp: number = 0;

  // Call Duration Watchdog & Cost Protection
  private callDurationWarningSent: boolean = false;
  private isMaxDurationClosing: boolean = false;
  private maxDurationFallbackTimeout: NodeJS.Timeout | null = null;
  private readonly MAX_CALL_DURATION_MS_DEMO_CALLBACK: number = 300000; // 5 minut (limit czasu połączenia callback DEMO)
  private readonly CALL_DURATION_WARNING_MS_DEMO_CALLBACK: number = 255000; // 4 min 15 s
  private readonly MAX_CALL_DURATION_MS_STANDARD: number = 600000; // 10 minut (DEMO przychodzące, Gość, VIP)
  private readonly MAX_CALL_DURATION_MS_OWNER: number = 900000; // 15 minut (Właściciel)
  private readonly CALL_DURATION_WARNING_MS: number = 480000; // 8 minut
  private isLiveCallback: boolean = false;
  private customMaxDurationMs: number | null = null;
  private resolvedVoiceModel: string = '';
  private isCanaryModel: boolean = false;
  private isModelInteractionInProgress: boolean = false;
  private modelInteractionInProgressSince: number = 0;
  
  private voiceName: string = "Kore";
  private businessProfile: string = "solo";
  private bookingMode: string = "hourly";
  private tenantName: string = "BeautyVoice";
  private botName: string = "Ewa";
  private toneOfVoice: string = "profesjonalny";
  private tenantId: string = "";
  private callStartTime: number = 0;
  private hasSentGreeting: boolean = false;
  private callerPhone: string = "";
  private contextHistory: string = "";

  // Właściwości Asystenta Osobistego i Tożsamości
  private callerRole: 'OWNER' | 'VIP' | 'GUEST' | 'SPAM' = 'GUEST';
  private vipContact: any = null;
  private profession: string = '';
  private bioSummary: string = '';
  private bufferMinutes: number = 15;
  private ownerName: string = '';
  private ownerGender: string = 'MALE';
  private companyName: string = '';
  private businessCategory: string = '';
  private assistantRole: string = 'executive_gatekeeper';
  private defaultFormalityLevel: string = 'formal_pan_pani';
  private callSummaryFromAi: string | null = null;
  private callerNameFromAi: string | null = null;
  private bookedAppointments: string[] = [];
  private isMessageLeft: boolean = false;
  private callActionJournal: string[] = [];
  private isReturningCaller: boolean = false;
  private returningCallerName: string = '';
  private returningCallerGender: 'MALE' | 'FEMALE' | 'UNKNOWN' = 'UNKNOWN';

  // PIN & Confidential Knowledge State
  private ownerRequirePin: boolean = false;
  private isOwnerPinVerified: boolean = false;
  private ownerPinAttempts: number = 0;
  private isOwnerLocked: boolean = false;
  private confidentialTopics: string[] = [];
  private isConfidentialUnlocked: boolean = false;
  private confidentialPinAttempts: number = 0;

  private isReady: boolean = false;
  private twilioMessageBuffer: string[] = [];
  private outboundTaskId: string | null = null;
  private outboundAppointmentId: string | null = null;
  private confirmedCallLogId: string | null = null;
  private isConfirmedOutbound: boolean = false;
  private isCancelledOutbound: boolean = false;
  private isFirstOutboundTurnComplete: boolean = false;

  // Bufor RAM dla pełnej transkrypcji rozmów (Osobisty Ekspert & Premium B2B - Zero Data Retention dla audio)
  private shouldSaveTranscript: boolean = false;
  private piiRedactionEnabled: boolean = true;
  private secretPins: string[] = [];
  private callMulawChunks: Buffer[] = [];
  private callMulawTotalBytes: number = 0;
  private readonly MAX_TRANSCRIPT_AUDIO_BYTES: number = 8000 * 600; // maks. 10 min (4.8 MB RAM)

  constructor(twilioConnection: WebSocket) {
    this.twilioWs = twilioConnection;
    this.lastActivityTime = Date.now();
    this.callStartTime = Date.now();
    this.silenceWatchdogInterval = setInterval(() => this.checkSilenceTimeout(), 2000);
    
    this.twilioWs.on('message', async (message: string) => {
      const msgStr = message.toString();
      if (!this.isReady) {
        this.twilioMessageBuffer.push(msgStr);
        try {
          const data = JSON.parse(msgStr);
          if (data.event === 'start') {
            this.callSid = data.start.callSid || data.start.customParameters?.callSid || '';
            const dialedNumber = data.start.customParameters?.dialedNumber || 'unknown';
            this.dialedNumber = dialedNumber;
            const outboundTaskId = data.start.customParameters?.outboundTaskId;
            this.outboundTaskId = outboundTaskId || null;
            this.callerPhone = data.start.customParameters?.callerPhone || "";
            const tenantIdParam = data.start.customParameters?.tenantId;
            const maxDurationSecParam = Number(data.start.customParameters?.maxDurationSeconds);
            if (Number.isFinite(maxDurationSecParam) && maxDurationSecParam >= 30) {
              this.customMaxDurationMs = Math.round(maxDurationSecParam * 1000);
            }

            // --- SZYBKA ŚCIEŻKA: tylko tenant lookup (1-2 zapytania), potem natychmiast initAsync ---
            let tenant = null;
            if (tenantIdParam) {
              tenant = await prisma.tenant.findUnique({ where: { id: tenantIdParam }, include: { subscription: true } });
            }
            if (outboundTaskId) {
              try {
                const task = await prisma.outboundQueue.findUnique({ where: { id: outboundTaskId }, include: { tenant: true } });
                if (task) {
                  if (task.tenant && !tenant) tenant = task.tenant;
                  const payload = (typeof task.payload === 'object' && task.payload !== null) ? task.payload as any : {};
                  if (payload.appointmentId) {
                    this.outboundAppointmentId = payload.appointmentId;
                  }
                  if (payload.type === 'live_callback_30s') {
                    this.isLiveCallback = true;
                  }
                  if (!this.customMaxDurationMs && typeof payload.maxDurationSeconds === 'number' && payload.maxDurationSeconds >= 30) {
                    this.customMaxDurationMs = Math.round(payload.maxDurationSeconds * 1000);
                  }
                }
              } catch (err) {}
            }
            
            if (!tenant) {
              let normalizedDialed = dialedNumber;
              if (normalizedDialed !== 'unknown' && !normalizedDialed.startsWith('+')) {
                normalizedDialed = '+' + normalizedDialed;
              }
              tenant = await prisma.tenant.findFirst({
                where: { OR: [{ assignedPhoneNumber: normalizedDialed }, { phoneNumber: normalizedDialed }] },
                include: { subscription: true }
              });
            }
            
            if (!tenant) {
              tenant = await prisma.tenant.findFirst({
                where: { name: 'DEMO' },
                include: { subscription: true }
              });
            }

            if (tenant && (tenant.isSuspended || (tenant.subscription && (tenant.subscription.status === 'paused' || tenant.subscription.status === 'canceled' || tenant.subscription.status === 'expired')))) {
              console.log(`🚫 [CallOrchestrator] Połączenie odrzucone dla tenanta ${tenant.name} - konto zablokowane (isSuspended: ${tenant.isSuspended}, sub: ${tenant.subscription?.status})`);
              this.terminateTwilioCall();
              return;
            }

            // Uruchom Gemini NATYCHMIAST — asystent może się przywitać
            await this.initAsync(tenant);
          }
        } catch(e) {
          console.error('❌ [CallOrchestrator] Błąd obsługi zdarzenia start:', e);
        }
      } else {
        await this.handleTwilioMessage(msgStr);
      }
    });

    this.twilioWs.on('close', async () => {
      if (this.silenceWatchdogInterval) {
        clearInterval(this.silenceWatchdogInterval);
        this.silenceWatchdogInterval = null;
      }
      if (this.hangupTimeout) {
        clearTimeout(this.hangupTimeout);
        this.hangupTimeout = null;
      }
      if (this.maxDurationFallbackTimeout) {
        clearTimeout(this.maxDurationFallbackTimeout);
        this.maxDurationFallbackTimeout = null;
      }
      if (this.geminiClient) {
        const usage = this.geminiClient.getUsageSummary();
        const info = this.geminiClient.getModelInfo();
        const durSec = this.callStartTime ? Math.round((Date.now() - this.callStartTime) / 1000) : 0;
        const avgCachePct = usage.sumPromptTokens > 0
          ? Math.round((usage.sumCachedTokens / usage.sumPromptTokens) * 100)
          : 0;
        console.log(
          `📊 [Call Usage Summary] ${this.isCanaryModel ? 'CANARY' : 'STABLE'} ` +
          `tenant="${this.tenantName}" role=${this.callerRole} dialed="${this.dialedNumber}" ` +
          `dur=${durSec}s model=${info.model} api=${info.apiVersion}` +
          (info.thinkingLevel ? ` thinking=${info.thinkingLevel}` : '') +
          ` evts=${usage.turnsWithUsage} sumPrompt=${usage.sumPromptTokens} sumCached=${usage.sumCachedTokens} (${avgCachePct}%) ` +
          `sumResp=${usage.sumResponseTokens} sumThoughts=${usage.sumThoughtsTokens} ` +
          `lastPrompt=${usage.lastPromptTokens} lastCached=${usage.lastCachedTokens} resumes=${usage.resumptionsCount}`
        );
        this.geminiClient.close();
      }
      if (this.isLiveCallback && this.outboundTaskId) {
        await prisma.outboundQueue.updateMany({
          where: { id: this.outboundTaskId, status: 'in_progress' },
          data: { status: 'done', processedAt: new Date() }
        }).catch(e => console.warn('[CallOrchestrator] Błąd zamykania zadania live_callback_30s:', e));
      }
      if (this.callStartTime && this.tenantId) {
        const durationMs = Date.now() - this.callStartTime;
        const minutes = Math.ceil(durationMs / 60000);
        try {
          const currentSub = await prisma.subscription.findUnique({
            where: { tenantId: this.tenantId },
            include: { tenant: true }
          });

          if (currentSub) {
            const remainingMonthly = Math.max(0, currentSub.minutesIncluded - currentSub.minutesUsed);
            let newMinutesUsed = currentSub.minutesUsed;
            let newBonusMinutes = currentSub.bonusMinutes || 0;

            if (minutes <= remainingMonthly) {
              newMinutesUsed += minutes;
            } else {
              const overflow = minutes - remainingMonthly;
              newMinutesUsed += remainingMonthly;
              if (newBonusMinutes >= overflow) {
                newBonusMinutes -= overflow;
              } else {
                const stillUnpaid = overflow - newBonusMinutes;
                newBonusMinutes = 0;
                newMinutesUsed += stillUnpaid;
              }
            }

            const updatedSub = await prisma.subscription.update({
              where: { tenantId: this.tenantId },
              data: {
                minutesUsed: newMinutesUsed,
                bonusMinutes: newBonusMinutes
              },
              include: { tenant: true }
            });
            console.log(`[Billing] Dodano ${minutes} min. dla ${this.tenantId} (Miesięczne: ${updatedSub.minutesUsed}/${updatedSub.minutesIncluded}, Bonus nieprzepadający: ${updatedSub.bonusMinutes})`);
            
            const totalAvailableBefore = currentSub.minutesIncluded + (currentSub.bonusMinutes || 0);
            const totalUsedBefore = currentSub.minutesUsed;
            if (updatedSub.minutesUsed >= updatedSub.minutesIncluded && updatedSub.bonusMinutes === 0 && totalUsedBefore < totalAvailableBefore) {
              // Właśnie wyczerpano zarówno minuty pakietowe, jak i bonusowe
              if (updatedSub.tenant.fcmTokens && updatedSub.tenant.fcmTokens.length > 0) {
                await PushService.sendNotification(
                  updatedSub.tenant.fcmTokens,
                  'Wykorzystano pulę minut! 🕒',
                  `Wykorzystałeś swój pakiet ${updatedSub.minutesIncluded} minut oraz minuty bonusowe. Doładuj nieprzepadające minuty BLIKiem w zakładce Subskrypcja.`
                );
              }
            }
          }
        } catch(e) { console.error('[Billing error]', e); }

        // Zapis do rejestru połączeń (CallLog)
        try {
          const durationSeconds = Math.round(durationMs / 1000);

          // Sprawdzamy czy w trakcie tej rozmowy zapisano już CallLog (np. przez save_call_message)
          const callStartThreshold = this.callStartTime ? new Date(this.callStartTime) : new Date(Date.now() - 60 * 1000);
          let callLog = await prisma.callLog.findFirst({
            where: {
              tenantId: this.tenantId,
              callerPhone: this.callerPhone || 'nieznany',
              durationSeconds: 0,
              createdAt: { gte: callStartThreshold }
            },
            orderBy: { createdAt: 'desc' }
          });

          let resolvedSummary = this.callSummaryFromAi ? await ensurePolishSummary(this.callSummaryFromAi) : undefined;
          let resolvedCallerName = this.vipContact 
            ? this.vipContact.contactName 
            : (this.callerRole === 'OWNER' 
                ? (this.ownerName || this.tenantName) 
                : (this.callerNameFromAi || undefined));

          // Generowanie pełnej transkrypcji rozmowy (gdy shouldSaveTranscript=true) lub awaryjnego podsumowania AI po przedwczesnym rozłączeniu (needFallback=true)
          let resolvedTranscript: string | null = null;
          const needFallback = !resolvedSummary && this.callActionJournal.length === 0 && this.bookedAppointments.length === 0 && durationSeconds >= 15;
          if ((this.shouldSaveTranscript || needFallback) && this.callMulawChunks.length > 0 && durationSeconds >= 6) {
            const fullMulaw = Buffer.concat(this.callMulawChunks);
            this.callMulawChunks = []; // Natychmiastowe zwolnienie pamięci RAM (ZDR)
            this.callMulawTotalBytes = 0;

            const transcriptResult = await generateCallTranscriptFromMulaw(fullMulaw, {
              botName: this.botName || 'EVA',
              piiRedactionEnabled: this.piiRedactionEnabled,
              extraSecrets: this.secretPins,
              needFallbackSummary: needFallback,
              summaryOnly: !this.shouldSaveTranscript
            });

            if (this.shouldSaveTranscript && transcriptResult.transcript) {
              resolvedTranscript = transcriptResult.transcript;
              console.log(`📄 [CallOrchestrator] Wygenerowano pełną transkrypcję rozmowy (${resolvedTranscript.split('\n').length} linii).`);
            }
            if (!resolvedSummary && transcriptResult.fallbackSummary) {
              resolvedSummary = await ensurePolishSummary(transcriptResult.fallbackSummary);
              console.log(`📝 [CallOrchestrator] Wygenerowano awaryjne podsumowanie AI z audio po rozłączeniu: "${resolvedSummary}"`);
            }
            if (!resolvedCallerName && transcriptResult.fallbackCallerName) {
              resolvedCallerName = normalizePolishNameToNominative(transcriptResult.fallbackCallerName) || transcriptResult.fallbackCallerName;
              console.log(`👤 [CallOrchestrator] Odzyskano imię rozmówcy z nagrania po rozłączeniu: "${resolvedCallerName}"`);
            }
          } else {
            this.callMulawChunks = [];
            this.callMulawTotalBytes = 0;
          }

          // Jeśli AI nie przekazało podsumowania przez endCall, wygeneruj z faktów zarejestrowanych w TEJ konkretnej rozmowie
          if (!resolvedSummary) {
            if (this.callActionJournal.length > 0) {
              resolvedSummary = this.callActionJournal.join('\n');
            } else if (this.bookedAppointments.length > 0) {
              // Sprawdzamy appointment utworzony wyłącznie w trakcie TEJ rozmowy
              const recentAppt = await prisma.appointment.findFirst({
                where: {
                  id: { in: this.bookedAppointments }
                },
                include: { service: true }
              });

              if (recentAppt) {
                const dateStr = new Date(recentAppt.startTime).toLocaleString('pl-PL', { 
                  timeZone: 'Europe/Warsaw', 
                  weekday: 'long',
                  day: 'numeric',
                  month: 'long',
                  hour: '2-digit', 
                  minute: '2-digit' 
                });
                resolvedSummary = `[📅 Rezerwacja] ${recentAppt.customerName} zarezerwował termin na: ${dateStr} (${recentAppt.service?.name || 'Wizyta / Konsultacja'}).`;
                if (!resolvedCallerName && recentAppt.customerName && !recentAppt.customerName.includes('Połączenie')) {
                  resolvedCallerName = recentAppt.customerName;
                }
              }
            } else if (durationSeconds < 15) {
              resolvedSummary = `[Rozłączenie] Rozmówca rozłączył się po odsłuchaniu powitania (brak wypowiedzi).`;
            } else {
              const min = Math.ceil(durationSeconds / 60);
              resolvedSummary = `[ℹ️ Rozmowa informacyjna] Połączenie z dzwoniącym (${min} min). Asystent udzielił informacji o ofercie i zasadach współpracy.`;
            }
          }

          if (resolvedSummary) {
            resolvedSummary = sanitizeTranscriptPII(resolvedSummary, this.piiRedactionEnabled, this.secretPins);
          }

          const isAbandoned = durationSeconds < 15 && this.callActionJournal.length === 0 && this.bookedAppointments.length === 0;

          if (this.confirmedCallLogId) {
            callLog = await prisma.callLog.update({
              where: { id: this.confirmedCallLogId },
              data: { 
                durationSeconds,
                summary: resolvedSummary || undefined,
                transcript: resolvedTranscript || undefined,
                callerName: resolvedCallerName || undefined,
                isProcessed: true
              }
            });
            console.log(`📝 [CallOrchestrator] Zaktualizowano confirmed CallLog (${callLog.id}) czasem: ${durationSeconds}s`);
          } else if (callLog) {
            const isOutboundResult = Boolean(this.isConfirmedOutbound || this.isCancelledOutbound || callLog.status === 'CONFIRMED_PHONE' || callLog.status === 'CANCELLED_PHONE');
            const logStatus = this.isConfirmedOutbound 
              ? 'CONFIRMED_PHONE' 
              : (this.isCancelledOutbound 
                  ? 'CANCELLED_PHONE' 
                  : (isAbandoned ? 'abandoned' : callLog.status));
            const isProcessed = isOutboundResult || callLog.isProcessed;

            callLog = await prisma.callLog.update({
              where: { id: callLog.id },
              data: { 
                durationSeconds,
                summary: resolvedSummary || callLog.summary,
                transcript: resolvedTranscript || callLog.transcript,
                callerName: resolvedCallerName || callLog.callerName,
                status: logStatus,
                isProcessed: isProcessed
              }
            });
            console.log(`📝 [CallOrchestrator] Zaktualizowano istniejący CallLog (${callLog.id}) czasem: ${durationSeconds}s, status=${logStatus}, isProcessed=${isProcessed}`);
          } else {
            const logStatus = this.isConfirmedOutbound 
              ? 'CONFIRMED_PHONE' 
              : (this.isCancelledOutbound 
                  ? 'CANCELLED_PHONE' 
                  : (isAbandoned ? 'abandoned' : 'completed'));
            const isProcessed = Boolean(this.isConfirmedOutbound || this.isCancelledOutbound);

            callLog = await prisma.callLog.create({
              data: {
                tenantId: this.tenantId,
                callerPhone: this.callerPhone || 'nieznany',
                callerName: resolvedCallerName || null,
                callerRole: this.callerRole,
                durationSeconds,
                status: logStatus,
                summary: resolvedSummary || null,
                transcript: resolvedTranscript || null,
                isProcessed: isProcessed
              }
            });
            console.log(`📝 [CallOrchestrator] Zapisano nowy CallLog: role=${this.callerRole}, duration=${durationSeconds}s, status=${logStatus}, isProcessed=${isProcessed}, summary="${resolvedSummary || ''}"`);
          }

          // Powiąż od razu utworzone w trakcie TEJ rozmowy wydarzenia w kalendarzu z tym CallLog (tylko dla połączeń przychodzących, nie nadpisuj przy outbound)
          if (callLog && !this.isConfirmedOutbound && !this.isCancelledOutbound) {
            if (this.bookedAppointments.length > 0) {
              await prisma.appointment.updateMany({
                where: {
                  id: { in: this.bookedAppointments },
                  callLogId: null
                },
                data: {
                  callLogId: callLog.id,
                  callSummary: resolvedSummary || undefined
                }
              }).catch(e => console.error('[CallOrchestrator] Błąd wiązania Appointment z CallLog:', e));
            } else if (this.callStartTime) {
              await prisma.appointment.updateMany({
                where: {
                  tenantId: this.tenantId,
                  customerPhone: this.callerPhone,
                  createdAt: { gte: new Date(this.callStartTime) },
                  callLogId: null
                },
                data: {
                  callLogId: callLog.id,
                  callSummary: resolvedSummary || undefined
                }
              }).catch(e => console.error('[CallOrchestrator] Błąd wiązania Appointment z CallLog:', e));
            }
          }

          // Zapewnienie profilu Customer w Kartotece CRM dla każdego dzwoniącego
          if (this.callerRole !== 'OWNER' && this.callerPhone && this.callerPhone !== 'nieznany') {
            try {
              const normCallerDigits = this.callerPhone.replace(/[\s\-\+]/g, '').slice(-9);
              let existingCust = await prisma.customer.findFirst({
                where: {
                  tenantId: this.tenantId,
                  phone: { contains: normCallerDigits }
                }
              });

              const targetName = resolvedCallerName && !resolvedCallerName.includes('Połączenie') && !resolvedCallerName.includes('Nieznan')
                ? resolvedCallerName
                : (existingCust?.name || `Klient ${this.callerPhone}`);

              if (existingCust) {
                await prisma.customer.update({
                  where: { id: existingCust.id },
                  data: {
                    name: targetName,
                    lastVisitAt: new Date()
                  }
                });
                console.log(`👤 [CallOrchestrator] Zaktualizowano klienta w Kartotece CRM: "${targetName}" (${this.callerPhone})`);
              } else {
                existingCust = await prisma.customer.create({
                  data: {
                    tenantId: this.tenantId,
                    name: targetName,
                    phone: this.callerPhone,
                    tags: ['#lead', '#rozmowa_ai'],
                    lastVisitAt: new Date()
                  }
                });
                console.log(`👤 [CallOrchestrator] Utworzono nowego klienta w Kartotece CRM: "${targetName}" (${this.callerPhone})`);
              }
            } catch (custErr) {
              console.warn('[CallOrchestrator] Błąd zapisu/aktualizacji profilu Customer:', custErr);
            }
          }

          // Wywołanie Post-call workera (analiza rozmowy, kategoryzacja leada i natychmiastowy Push FCM dla właściciela firmy/asystenta)
          if (callLog) {
            try {
              await PersonalAssistantWorker.processPostCall(callLog.id);
            } catch (workerErr) {
              console.error('[CallOrchestrator] Błąd post-call worker:', workerErr);
            }
          }
        } catch(logErr) {
          console.error('[CallOrchestrator] Błąd zapisu CallLog:', logErr);
        }
      }
    });
  }

  private checkSilenceTimeout() {
    const now = Date.now();
    if (this.isModelInteractionInProgress && (now - this.modelInteractionInProgressSince) > 25000) {
      console.warn('⏱️ [CallOrchestrator] Przekroczono 25s w interactionStatus=IN_PROGRESS — przywracam watchdog ciszy.');
      this.isModelInteractionInProgress = false;
      this.lastActivityTime = now;
    }
    const silentDuration = this.isModelInteractionInProgress ? 0 : (now - this.lastActivityTime);

    // Etap 1 (10s ciszy): Uprzejme pytanie sprawdzające łączność
    // Zapobiega przedwczesnemu ucięciu rozmowy, gdy rozmówca robi naturalną pauzę w wypowiedzi
    if (silentDuration >= 10000 && !this.silencePromptSent && !this.isTerminating && !this.agentSpeaking) {
      this.silencePromptSent = true;
      const isPostActionDone = (this.isMessageLeft || this.callActionJournal.length > 0) && !this.isAwaitingUserAfterAction;
      console.log(`⏱️ [Silence Watchdog] Minęło 10s ciszy (isPostActionDone: ${isPostActionDone}). Wysyłam pytanie sprawdzające.`);
      if (this.geminiClient && this.geminiClient.isLive()) {
        const isMaleVoice = ['Puck', 'Charon', 'Fenrir', 'Orus'].includes(this.voiceName) || (typeof this.voiceName === 'string' && this.voiceName.toLowerCase().includes('male'));
        const didNotHearVerb = isMaleVoice ? 'dosłyszałem' : 'dosłyszałam';
        if (isPostActionDone) {
          this.geminiClient.sendSystemPromptTurn("[SYSTEM NOTIFICATION: Rozmówca milczy od 10 sekund po zapisaniu sprawy. Upewnij się łagodnie po polsku: 'Czy ma Pan / Pani jeszcze jakieś pytania, czy na dzisiaj to wszystko?']");
        } else {
          this.geminiClient.sendSystemPromptTurn(`[SYSTEM NOTIFICATION: Minęła chwila ciszy. Jeśli rozmówca przed momentem przekazał dyspozycję lub pytanie, NATYCHMIAST do nich nawiąż po polsku i wykonaj odpowiednie narzędzie! Jeśli natomiast przed chwilą zapytałeś 'Z kim mam przyjemność?' i nie usłyszałeś wyraźnie imienia, zapytaj uprzejmie po polsku: 'Przepraszam, nie ${didNotHearVerb} – z kim rozmawiam?'. W pozostałych sytuacjach upewnij się łagodnie: 'Halo, czy jesteśmy jeszcze połączeni? Jestem do dyspozycji.' – kategoryczny zakaz resetowania rozmowy i zakaz pytania 'w czym mogę pomóc?'.]`);
        }
      }
    }

    // Etap 2 (16s ciszy): Jeśli rozmówca nadal milczy po zapytaniu sprawdzającym, asystent kulturalnie żegna się i wywołuje endCall
    if (silentDuration >= 16000 && !this.silenceFarewellSent && !this.isTerminating && !this.agentSpeaking) {
      this.silenceFarewellSent = true;
      console.log('⏱️ [Silence Watchdog] Minęło 16s ciszy. Nakazuję asystentowi pożegnanie i wywołanie endCall.');
      if (this.geminiClient && this.geminiClient.isLive()) {
        this.geminiClient.sendSystemPromptTurn("[SYSTEM NOTIFICATION: Rozmówca milczy od 16 sekund mimo zapytania sprawdzającego. Powiedz uprzejmie po polsku dokładnie jedno zwięzłe zdanie: 'Dziękuję bardzo za rozmowę, do usłyszenia!' i natychmiast wywołaj narzędzie endCall.]");
      }
    }

    // Etap 3 (20s ciszy): Twarde, awaryjne odłożenie słuchawki przez centralę
    if (silentDuration >= this.SILENCE_TIMEOUT_MS) {
      console.log(`⏱️ [Silence Watchdog] Wykryto ${Math.round(silentDuration / 1000)}s ciszy/szumu w tle. Awaryjne odłożenie słuchawki.`);
      if (this.silenceWatchdogInterval) {
        clearInterval(this.silenceWatchdogInterval);
        this.silenceWatchdogInterval = null;
      }
      this.terminateTwilioCall();
      return;
    }

    // Call Duration Watchdog (kontrola kosztów i maksymalnego czasu rozmowy)
    if (this.callStartTime > 0) {
      const callDuration = now - this.callStartTime;
      const isOwner = this.callerRole === 'OWNER';
      const isDemoCallback = this.isLiveCallback && (this.tenantName === 'DEMO' || this.businessProfile === 'demo');

      let maxDuration = isOwner ? this.MAX_CALL_DURATION_MS_OWNER : this.MAX_CALL_DURATION_MS_STANDARD;
      let warningThreshold = isOwner ? 720000 : this.CALL_DURATION_WARNING_MS; // 12 min dla Właściciela, 8 min dla pozostałych

      if (this.customMaxDurationMs && this.customMaxDurationMs < maxDuration) {
        maxDuration = this.customMaxDurationMs;
        warningThreshold = Math.max(30000, maxDuration - 45000);
      } else if (isDemoCallback) {
        maxDuration = this.MAX_CALL_DURATION_MS_DEMO_CALLBACK; // 5 minut
        warningThreshold = this.CALL_DURATION_WARNING_MS_DEMO_CALLBACK; // 4 min 15 s
      }

      // Dla limitu <= 5 min (callback DEMO) rozpoczynamy pożegnanie 12s przed twardym limitem,
      // aby asystent zdążył się kulturalnie pożegnać zanim zadziała twarde rozłączenie po 5 minutach (Twilio timeLimit=300s).
      const gracefulClosingThreshold = (isDemoCallback || (this.customMaxDurationMs !== null && this.customMaxDurationMs <= 300000))
        ? Math.max(30000, maxDuration - 12000)
        : maxDuration;
      const maxMinutesLabel = Math.max(1, Math.round(maxDuration / 60000));

      if (callDuration >= warningThreshold && !this.callDurationWarningSent) {
        this.callDurationWarningSent = true;
        console.log(`⏱️ [Call Duration Watchdog] Minęło ${Math.round(callDuration / 1000)}s połączenia (limit: ${Math.round(maxDuration / 1000)}s). Wstrzykuję ciche ostrzeżenie o limicie.`);
        if (this.geminiClient && this.geminiClient.isLive()) {
          this.geminiClient.sendInputText(`[SYSTEM NOTIFICATION: Zbliża się ${maxMinutesLabel}-minutowy limit czasu połączenia. Dokończ aktualny wątek, sprawnie podsumuj ustalenia i doprowadź rozmowę do kulturalnego zakończenia.]`);
        }
      }

      if (callDuration >= gracefulClosingThreshold && !this.isMaxDurationClosing && !this.isTerminating) {
        this.isMaxDurationClosing = true;
        console.log(`⏱️ [Call Duration Watchdog] Osiągnięto limit czasu trwania połączenia (${Math.round(callDuration / 1000)}s / ${Math.round(maxDuration / 1000)}s). Wymuszam zakończenie rozmowy.`);
        if (this.geminiClient && this.geminiClient.isLive()) {
          this.geminiClient.sendSystemPromptTurn(`[SYSTEM NOTIFICATION: Osiągnięto maksymalny ${maxMinutesLabel}-minutowy limit czasu połączenia. Powiedz uprzejmie: 'Zbliża się limit czasu naszego połączenia. Dziękuję za rozmowę, wszystkie dotychczasowe ustalenia zostały zapisane. Do usłyszenia!' i natychmiast wywołaj narzędzie endCall.]`);
        }
        this.maxDurationFallbackTimeout = setTimeout(() => {
          if (!this.isTerminatedAudio && this.twilioWs.readyState === WebSocket.OPEN) {
            console.log(`⏱️ [Call Duration Watchdog] Fallback timeout: zamykam połączenie po osiągnięciu limitu.`);
            this.terminateTwilioCall();
          }
        }, 12000);
      }
    }
  }

  private async initAsync(tenant: any) {
    try {
      if (tenant) {
        this.voiceName = (tenant.aiVoice === 'Aoede' || !tenant.aiVoice) ? "Kore" : tenant.aiVoice;
        this.businessProfile = tenant.businessProfile || "solo";
        this.bookingMode = tenant.bookingMode || "hourly";
        this.tenantName = tenant.name || "BeautyVoice";
        this.botName = (tenant.botName !== undefined && tenant.botName !== null) ? tenant.botName : "Ewa";
        this.toneOfVoice = tenant.toneOfVoice || "profesjonalny";
        this.tenantId = tenant.id;
        this.profession = tenant.profession || "";
        this.bioSummary = tenant.bioSummary || "";
        this.bufferMinutes = tenant.bufferMinutes || 15;
        this.ownerPhone = tenant.phoneNumber || "";
        this.ownerName = tenant.ownerName || tenant.name || "";
        this.ownerGender = tenant.ownerGender || "MALE";
        this.companyName = tenant.companyName || "";
        this.businessCategory = tenant.businessCategory || "";
        this.assistantRole = tenant.assistantRole || "executive_gatekeeper";
        this.ownerRequirePin = Boolean(tenant.ownerRequirePin);

        // Pobieramy tematy wiedzy poufnej dla tego salonu
        try {
          this.confidentialTopics = await bookingService.getConfidentialTopics(tenant.id);
          if (this.confidentialTopics.length > 0) {
            console.log(`🔒 [CallOrchestrator] Załadowano ${this.confidentialTopics.length} tematów wiedzy poufnej`);
          }
        } catch (confErr) {
          console.error('[CallOrchestrator] Błąd pobierania tematów poufnych:', confErr);
        }

        // Router identyfikacji dzwoniącego (Owner vs VIP vs Guest)
        const normCaller = this.callerPhone.replace(/[\s\-\+]/g, '');
        const normOwner = (tenant.phoneNumber || '').replace(/[\s\-\+]/g, '');
        const callerLast9 = normCaller.length >= 9 ? normCaller.slice(-9) : normCaller;
        const ownerLast9 = normOwner.length >= 9 ? normOwner.slice(-9) : normOwner;
        const isOwnerMatch = Boolean(normCaller && normOwner && callerLast9.length === 9 && callerLast9 === ownerLast9);

        if (isOwnerMatch) {
          this.callerRole = 'OWNER';
          if (this.ownerRequirePin && tenant.pinCode) {
            this.isOwnerPinVerified = false;
            console.log(`🔒 [CallOrchestrator] Rozpoznano WŁAŚCICIELA, ale WYMAGANA AUTORYZACJA KODEM PIN (${this.callerPhone})`);
          } else {
            this.isOwnerPinVerified = true;
            console.log(`👑 [CallOrchestrator] Rozpoznano połączenie od WŁAŚCICIELA: ${tenant.name} (${this.callerPhone})`);
          }
        } else if (this.callerPhone) {
          this.vipContact = await prisma.vipContact.findFirst({
            where: {
              tenantId: tenant.id,
              OR: [
                { phoneNumber: this.callerPhone },
                { phoneNumber: this.callerPhone.startsWith('+') ? this.callerPhone.substring(1) : '+' + this.callerPhone }
              ]
            }
          });
          if (this.vipContact) {
            this.callerRole = 'VIP';
            console.log(`⭐ [CallOrchestrator] Rozpoznano kontakt VIP: ${this.vipContact.contactName} (${this.vipContact.category})`);
          } else {
            this.callerRole = 'GUEST';

            // Sprawdzamy czy dzwoniący jest powracającym rozmówcą (Returning Caller z CallLog lub Customer)
            const normCallerDigits = normCaller.length >= 9 ? normCaller.slice(-9) : normCaller;
            try {
              const [prevLog, cust] = await Promise.all([
                prisma.callLog.findFirst({
                  where: {
                    tenantId: tenant.id,
                    callerPhone: { contains: normCallerDigits },
                    callerName: { not: null }
                  },
                  orderBy: { createdAt: 'desc' }
                }),
                prisma.customer.findFirst({
                  where: {
                    tenantId: tenant.id,
                    phone: { contains: normCallerDigits },
                    name: { not: '' }
                  }
                })
              ]);

              // Priorytet 1: Zweryfikowany profil klienta w CRM (Customer)
              // Priorytet 2: Poprzedni log połączenia (CallLog)
              const rawName = (cust?.name || prevLog?.callerName || '').trim();
              const normalizedName = normalizePolishNameToNominative(rawName);
              const cleanName = (normalizedName || rawName).replace(/[\(\)\[\]\{\}\<\>]/g, '').trim();
              const lowerName = cleanName.toLowerCase();
              const isGenericPlaceholder = 
                !cleanName ||
                cleanName.length < 3 ||
                lowerName.includes('nieznan') ||
                lowerName.includes('brak') ||
                lowerName.includes('unknown') ||
                lowerName.includes('anonim') ||
                lowerName.includes('klient') ||
                lowerName.includes('gość') ||
                lowerName.includes('gosc') ||
                lowerName.includes('połączenie') ||
                lowerName.includes('polaczenie') ||
                /^[\d\s\+\-\.]+$/.test(cleanName);

              if (!isGenericPlaceholder) {
                this.isReturningCaller = true;
                this.returningCallerName = cleanName;
                this.returningCallerGender = detectPolishGender(cleanName);
                console.log(`🔁 [CallOrchestrator] Rozpoznano powracającego rozmówcę: ${this.returningCallerName} (Płeć: ${this.returningCallerGender})`);
              } else {
                this.isReturningCaller = false;
                this.returningCallerName = '';
              }
            } catch (retErr) {
              console.error('[CallOrchestrator] Błąd szukania powracającego rozmówcy:', retErr);
            }
          }
        }
      }
    } catch (err) {
      console.error("[Orchestrator] Błąd pobierania tenanta:", err);
    }

    this.vadService = new VADService();
    await VADService.init();

    const isDemoLine = this.tenantName === 'DEMO' || this.businessProfile === 'demo';
    const effectiveFormality = (this.vipContact?.formalityLevel && this.vipContact.formalityLevel !== 'default')
      ? this.vipContact.formalityLevel
      : this.defaultFormalityLevel;

    const planName = (tenant?.subscription?.planName || '').toLowerCase();
    const isPersonalExpert = 
      planName === 'personal_expert' || 
      planName.includes('expert') ||
      ((planName === 'beta_pilot' || planName === 'pilot') && tenant?.betaNotes?.includes('Osobisty Ekspert'));
    const isB2BPremium = 
      tenant?.businessProfile !== 'personal' && 
      (planName === 'premium' || planName === 'beta_pilot' || planName === 'pilot');

    const allowLeadQualification = isPersonalExpert || isB2BPremium;
    const allowServiceArea = isPersonalExpert || isB2BPremium;

    this.shouldSaveTranscript = (this.tenantName === 'DEMO' || this.businessProfile === 'demo')
      ? false
      : shouldRecordTranscriptForTenant(tenant);
    this.piiRedactionEnabled = isPiiRedactionEnabledForTenant(tenant);
    this.secretPins = [tenant?.pinCode || '', tenant?.confidentialPin || ''].filter(Boolean);

    const voiceConfig = resolveVoiceModelConfig({
      tenant,
      dialedNumber: this.dialedNumber
    });
    this.resolvedVoiceModel = voiceConfig.model;
    this.isCanaryModel = voiceConfig.isCanary;
    console.log(
      `${voiceConfig.isCanary ? '🧪 [CANARY]' : '📞 [STABLE]'} [CallOrchestrator] ` +
      `tenant="${this.tenantName}" role=${this.callerRole} dialed="${this.dialedNumber}" -> ` +
      `model=${voiceConfig.model} api=${voiceConfig.apiVersion} reason=${voiceConfig.reason}` +
      (voiceConfig.thinkingLevel ? ` thinking=${voiceConfig.thinkingLevel}` : '') +
      (voiceConfig.enableSessionResumption ? ' resumption=on' : '') +
      (voiceConfig.enableContextCompression ? ' compression=on' : '')
    );

    this.geminiClient = new GeminiClient({
      onAudioReceived: (audioBase64) => this.streamGeminiAudioToCaller(audioBase64),
      onToolCall: (toolCall) => this.orchestrateToolCallWithFiller(toolCall),
      onInterrupted: () => this.handleGeminiInterrupted(),
      onTurnComplete: (meta) => this.handleGeminiTurnComplete(meta),
      onOutputTranscript: (text) => {
        const safeText = sanitizeTranscriptPII(text, true, this.secretPins);
        console.log(`🗣️ [Canary AI Transcript] ${safeText}`);
      },
      voiceModel: voiceConfig.model,
      apiVersion: voiceConfig.apiVersion,
      thinkingLevel: voiceConfig.thinkingLevel,
      enableSessionResumption: voiceConfig.enableSessionResumption,
      enableContextCompression: voiceConfig.enableContextCompression,
      enableOutputTranscription: voiceConfig.isCanary,
      onVoiceActivity: () => {
        this.lastActivityTime = Date.now();
        this.silencePromptSent = false;
        this.silenceFarewellSent = false;
        if (this.isAwaitingUserAfterAction) {
          console.log('🗣️ [VoiceActivity] Wykryto aktywność głosu rozmówcy z Gemini Live API. Zwalniam blokadę endCall.');
          this.isAwaitingUserAfterAction = false;
        }
      },
      onClose: (code, reason) => {
        if (!this.isTerminating && !this.isTerminatedAudio && !this.transferAttempted && code !== 1000 && this.twilioWs.readyState === WebSocket.OPEN) {
          console.warn(`🔌 [CallOrchestrator] Gemini zamknęło sesję awaryjnie (kod: ${code}, powód: ${reason}). Natychmiast rozłączam połączenie Twilio.`);
          this.terminateTwilioCall();
        }
      },
      voiceName: this.voiceName,
      businessProfile: this.businessProfile,
      bookingMode: this.bookingMode,
      tenantName: this.tenantName,
      botName: this.botName,
      toneOfVoice: this.toneOfVoice,
      contextHistory: this.contextHistory,
      tenantId: this.tenantId,
      callerRole: this.callerRole,
      vipName: this.vipContact?.contactName,
      vipCategory: this.vipContact?.category,
      vipNotes: this.vipContact?.customNotes,
      profession: this.profession,
      bioSummary: this.bioSummary,
      bufferMinutes: this.bufferMinutes,
      ownerName: this.ownerName,
      ownerGender: this.ownerGender,
      companyName: this.companyName,
      businessCategory: this.businessCategory,
      assistantRole: this.assistantRole,
      formalityLevel: effectiveFormality,
      personalSchedule: tenant?.personalSchedule,
      callerPhone: this.callerPhone,
      proactiveMode: tenant?.proactiveMode ?? isDemoLine,
      isReturningCaller: this.isReturningCaller,
      returningCallerName: this.returningCallerName,
      returningCallerGender: this.returningCallerGender,
      ownerRequirePin: this.ownerRequirePin,
      isOwnerPinVerified: this.isOwnerPinVerified,
      confidentialTopics: this.confidentialTopics,
      bookingExternalUrl: tenant?.bookingExternalUrl || undefined,
      serviceAreaDescription: allowServiceArea ? (tenant?.serviceAreaDescription || undefined) : undefined,
      qualificationPrompt: allowLeadQualification ? (tenant?.qualificationPrompt || undefined) : undefined,
      leadQuestion1: allowLeadQualification ? (tenant?.leadQuestion1 || undefined) : undefined,
      leadQuestion2: allowLeadQualification ? (tenant?.leadQuestion2 || undefined) : undefined,
      leadQuestion3: allowLeadQualification ? (tenant?.leadQuestion3 || undefined) : undefined,
      isPersonalExpert: isPersonalExpert,
      shouldSaveTranscript: this.shouldSaveTranscript
    });

    this.geminiClient.connect();

    this.isReady = true;
    for (const msg of this.twilioMessageBuffer) {
      await this.handleTwilioMessage(msg);
    }
    this.twilioMessageBuffer = [];
  }

  private async handleTwilioMessage(message: string) {
    try {
      const data = JSON.parse(message);

      switch (data.event) {
        case 'connected':
          break;
        case 'start':
          this.streamSid = data.start.streamSid;
          this.callSid = data.start.callSid || data.start.customParameters?.callSid || this.callSid || '';
          this.dialedNumber = data.start.customParameters?.dialedNumber || this.dialedNumber || '';
          this.callStartTime = Date.now();
          const callerPhone = data.start.customParameters?.callerPhone || 'unknown';
          const outboundTaskId = data.start.customParameters?.outboundTaskId || this.outboundTaskId;
          if (outboundTaskId) this.outboundTaskId = outboundTaskId;
          const isPostTransferFallback = data.start.customParameters?.isPostTransferFallback === 'true';
          const fallbackVipName = data.start.customParameters?.vipName || '';
          if (isPostTransferFallback) {
            this.isPostTransferFallback = true;
            this.transferAttempted = true;
          }
          
          setTimeout(async () => {
            let contextText = '';
            const warsawHour = parseInt(new Date().toLocaleTimeString('pl-PL', { timeZone: 'Europe/Warsaw', hour: '2-digit', hour12: false }), 10);
            const timeGreeting = (warsawHour >= 6 && warsawHour < 18) ? 'Dzień dobry' : 'Dobry wieczór';

            if (isPostTransferFallback && this.geminiClient) {
              contextText = `UWAGA: Próba bezpośredniego połączenia z właścicielem nie powiodła się (właściciel nie odebrał w ciągu 30 sekund lub odrzucił połączenie). Rozmówca (${fallbackVipName || 'kontakt VIP'}) powrócił na linię. NATYCHMIAST przemów jako pierwsza i powiedz dosłownie: "Właściciel nie mógł teraz odebrać. Zostaw wiadomość, a przekażę ją natychmiast." Następnie wysłuchaj i zapisz jego wiadomość narzędziem save_call_message. Pod żadnym pozorem NIE próbuj łączyć ponownie!`;
            } else if (outboundTaskId && this.tenantId) {
                // OUTBOUND CALL LOGIC
                const task = await prisma.outboundQueue.findUnique({ where: { id: outboundTaskId } });
                if (task) {
                   const payload = typeof task.payload === 'object' && task.payload !== null ? task.payload as any : {};
                   if (payload.appointmentId) {
                     this.outboundAppointmentId = payload.appointmentId;
                   }
                   if (payload.type === 'live_callback_30s') {
                     this.isLiveCallback = true;
                     const assistantBrand = (this.tenantName === 'DEMO' || this.businessProfile === 'demo')
                       ? 'platformy EVA'
                       : (this.companyName || this.tenantName || 'naszej firmy');
                     contextText = `UWAGA: To jest natychmiastowe połączenie zwrotne (Live Callback w 30 sekund) zamówione przez klienta (${payload.name || task.targetPhone}) na stronie internetowej! Klient właśnie odebrał telefon. Numer klienta: ${task.targetPhone}. MUSISZ NATYCHMIAST PRZEMÓWIĆ JAKO PIERWSZA, zanim rozmówca cokolwiek powie! Powiedz przyjaźnie i naturalnie dokładnie jedno zdanie powitalne: "${timeGreeting}! Dziękuję za zamówienie szybkiego kontaktu na naszej stronie. Z tej strony wirtualna asystentka ${assistantBrand}. W czym mogę dzisiaj pomóc?". Powitanie wypowiedz po polsku, bez dwujęzyczności. Prowadź płynną rozmowę po polsku (z obsługą języka angielskiego na wyraźną prośbę).`;
                   } else {
                     const isMaleVoice = ['Puck', 'Charon', 'Fenrir', 'Orus'].includes(this.voiceName) || (typeof this.voiceName === 'string' && this.voiceName.toLowerCase().includes('male'));
                     const assistantTitleInstrumental = isMaleVoice ? 'wirtualnym asystentem' : 'wirtualną asystentką';
                     const assistantTitleNominative = isMaleVoice ? 'wirtualny asystent' : 'wirtualna asystentka';
                     const ownerDisplayName = this.ownerName || this.tenantName || 'właściciela';
                     const ownerPrefix = this.ownerGender === 'FEMALE' ? 'Pani' : 'Pana';
                     const ownerFirst = ownerDisplayName.split(' ')[0];
                     const ownerFirstGenitive = getPolishGenitive(ownerFirst, this.ownerGender);

                     const rawCustomerName = (payload.customerName || '').trim();
                     let clientGreeting = `${timeGreeting}`;
                     let clientAddress = 'Pan/Pani';
                     if (rawCustomerName) {
                       const firstName = rawCustomerName.split(' ')[0];
                       const isFemaleClient = firstName.endsWith('a') && !['Kuba', 'Barnaba', 'Kosma'].includes(firstName);
                       if (isFemaleClient) {
                         clientGreeting = `Witam Panią ${firstName}`;
                         clientAddress = 'Pani';
                       } else {
                         let accusativeName = firstName;
                         if (firstName.endsWith('usz')) accusativeName = firstName.slice(0, -3) + 'usza';
                         else if (firstName.endsWith('ek')) accusativeName = firstName.slice(0, -2) + 'ka';
                         else if (firstName.endsWith('an')) accusativeName = firstName + 'a';
                         else if (firstName.endsWith('r')) accusativeName = firstName + 'a';
                         else if (firstName.endsWith('ł')) accusativeName = firstName + 'a';
                         else if (!firstName.endsWith('a')) accusativeName = firstName + 'a';
                         clientGreeting = `Witam Pana ${accusativeName}`;
                         clientAddress = 'Pan';
                       }
                     }

                     const isVisit = payload.eventType === 'visit';
                     const eventWordAccusative = isVisit ? 'zaplanowaną wizytę' : 'zaplanowane spotkanie';
                     const dateText = payload.dateStr || 'jutro';
                     const timeText = payload.timeStr ? `o godzinie ${payload.timeStr}` : '';
                     const additionalNoteText = payload.additionalNote ? ` Dodatkowo przekazuję ważną prośbę od ${ownerPrefix} ${ownerFirstGenitive}: ${payload.additionalNote}.` : '';

                     const openingSentence = `${clientGreeting}. Jestem ${assistantTitleInstrumental} ${ownerPrefix} ${ownerFirstGenitive}.${this.shouldSaveTranscript ? ' Informuję, że rozmowa jest transkrybowana.' : ''} Dzwonię, aby potwierdzić ${eventWordAccusative} w dniu ${dateText} ${timeText}.${additionalNoteText} Czy ten termin jest dla ${clientAddress === 'Pan/Pani' ? 'Pana lub Pani' : (clientAddress === 'Pani' ? 'Pani' : 'Pana')} aktualny i potwierdza ${clientAddress} obecność?`;

                     const cancelFarewell = isMaleVoice
                       ? "Rozumiem, odwołałem spotkanie i zwolniłem termin. Dziękuję za informację i do usłyszenia."
                       : "Rozumiem, odwołałam spotkanie i zwolniłam termin. Dziękuję za informację i do usłyszenia.";

                     const genderDirective = isMaleVoice
                       ? `PŁEĆ I FORMY GRAMATYCZNE ASYSTENTA: Jesteś MĘŻCZYZNĄ (${assistantTitleNominative}). Masz ABSOLUTNY OBOWIĄZEK używania wyłącznie form MĘSKICH czasu przeszłego (np. "odwołałem", "potwierdziłem", "zwolniłem", "zapisałem", "chciałbym"). Kategoryczny zakaz form żeńskich ("odwołałam", "zapisałam")!`
                       : `PŁEĆ I FORMY GRAMATYCZNE ASYSTENTA: Jesteś KOBIETĄ (${assistantTitleNominative}). Używaj żeńskich form czasu przeszłego (np. "odwołałam", "potwierdziłam", "zwolniłam", "zapisałam", "chciałabym").`;

                     contextText = `TO JEST POŁĄCZENIE WYCHODZĄCE do klienta: ${rawCustomerName || task.targetPhone} w celu potwierdzenia ${eventWordAccusative} w dniu ${dateText} ${timeText}.
${genderDirective}
NAJPIERW wypowiedz dokładnie pierwsze zdanie otwierające: "${openingSentence}".

ŻELAZNE ZASADY DALSZEGO PROWADZENIA ROZMOWY:
1. WARIANT A (Klient POTWIERDZA obecność: "tak", "będę", "potwierdzam", "pasuje", "do zobaczenia"):
   - Wywołaj narzędzie 'confirmAppointment'.
   - Podziękuj serdecznie dokładnie jednym zwięzłym zdaniem: "Dziękuję bardzo za potwierdzenie. Jesteśmy umówieni na ${dateText} ${timeText}. Do zobaczenia!" i wywołaj narzędzie 'endCall'. Po tym zdaniu natychmiast zamilknij.
2. WARIANT B (Klient CHCE PRZEŁOŻYĆ TERMIN / ZMIENIĆ GODZINĘ: "nie zdążę", "czy mogę przenieść o godzinę", "czy możemy na 14:00 / na jutro?"):
   - ⛔ KATEGORYCZNY, BEZWZGLĘDNY ZAKAZ wywoływania narzędzia 'confirmAppointment'! Klient NIE potwierdził obecnego terminu!
   - Ustal preferowaną nową godzinę lub dzień (np. jeśli spotkanie było o 13:00, a klient prosi o godzinę później -> chodzi o 14:00).
   - NATYCHMIAST wywołaj narzędzie 'checkAvailability' na ten dzień, aby sprawdzić czy slot jest wolny!
   - Jeśli slot jest wolny: zapytaj klienta: "O godzinie 14:00 termin jest wolny. Czy przepisać spotkanie na 14:00?"
   - Gdy klient potwierdzi ("tak", "proszę zapisać"): NATYCHMIAST wywołaj narzędzie 'rescheduleAppointment' z nową datą i godziną newStartTime!
   - Potwierdź zmianę dokładnie jednym zwięzłym zdaniem: "Termin został pomyślnie zmieniony. Dziękuję bardzo i do zobaczenia!" i wywołaj narzędzie 'endCall'. Po tym zdaniu natychmiast zamilknij.
   - Jeśli slot jest zajęty: zaproponuj najbliższy wolny termin z 'checkAvailability'.
3. WARIANT C (Klient ODWOŁUJE spotkanie / rezygnuje: "muszę odwołać", "nie dam rady", "rezygnuję"):
   - ⛔ KATEGORYCZNY, BEZWZGLĘDNY ZAKAZ wywoływania narzędzia 'confirmAppointment'!
   - Wywołaj narzędzie 'cancelAppointment'.
   - Powiedz uprzejmie dokładnie jedno zwięzłe zdanie: "${cancelFarewell}" i wywołaj narzędzie 'endCall'. Po tym zdaniu natychmiast zamilknij.
4. WARIANT D (Klient prosi o kontakt z ${ownerDisplayName} lub pyta o szczegóły):
   - Odpowiedz na pytania merytoryczne narzędziem 'getFAQ'.
   - Jeśli klient prosi o oddzwonienie lub przekazanie wiadomości, zapisz to narzędziem 'save_call_message'.`;
                   }
               }
            } else if ((this.tenantName === 'DEMO' || this.businessProfile === 'demo') && this.geminiClient) {
              // LINIA TESTOWA DEMO (EVA Brand Ambassador)
              contextText = `Połączenie na linię testową EVA. Rozpocznij powitanie słowami: "${timeGreeting}, witamy na linii testowej platformy EasyVoiceAssistant, w skrócie EVA. Twój przyszły asystent głosowy. O czym chciałbyś porozmawiać – o tym, jak działam, czy wolisz poznać ceny naszych pakietów?". Mów ze świeżą energią, rześkim, uśmiechniętym głosem i nienaganną, wyraźną dykcją w pewnym, żwawym tempie (kategoryczny zakaz mówienia sennie czy powoli!). Domyślnym językiem rozmowy jest w 100% język polski (akcent rozmówcy oraz pojęcia techniczne o rdzeniach łacińskich to w 100% język polski, a nie rumuński!). Gdy rozmówca mówi w obcym języku, odpowiadaj nadal po polsku i przełącz się na język obcy WYŁĄCZNIE wtedy, gdy rozmówca sam wprost o to poprosi (Direct Request). Kategoryczny zakaz samowolnej zmiany języka i kategoryczny zakaz makaronizmów.`;
            } else if (this.businessProfile === 'personal' && this.geminiClient && this.tenantId) {
              // INBOUND DLA ASYSTENTA OSOBISTEGO
              const isMale = ['Puck', 'Charon', 'Fenrir', 'Orus'].includes(this.voiceName) || (typeof this.voiceName === 'string' && this.voiceName.toLowerCase().includes('male'));
              const assistantTitleInstrumental = isMale ? 'wirtualnym asystentem' : 'wirtualną asystentką';
              const assistantTitleNominative = isMale ? 'wirtualny asystent' : 'wirtualna asystentka';
              const transcriptNotice = this.shouldSaveTranscript ? ' Informuję, że rozmowa jest transkrybowana.' : '';
              const ownerDisplayName = this.ownerName || this.tenantName;
              const ownerGenitivePrefix = this.ownerGender === 'FEMALE' ? 'pani' : 'pana';
              const ownerGenitiveName = getPolishGenitive(ownerDisplayName, this.ownerGender);
              const ownerFirst = ownerDisplayName.split(' ')[0];
              const ownerFirstGenitive = getPolishGenitive(ownerFirst, this.ownerGender);
              const ownerTitle = this.ownerGender === 'FEMALE' ? 'Pani' : 'Pan';

              if (this.callerRole === 'OWNER') {
                if (this.ownerRequirePin && !this.isOwnerPinVerified) {
                  contextText = `Rozmawiasz ze swoim szefem: ${ownerDisplayName}. Wymagana autoryzacja PIN. Poproś o podanie kodu PIN w pierwszym zdaniu: "${timeGreeting} ${ownerFirst}! Ze względów bezpieczeństwa proszę podaj swój kod PIN, aby odblokować funkcje asystenta."`;
                } else {
                  contextText = `Rozmawiasz ze swoim szefem: ${ownerDisplayName}. Przywitaj się krótko po imieniu: "Cześć ${ownerDisplayName}! W czym mogę pomóc?".`;
                }
              } else if (this.callerRole === 'VIP' && this.vipContact) {
                const vipFormality = (this.vipContact.formalityLevel && this.vipContact.formalityLevel !== 'default')
                  ? this.vipContact.formalityLevel
                  : this.defaultFormalityLevel;

                const vipGender = detectPolishGender(this.vipContact.contactName);
                if (vipFormality === 'direct_ty') {
                  const wouldLikeDirect = vipGender === 'FEMALE' ? 'chciałabyś' : 'chciałbyś';
                  contextText = `Rozmawiasz z bliskim kontaktem z bazy VIP/Rodzina: ${this.vipContact.contactName} (${this.vipContact.category}). Zwracaj się na "Ty". Przywitaj się ciepło po imieniu: "Cześć ${this.vipContact.contactName}! ${ownerTitle} ${ownerFirst} nie może w tej chwili odebrać.${transcriptNotice} Czy ${wouldLikeDirect} zostawić wiadomość, czy umówić termin rozmowy?".`;
                } else {
                  const wouldLikeFormal = vipGender === 'FEMALE' ? 'chciałaby Pani' : 'chciałby Pan';
                  contextText = `Rozmawiasz z kontaktem VIP: ${this.vipContact.contactName} (${this.vipContact.category}). Przywitaj się serdecznie: "${timeGreeting}, z tej strony ${assistantTitleNominative} ${ownerGenitivePrefix} ${ownerFirstGenitive}.${transcriptNotice} ${ownerTitle} ${ownerFirst} nie może w tej chwili odebrać. Czy ${wouldLikeFormal} zostawić wiadomość, czy umówić termin rozmowy?".`;
                }
              } else if (this.isReturningCaller && this.returningCallerName && !this.returningCallerName.toLowerCase().includes('nieznan')) {
                // POWRACAJĄCY ROZMÓWCA ZE ZNANĄ TOŻSAMOŚCIĄ (Krótkie powitanie po imieniu)
                const vocative = getPolishVocative(this.returningCallerName, this.returningCallerGender);

                contextText = `Rozmawiasz z powracającym rozmówcą: ${this.returningCallerName} (${vocative}). Wypowiedz dokładnie powitanie: "${timeGreeting} ${vocative}, z tej strony ${assistantTitleNominative} ${ownerGenitivePrefix} ${ownerFirstGenitive}.${transcriptNotice} W czym mogę dzisiaj pomóc?".`;
              } else {
                // Tura 1 Onboardingu dla nowego rozmówcy z zewnątrz (GUEST)
                const didNotHearVerb = isMale ? 'dosłyszałem' : 'dosłyszałam';
                contextText = `Dzwoni rozmówca z zewnątrz z numeru ${callerPhone}. Wypowiedz dokładnie pierwsze zdanie Tury 1: "${timeGreeting}, jestem ${assistantTitleInstrumental} ${ownerGenitivePrefix} ${ownerFirstGenitive}.${transcriptNotice} Z kim mam przyjemność?". ZASADY PO POWITANIU: 1) Jeśli rozmówca odpowie cicho, niewyraźnie lub po pauzie i nie usłyszysz wyraźnie imienia (a nie zadaje od razu pytania o ofertę), powtórz zapytanie co najmniej jeden raz: "Przepraszam, nie ${didNotHearVerb} – z kim rozmawiam?". 2) Jeśli rozmówca w odpowiedzi od razu przedstawi sprawę lub pytanie o ofertę zamiast imienia, NATYCHMIAST ją obsłuż i zastosuj Skrót Intencji! 3) Dopóki nie znasz płci rozmówcy, KATEGORYCZNY ZAKAZ domyślnego zwracania się per "Pan" (używaj formy "Państwo" lub bezosobowej), a w trakcie rozmowy zapytaj raz uprzejmie: "Jak mam się zwracać – Pan czy Pani?".`;
              }
            } else if (callerPhone !== 'unknown' && this.geminiClient && this.tenantId) {
              // PAKIET BIZNESOWY (Standard / Premium)
              const compName = this.companyName || this.tenantName;
              const isMale = ['Puck', 'Charon', 'Fenrir', 'Orus'].includes(this.voiceName) || (typeof this.voiceName === 'string' && this.voiceName.toLowerCase().includes('male'));
              const botRole = isMale ? "Wirtualny Asystent" : "Wirtualna Asystentka";
              const botDisplayName = this.botName || botRole;
              const transcriptNotice = this.shouldSaveTranscript ? ' Informuję, że rozmowa jest transkrybowana.' : '';

              try {
                const [knownCustomer, lastAppt] = await Promise.all([
                  prisma.customer.findFirst({ where: { phone: callerPhone, tenantId: this.tenantId } }),
                  prisma.appointment.findFirst({
                    where: { customerPhone: callerPhone, tenantId: this.tenantId },
                    orderBy: { startTime: 'desc' },
                    include: { service: true }
                  })
                ]);

                if (knownCustomer) {
                  const visitInfo = lastAppt ? ` Ostatnia wizyta: ${lastAppt.service.name}.` : '';
                  const custFormality = (knownCustomer.formalityLevel && knownCustomer.formalityLevel !== 'default')
                    ? knownCustomer.formalityLevel
                    : this.defaultFormalityLevel;

                  if (custFormality === 'direct_ty') {
                    contextText = `Stały klient: ${knownCustomer.name} z numeru ${callerPhone}.${visitInfo} Powitaj po imieniu: "Cześć ${knownCustomer.name}! Miło Cię słyszeć. Z tej strony ${botDisplayName} z firmy ${compName}.${transcriptNotice} W czym mogę dzisiaj pomóc?".`;
                  } else {
                    contextText = `Stały klient: ${knownCustomer.name} z numeru ${callerPhone}.${visitInfo} Powitaj z szacunkiem po imieniu: "${timeGreeting}, z tej strony ${botDisplayName} z firmy ${compName}.${transcriptNotice} W czym mogę dzisiaj pomóc?".`;
                  }
                } else {
                  contextText = `Nowy klient z numeru: ${callerPhone}. Powitaj słowami: "${timeGreeting}, witamy w firmie ${compName}. Z tej strony ${botDisplayName}.${transcriptNotice} W czym mogę dzisiaj pomóc?".`;
                }
              } catch (err) {
                console.error('[Orchestrator] Błąd sprawdzania historii klienta:', err);
              }
            }

            const languageLock = ` Domyślnym językiem rozmowy jest w 100% język polski (słowa powitalne typu "halo", "halo halo", nazwy modeli i serii takie jak MDM, Optimal, Energy, Smart, wschodnia intonacja lub akcent rozmówcy oraz pojęcia budowlane i techniczne o rdzeniach łacińskich takie jak fundamenty, płyta fundamentowa, wentylacja, modyfikacja oferty to w 100% język polski, a nie ukraiński, niemiecki ani rumuński!). Kategoryczny zakaz recytowania formułek typu "Rozmawiam w języku polskim" oraz zakaz pouczania rozmówcy o języku! Odpowiadaj merytorycznie na temat po polsku. Kategoryczny zakaz samowolnego przełączania na jakikolwiek język obcy (w tym ukraiński, angielski, niemiecki) i kategoryczny zakaz zadawania pytań w językach obcych! Przełącz się na język obcy WYŁĄCZNIE wtedy, gdy rozmówca sam wprost o to poprosi (Direct Request: np. 'Do you speak English?', 'Czy rozmawiasz po ukraińsku?'). W każdym innym wypadku odpowiadaj wyłącznie po polsku! Skróty intencji i zapisywanie wiadomości podlegają w 100% tej zasadzie i nie mogą zmienić języka! ZASADA JĘZYKA INTERFEJSU: Nawet jeśli rozmowa toczy się w języku obcym, wszystkie pisemne notatki, streszczenia i parametry narzędzi ('callSummary' w endCall oraz 'rawMessage' w save_call_message) MUSISZ BEZWZGLĘDNIE zapisać w 100% w języku polskim dla właściciela!`;
            if (contextText && !contextText.includes('językiem rozmowy jest język polski')) {
              contextText += languageLock;
            }
            if (this.geminiClient) this.geminiClient.sendInitialGreeting(contextText);
          }, 800);
          break;
        case 'media':
          const payloadBase64 = data.media.payload;
          await this.processIncomingAudio(payloadBase64);
          break;
        case 'stop':
          this.geminiClient.close();
          break;
      }
    } catch (err) {
      console.error('[Twilio] Błąd parsowania wiadomości WS:', err);
    }
  }

  private handleGeminiInterrupted() {
    this.isModelInteractionInProgress = false;
    if (this.isAwaitingUserAfterAction) {
      console.log('🗣️ [CallOrchestrator] Rozmówca wszedł w słowo (interrupted). Zwalniam blokadę endCall.');
      this.isAwaitingUserAfterAction = false;
    }
    if (this.isTerminating) {
      console.log('🛡️ [CallOrchestrator] Zignorowano sygnał interrupted po zainicjowaniu endCall (isTerminating=true).');
      return;
    }
    console.log('⚡ [CallOrchestrator] Sygnał interrupted z Gemini Live API (Google wykrył mowę użytkownika).');
    this.executeBargeInMechanism();
  }

  private handleGeminiTurnComplete(meta?: { interactionStatus?: string }) {
    this.lastActivityTime = Date.now();
    // Jeśli tura była krótsza niż 200ms (np. pojedyncze "Tak"), uwalniamy bufor
    if (!this.isTurnStreaming && this.turnAudioQueue.length > 0 && !this.isTurnCanceled) {
      this.flushTurnBufferToTwilio();
    }
    this.isTurnStreaming = false;
    this.agentSpeaking = false;

    // W Gemini Live 1 (szczególnie przy thinkingLevel > MINIMAL) serwer może wysłać pośredni
    // komunikat z turnComplete=true i interactionStatus=IN_PROGRESS podczas przetwarzania w tle.
    // Nie kończymy wtedy rozmowy i wstrzymujemy licznik ciszy do finalnego turnComplete.
    if (meta?.interactionStatus === 'IN_PROGRESS') {
      this.isModelInteractionInProgress = true;
      this.modelInteractionInProgressSince = Date.now();
      if (!this.isTerminating) {
        this.isTurnCanceled = false;
      }
      console.log('⏳ [CallOrchestrator] turnComplete z interactionStatus=IN_PROGRESS — oczekuję na dalszą odpowiedź modelu.');
      return;
    }

    this.isModelInteractionInProgress = false;

    if (this.isAwaitingUserAfterAction) {
      console.log('✅ [CallOrchestrator] Tura z pytaniem potwierdzającym asystenta została zakończona. Zwalniam blokadę endCall – oczekuję na odpowiedź rozmówcy.');
      this.isAwaitingUserAfterAction = false;
    }
    if (this.outboundTaskId) {
      this.isFirstOutboundTurnComplete = true;
    }

    if (!this.isTerminating) {
      this.currentTurnAudioDurationMs = 0;
      this.turnStartTime = 0;
    }

    if (this.isWaitingForFarewellTurn) {
      if (this.farewellAudioDurationMs > 300) {
        console.log(`📞 [EndCall] Gemini wygenerowało mowę pożegnalną (${Math.round(this.farewellAudioDurationMs)}ms).`);
        this.isWaitingForFarewellTurn = false;
        this.shouldHangupAfterTurn = true;
      } else {
        console.log('⏳ [EndCall] Wywołano endCall. Oczekuję na turę z mową pożegnalną od Gemini po przekazaniu odpowiedzi narzędzia...');
        this.isWaitingForFarewellTurn = false;
        this.shouldHangupAfterTurn = true;
        return;
      }
    }

    if (this.shouldHangupAfterTurn) {
      console.log('📞 [EndCall] Zakończenie tury pożegnalnej przez Gemini. Przygotowuję bezpieczne odłożenie słuchawki po odegraniu mowy.');
      if (this.hangupTimeout) {
        clearTimeout(this.hangupTimeout);
        this.hangupTimeout = null;
      }
      this.isTurnCanceled = true;

      // Obliczamy ile audio pożegnalnego czeka jeszcze na fizyczne odegranie w słuchawce przez Twilio
      const totalFarewellMs = this.farewellAudioDurationMs || this.currentTurnAudioDurationMs;
      const elapsedPlaybackMs = this.turnStartTime ? (Date.now() - this.turnStartTime) : (this.farewellStartTime ? (Date.now() - this.farewellStartTime) : 0);
      const remainingAudioMs = Math.max(0, totalFarewellMs - elapsedPlaybackMs);
      // Dajemy Twilio pełen czas na dokończenie zbuforowanego dźwięku + naturalną pauzę po pożegnaniu przed rozłączeniem
      const isV1Beta = this.geminiClient?.getModelInfo().apiVersion === 'v1beta';
      const minHangupMs = isV1Beta ? 2500 : 1500;
      const padMs = isV1Beta ? 1200 : 800;
      const finalHangupDelayMs = Math.min(Math.max(remainingAudioMs + padMs, minHangupMs), 10000);
      console.log(`⏱️ [EndCall] Wygenerowano ${Math.round(totalFarewellMs)}ms mowy pożegnalnej. Pozostało ~${Math.round(remainingAudioMs)}ms w buforze Twilio. Odłożenie słuchawki za ${Math.round(finalHangupDelayMs)}ms.`);

      this.hangupTimeout = setTimeout(async () => {
        await this.terminateTwilioCall();
      }, finalHangupDelayMs);
    } else {
      this.isTurnCanceled = false;
    }
  }

  private async terminateTwilioCall() {
    this.isModelInteractionInProgress = false;
    this.isTurnCanceled = true;
    this.isTerminatedAudio = true;
    if (this.hangupTimeout) {
      clearTimeout(this.hangupTimeout);
      this.hangupTimeout = null;
    }
    if (this.maxDurationFallbackTimeout) {
      clearTimeout(this.maxDurationFallbackTimeout);
      this.maxDurationFallbackTimeout = null;
    }
    if (this.silenceWatchdogInterval) {
      clearInterval(this.silenceWatchdogInterval);
      this.silenceWatchdogInterval = null;
    }
    try {
      this.geminiClient?.close();
    } catch (e) {
      console.warn('[EndCall] Błąd zamykania GeminiClient:', e);
    }

    // Natychmiastowe rozłączenie połączenia w centrali Twilio REST dla sieci komórkowej (SIP BYE)
    const twilioSid = process.env.TWILIO_ACCOUNT_SID;
    const twilioToken = process.env.TWILIO_AUTH_TOKEN;
    if (this.callSid && twilioSid && twilioToken) {
      try {
        console.log(`📞 [EndCall] Wymuszam TwiML <Hangup/> w centrali Twilio REST (SIP BYE) dla CallSid: ${this.callSid}`);
        const client = twilio(twilioSid, twilioToken);
        // KRYTYCZNE: Wysłanie instrukcji TwiML <Hangup/> powoduje, że centrala Twilio SIP Domain
        // natychmiast wysyła pakiet SIP BYE do operatora Zadarma (185.45.155.33),
        // co powoduje fizyczne odłożenie słuchawki i natychmiastowe rozłączenie połączenia komórkowego GSM u dzwoniącego!
        await client.calls(this.callSid).update({
          twiml: '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>'
        });
        console.log(`✅ [EndCall] Wysłano TwiML <Hangup/> dla ${this.callSid} (SIP BYE wysłany do Zadarma/GSM).`);
        // Krótka separacja czasowa (300ms), aby centrala Twilio przetworzyła <Hangup/> przed zamknięciem WebSocketu
        await new Promise(resolve => setTimeout(resolve, 300));
      } catch (twimlErr: any) {
        console.warn(`[EndCall] Błąd wysyłania TwiML Hangup: ${twimlErr?.message || twimlErr}. Próba awaryjna status: completed.`);
        try {
          const client = twilio(twilioSid, twilioToken);
          await client.calls(this.callSid).update({ status: 'completed' });
          console.log(`✅ [EndCall] Awaryjne ustawienie status: completed dla ${this.callSid}.`);
        } catch (statusErr: any) {
          console.warn(`[EndCall] Błąd awaryjnego status completed: ${statusErr?.message || statusErr}`);
        }
      }
    }

    try {
      if (this.twilioWs && this.twilioWs.readyState === WebSocket.OPEN) {
        this.twilioWs.close(1000, "Normal Closure");
      }
    } catch (e) {
      // ignore
    }
  }

  private executeBargeInMechanism() {
    if (this.isTurnCanceled) return;
    if (this.outboundTaskId && !this.isFirstOutboundTurnComplete) {
      console.log('🛡️ [Barge-in] Zignorowano wczesne przerwanie podczas pierwszego zdania powitalnego w połączeniu wychodzącym (Outbound opening protection).');
      return;
    }
    if (this.isTerminating) {
      console.log('🛡️ [Barge-in] Rozmowa w trakcie kończenia (isTerminating=true) – pozwalam dokończyć mowę pożegnalną bez czyszczenia bufora Twilio.');
      return;
    }
    console.log('🛑 [Barge-in] Wykryto przerwanie! Natychmiastowe zatrzymanie mowy asystenta.');
    
    this.isTurnCanceled = true;
    this.shouldHangupAfterTurn = false;
    if (this.hangupTimeout) {
      clearTimeout(this.hangupTimeout);
      this.hangupTimeout = null;
    }
    this.agentSpeaking = false;
    this.isTurnStreaming = false;
    this.turnAudioQueue = [];
    this.turnBufferedDurationMs = 0;
    
    // Błyskawiczne wyczyszczenie bufora odtwarzacza w Twilio
    this.twilioWs.send(JSON.stringify({
      event: 'clear',
      streamSid: this.streamSid
    }));
  }

  private async orchestrateToolCallWithFiller(toolCall: any) {
    this.isModelInteractionInProgress = false;
    try {
      const functionResponses = [];
      for (const functionCall of toolCall.functionCalls) {
        const actionResult: any = await this.executeBusinessAction(functionCall);
        if (actionResult && actionResult.__skipToolResponse === true) {
          console.log(`🔇 [ToolCall] Pomijam wysłanie toolResponse dla ${functionCall.name} (pożegnanie zostało już wygenerowane).`);
          continue;
        }
        functionResponses.push({
          id: functionCall.id,
          name: functionCall.name,
          response: { result: actionResult }
        });
      }

      if (functionResponses.length > 0) {
        this.geminiClient.sendToolResponse(functionResponses);
      }
    } catch (err: any) {
      console.error('[ToolCall] Błąd wykonania narzędzia:', err);
    }
  }

  private async executeBusinessAction(functionCall: any) {
    const safeArgsForLog = (functionCall?.args && (functionCall.name === 'verify_owner_pin' || functionCall.name === 'verify_confidential_pin'))
      ? { ...functionCall.args, pin: '[PIN UKRYTY]' }
      : (functionCall?.args && functionCall.name === 'endCall' && typeof functionCall.args.callSummary === 'string')
        ? { ...functionCall.args, callSummary: sanitizeTranscriptPII(functionCall.args.callSummary, this.piiRedactionEnabled, this.secretPins) }
        : functionCall?.args;
    console.log(`[Backend] Wykonuję operację biznesową: ${functionCall.name} z argumentami:`, JSON.stringify(safeArgsForLog));
    
    try {
      if (!this.tenantId) return { error: "Brak salonu w bazie danych." };
      const tenantId = this.tenantId;

      const args = functionCall.args || {};

      switch (functionCall.name) {
        case 'getServicesAndPrices': {
          const servicesData = await bookingService.getServicesAndPrices(tenantId);
          return {
            _instrukcjaJezykowa: "ODPOWIEDZ PO POLSKU (chyba że rozmówca wcześniej wprost poprosił pełnym zdaniem o zmianę języka). Akcent wschodni lub pojedyncze słowa (np. 'chačiu') OZNACZAJĄ JĘZYK POLSKI – kategoryczny zakaz przechodzenia na język obcy!",
            data: servicesData
          };
        }
        case 'getFAQ': {
          const faqData = await bookingService.getFAQ(tenantId, this.isConfidentialUnlocked);
          return {
            _instrukcjaJezykowa: "ODPOWIEDZ PO POLSKU (chyba że rozmówca wcześniej wprost poprosił pełnym zdaniem o zmianę języka). Akcent wschodni lub pojedyncze słowa (np. 'chačiu') OZNACZAJĄ JĘZYK POLSKI – kategoryczny zakaz przechodzenia na język obcy!",
            items: faqData
          };
        }
        case 'verify_owner_pin': {
          if (this.isOwnerLocked) {
            return {
              success: false,
              authorized: false,
              locked: true,
              attemptsRemaining: 0,
              error: "Dostęp do funkcji zarządczych zablokowany z powodu zbyt wielu błędnych prób wprowadzenia kodu PIN."
            };
          }
          const result = await bookingService.verifyOwnerPin(tenantId, args.pin);
          if (result.success) {
            this.isOwnerPinVerified = true;
            this.ownerPinAttempts = 0;
            console.log(`🔓 [CallOrchestrator] Właściciel autoryzowany kodem PIN!`);
            return {
              success: true,
              authorized: true
            };
          } else {
            this.ownerPinAttempts = (this.ownerPinAttempts || 0) + 1;
            console.warn(`❌ [CallOrchestrator] Błędny PIN Właściciela (${this.ownerPinAttempts}/3)`);
            if (this.ownerPinAttempts >= 3) {
              this.isOwnerLocked = true;
              return {
                success: false,
                authorized: false,
                locked: true,
                attemptsRemaining: 0,
                error: "Przekroczono limit prób PIN. Dostęp do funkcji zarządczych zablokowany na czas tej rozmowy."
              };
            }
            return {
              success: false,
              authorized: false,
              attemptsRemaining: 3 - this.ownerPinAttempts
            };
          }
        }
        case 'verify_confidential_pin': {
          const result = await bookingService.verifyConfidentialPin(tenantId, args.pin, args.topic);
          if (result.success) {
            this.isConfidentialUnlocked = true;
            this.confidentialPinAttempts = 0;
            if (args?.pin && !this.secretPins.includes(String(args.pin).trim())) {
              this.secretPins.push(String(args.pin).trim());
            }
            const topicDesc = args.topic ? ` (temat: ${args.topic})` : '';
            this.callActionJournal.push(`[🔒 Poufne] Rozmówca odblokował wiedzę poufną poprawnym kodem PIN${topicDesc}`);
            console.log(`🔓 [CallOrchestrator] Wiedza poufna odblokowana kodem PIN!`);
            return {
              success: true,
              answer: result.answer
            };
          } else {
            this.confidentialPinAttempts = (this.confidentialPinAttempts || 0) + 1;
            console.warn(`❌ [CallOrchestrator] Błędny PIN wiedzy poufnej (${this.confidentialPinAttempts}/3)`);
            if (this.confidentialPinAttempts >= 3) {
              return {
                success: false,
                locked: true,
                attemptsRemaining: 0
              };
            }
            return {
              success: false,
              attemptsRemaining: 3 - this.confidentialPinAttempts
            };
          }
        }
        case 'checkAvailability': {
          const duration = args.durationMinutes ? Number(args.durationMinutes) : 30;
          const slots = await bookingService.checkAvailability(
            tenantId, 
            args.date, 
            args.serviceName, 
            duration, 
            args.preferredStaffName, 
            this.bookingMode, 
            args.numberOfNights, 
            this.callerRole, 
            this.vipContact?.category, 
            this.vipContact?.allowPrioritySlots
          );

          if (slots.length > 0) {
            return { availableSlots: slots };
          }

          // Jeśli na podany dzień brak slotów (np. weekend/dzień wolny), sprawdź kolejne dni robocze (do 5 dni w przód)
          const plDays = ['niedzielę', 'poniedziałek', 'wtorek', 'środę', 'czwartek', 'piątek', 'sobotę'];
          let nextAvailableDate: string | null = null;
          let nextAvailableSlots: string[] = [];
          let nextDayName = '';

          const baseReqDate = new Date(`${args.date}T12:00:00Z`);
          for (let offset = 1; offset <= 5; offset++) {
            const nextD = new Date(baseReqDate.getTime() + offset * 24 * 60 * 60 * 1000);
            const nextDateStr = nextD.toISOString().split('T')[0];
            const candidateSlots = await bookingService.checkAvailability(
              tenantId,
              nextDateStr,
              args.serviceName,
              duration,
              args.preferredStaffName,
              this.bookingMode,
              args.numberOfNights,
              this.callerRole,
              this.vipContact?.category,
              this.vipContact?.allowPrioritySlots
            );
            if (candidateSlots.length > 0) {
              nextAvailableDate = nextDateStr;
              nextAvailableSlots = candidateSlots;
              nextDayName = plDays[nextD.getUTCDay()];
              break;
            }
          }

          if (nextAvailableDate && nextAvailableSlots.length > 0) {
            return {
              availableSlots: [],
              suggestedDate: nextAvailableDate,
              suggestedDayName: nextDayName,
              suggestedSlots: nextAvailableSlots.slice(0, 4),
              info: `Brak wolnych terminów na dzień ${args.date}. Najbliższy dzień z terminami: ${nextAvailableDate} (${nextDayName}), godziny: ${nextAvailableSlots.slice(0, 4).join(', ')}.`
            };
          }

          return { 
            availableSlots: [], 
            info: `Brak wolnych terminów na dzień ${args.date} oraz w kolejnych kilku dniach roboczych.` 
          };
        }
        case 'bookAppointment': {
          if (args?.customerName) {
            this.callerNameFromAi = args.customerName;
          }
          // Zabezpieczenie przed podwójną rezerwacją: jeśli klient w trakcie rozmowy zmienił termin,
          // usuwamy wcześniejszą rezerwację z tej samej rozmowy, zachowując ostatecznie wybrany termin
          let isReschedule = false;
          if (this.bookedAppointments.length > 0) {
            isReschedule = true;
            for (const prevId of this.bookedAppointments) {
              try {
                await prisma.appointment.delete({ where: { id: prevId } });
                console.log(`[CallOrchestrator] Usunięto wcześniejszą rezerwację (${prevId}) po wyborze nowego terminu.`);
              } catch (delErr) {
                console.warn('[CallOrchestrator] Nie udało się usunąć wcześniejszej rezerwacji:', delErr);
              }
            }
            this.bookedAppointments = [];
          }
          const rawCustomerName = args.customerName || '';
          const normalizedCustName = normalizePolishNameToNominative(rawCustomerName) || rawCustomerName;
          if (normalizedCustName) {
            this.callerNameFromAi = normalizedCustName;
          }
          const bookRes: any = await bookingService.bookAppointment(
            tenantId, 
            normalizedCustName, 
            args.customerPhone, 
            args.serviceName, 
            args.startTime, 
            args.durationMinutes, 
            args.preferredStaffName, 
            this.bookingMode, 
            args.numberOfNights, 
            args.promoCode, 
            this.callerPhone, 
            args.contactLevel, 
            this.callerRole, 
            this.vipContact?.category, 
            this.vipContact?.allowPrioritySlots,
            isReschedule
          );
          if (bookRes && (bookRes.success || bookRes.appointment || !bookRes.error)) {
            const formattedDate = new Date(args.startTime).toLocaleString('pl-PL', { 
              timeZone: 'Europe/Warsaw', 
              weekday: 'long', 
              day: 'numeric', 
              month: 'long', 
              hour: '2-digit', 
              minute: '2-digit' 
            });
            const summaryText = `[📅 Rezerwacja] ${normalizedCustName || 'Klient'} zarezerwował termin na: ${formattedDate} (usługa: ${args.serviceName || 'Wizyta / Konsultacja'}).`;
            this.callActionJournal.push(summaryText);
            this.callSummaryFromAi = summaryText;
            if (bookRes.appointment?.id) {
              this.bookedAppointments.push(bookRes.appointment.id);
            }
            this.isAwaitingUserAfterAction = true;
            this.lastActionTimestamp = Date.now();
            console.log('📌 [CallOrchestrator] Zarezerwowano termin (bookAppointment). Włączam blokadę przedwczesnego endCall do momentu odpowiedzi rozmówcy.');
          }
          return bookRes;
        }
        case 'confirmAppointment': {
          const targetPhone = args.customerPhone || this.callerPhone;
          const targetId = this.outboundAppointmentId || args.appointmentId || undefined;
          const res = await bookingService.confirmAppointment(tenantId, targetPhone, targetId);
          if (res && (res.success || !res.error)) {
            this.isConfirmedOutbound = true;
            if (res.callLogId) this.confirmedCallLogId = res.callLogId;
            const summary = `[Potwierdzenie Telefon] Klient potwierdził spotkanie/wizytę w rozmowie telefonicznej.`;
            this.callSummaryFromAi = summary;
            this.callActionJournal.push(summary);
            if (this.outboundTaskId) {
              await prisma.outboundQueue.update({
                where: { id: this.outboundTaskId },
                data: { status: 'done', processedAt: new Date() }
              }).catch(console.error);
            }
          }
          return res;
        }
        case 'cancelAppointment': {
          const targetPhone = args.customerPhone || this.callerPhone;
          const targetId = this.outboundAppointmentId || args.appointmentId || undefined;
          const res = await bookingService.cancelAppointment(tenantId, targetPhone, targetId);
          if (res && (res.success || !res.error)) {
            this.isCancelledOutbound = true;
            this.isAwaitingUserAfterAction = true;
            this.lastActionTimestamp = Date.now();
            if (res.callLogId) this.confirmedCallLogId = res.callLogId;
            const summary = `[Odwołanie Telefon] Klient odwołał spotkanie/wizytę w rozmowie telefonicznej. Termin został zwolniony.`;
            this.callSummaryFromAi = summary;
            this.callActionJournal.push(summary);
            if (this.outboundTaskId) {
              await prisma.outboundQueue.update({
                where: { id: this.outboundTaskId },
                data: { status: 'done', processedAt: new Date() }
              }).catch(console.error);
            }
          }
          return res;
        }
        case 'rescheduleAppointment': {
          const targetPhone = args.customerPhone || this.callerPhone;
          const targetId = this.outboundAppointmentId || args.appointmentId || undefined;
          const res = await bookingService.rescheduleAppointment(tenantId, targetPhone, args.newStartTime, targetId, args.reason);
          if (res && (res.success || !res.error)) {
            this.isConfirmedOutbound = true;
            this.isAwaitingUserAfterAction = true;
            this.lastActionTimestamp = Date.now();
            if (res.callLogId) this.confirmedCallLogId = res.callLogId;
            const summary = `[Przełożenie Telefon] Klient przeniósł spotkanie na nowy termin: ${res.newStartTime || args.newStartTime}.${args.reason ? ` Powód: ${args.reason}` : ''}`;
            this.callSummaryFromAi = summary;
            this.callActionJournal.push(summary);
            if (this.outboundTaskId) {
              await prisma.outboundQueue.update({
                where: { id: this.outboundTaskId },
                data: { status: 'done', processedAt: new Date() }
              }).catch(console.error);
            }
          }
          return res;
        }
        case 'requestHumanContact': {
          const contactSummary = `[📞 Prośba o kontakt] ${args.reason || 'Prośba o oddzwonienie'}`;
          this.callSummaryFromAi = contactSummary;
          this.callActionJournal.push(contactSummary);
          return await bookingService.requestHumanContact(tenantId, args.customerPhone, args.reason);
        }
        case 'send_booking_sms_link':
          return await bookingService.sendBookingSmsLink(tenantId, this.callerPhone);
        case 'get_owner_activity_summary':
          if (this.callerRole !== 'OWNER' || (this.ownerRequirePin && !this.isOwnerPinVerified) || this.isOwnerLocked) {
            return { error: "Wymagana poprawna autoryzacja kodem PIN Właściciela. Dostęp do podsumowania aktywności jest zablokowany." };
          }
          return await bookingService.getOwnerActivitySummary(tenantId, args.timeRange);
        case 'send_summary_email':
          if (this.callerRole !== 'OWNER' || (this.ownerRequirePin && !this.isOwnerPinVerified) || this.isOwnerLocked) {
            return { error: "Wymagana poprawna autoryzacja kodem PIN Właściciela. Wysyłka raportu e-mail jest zablokowana." };
          }
          return await bookingService.sendSummaryEmail(tenantId, args.subject, args.contentMarkdown, args.timeRange);
        case 'save_call_message': {
          if (args?.callerName) this.callerNameFromAi = args.callerName;
          const cleanMessage = await ensurePolishSummary(args.rawMessage);
          const msgSummary = `[📝 Wiadomość] ${args.callerName || 'Rozmówca'}: ${cleanMessage}`;
          this.callSummaryFromAi = msgSummary;
          this.callActionJournal.push(msgSummary);
          this.isMessageLeft = true;
          this.isAwaitingUserAfterAction = true;
          this.lastActionTimestamp = Date.now();
          console.log('📌 [CallOrchestrator] Zapisano wiadomość (save_call_message). Włączam blokadę przedwczesnego endCall do momentu odpowiedzi rozmówcy.');
          return await bookingService.saveCallMessage(tenantId, this.callerPhone, args.callerName, cleanMessage, args.urgency, args.callbackRequested);
        }
        case 'block_calendar_time':
          if (this.callerRole !== 'OWNER' || (this.ownerRequirePin && !this.isOwnerPinVerified) || this.isOwnerLocked) {
            return { error: "Wymagana poprawna autoryzacja kodem PIN Właściciela. Blokowanie czasu w kalendarzu jest zablokowane." };
          }
          return await bookingService.blockCalendarTime(tenantId, args.startTime, args.durationMinutes, args.title);
        case 'transferCallToOwner': {
          if (this.businessProfile !== 'personal' || this.callerRole !== 'VIP' || !['VIP', 'Rodzina'].includes(this.vipContact?.category || '')) {
            return {
              status: "transfer_rejected",
              reason: "vip_only"
            };
          }
          if (this.transferAttempted) {
            return {
              status: "transfer_already_attempted"
            };
          }
          const twilioSid = process.env.TWILIO_ACCOUNT_SID;
          const twilioToken = process.env.TWILIO_AUTH_TOKEN;
          if (!this.callSid || !this.ownerPhone || !twilioSid || !twilioToken) {
            console.warn(`[Transfer] Brak danych do transferu: callSid=${this.callSid}, ownerPhone=${this.ownerPhone}`);
            return {
              status: "technical_unavailable"
            };
          }

          try {
            this.transferAttempted = true;
            const client = twilio(twilioSid, twilioToken);
            const host = process.env.HOST || 'beautyvoice-bff.web.app';
            const fallbackUrl = `https://${host}/api/voice/transfer-fallback?tenantId=${encodeURIComponent(tenantId)}&callerPhone=${encodeURIComponent(this.callerPhone)}&vipName=${encodeURIComponent(this.vipContact?.contactName || '')}&dialedNumber=${encodeURIComponent(this.dialedNumber || '')}`;

            console.log(`📞 [Transfer] Przełączam połączenie ${this.callSid} do właściciela ${this.ownerPhone}. Fallback: ${fallbackUrl}`);
            
            await client.calls(this.callSid).update({
              twiml: `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say language="pl-PL">Łączę bezpośrednio z właścicielem. Proszę czekać na linii.</Say>
  <Dial timeout="30" action="${fallbackUrl}">
    ${this.ownerPhone}
  </Dial>
</Response>`
            });

            return {
              status: "transferring"
            };
          } catch (err: any) {
            console.error(`[Transfer] Błąd wywołania Twilio call update:`, err);
            return {
              status: "transfer_error"
            };
          }
        }
        case 'endCall':
          // Blokada przedwczesnego zakończenia rozmowy:
          // Aktywna tylko w połączeniach przychodzących w trakcie tej samej tury lub natychmiast po wykonaniu akcji (< 5s),
          // jeśli asystent nie zdążył jeszcze zadać pytania "Czy mogę jeszcze w czymś pomóc?".
          // W połączeniach wychodzących (outbound) asystent dzwoni w jednym celu i może natychmiast zakończyć połączenie.
          const isRecentlyAfterAction = !this.outboundTaskId &&
            this.isAwaitingUserAfterAction && 
            this.lastActionTimestamp && 
            (Date.now() - this.lastActionTimestamp < 5000);

          if (isRecentlyAfterAction) {
            console.warn('⚠️ [EndCall BLOCKED] Gemini próbowało wywołać endCall natychmiast po akcji biznesowej (<5s) bez czekania na odpowiedź. Nakazuję poczekać na odpowiedź rozmówcy.');
            return {
              status: "waiting_for_user",
              actionTaken: false,
              message: "Akcja została zarejestrowana, ale połączenie trwa. Poczekaj na odpowiedź rozmówcy na zadane pytanie i nie powtarzaj go drugi raz."
            };
          }
          this.isAwaitingUserAfterAction = false;

          this.isTerminating = true;
          const hasTurnAudio = this.currentTurnAudioDurationMs > 300;
          const isV1BetaEndCall = this.geminiClient?.getModelInfo().apiVersion === 'v1beta';

          if (hasTurnAudio) {
            console.log(`📞 [EndCall] Gemini wygenerowało naturalne pożegnanie (${Math.round(this.currentTurnAudioDurationMs)}ms) w tej samej turze przed/w trakcie endCall.`);
            this.shouldHangupAfterTurn = true;
            this.isWaitingForFarewellTurn = false;
            this.farewellAudioDurationMs = this.currentTurnAudioDurationMs;
            if (!this.turnStartTime) this.turnStartTime = Date.now() - 1000;

            if (isV1BetaEndCall) {
              // Na gemini-live-1 (v1beta) po BLOCKING endCall pożegnanie jest już wygenerowane —
              // opróżniamy bufor i blokujemy ewentualne spóźnione/dodatkowe audio, aby wyeliminować wycieki po endCall.
              this.flushTurnBufferToTwilio();
              this.isTurnCanceled = true;
            }

            const elapsedPlaybackMs = Date.now() - this.turnStartTime;
            const remainingAudioMs = Math.max(0, this.currentTurnAudioDurationMs - elapsedPlaybackMs);
            const minDelay = isV1BetaEndCall ? 2500 : 1500;
            const padDelay = isV1BetaEndCall ? 1200 : 800;
            const finalHangupDelayMs = Math.min(Math.max(remainingAudioMs + padDelay, minDelay), 10000);
            console.log(`⏱️ [EndCall] Odłożenie słuchawki zaplanowane za ${Math.round(finalHangupDelayMs)}ms (w buforze Twilio pozostało: ~${Math.round(remainingAudioMs)}ms).`);

            if (this.hangupTimeout) clearTimeout(this.hangupTimeout);
            this.hangupTimeout = setTimeout(async () => {
              await this.terminateTwilioCall();
            }, finalHangupDelayMs);
          } else {
            console.log('⏳ [EndCall] endCall wywołano bez wcześniejszego audio w tej turze. Oczekuję na osobną turę z mową pożegnalną od Gemini.');
            this.isWaitingForFarewellTurn = true;
            this.shouldHangupAfterTurn = false;
            this.farewellAudioDurationMs = 0;
            this.farewellStartTime = 0;

            if (!this.hangupTimeout) {
              this.hangupTimeout = setTimeout(async () => {
                console.log('⏱️ [EndCall] Awaryjne zamknięcie połączenia (watchdog timeout po wywołaniu endCall).');
                await this.terminateTwilioCall();
              }, 5000);
            }
          }

          if (args?.callSummary) {
            const polishSummary = await ensurePolishSummary(args.callSummary);
            this.callSummaryFromAi = sanitizeTranscriptPII(polishSummary, this.piiRedactionEnabled, this.secretPins);
            console.log(`📝 [CallOrchestrator] Odebrano podsumowanie od AI: "${this.callSummaryFromAi}"`);
          }
          if (args?.callerName) {
            this.callerNameFromAi = normalizePolishNameToNominative(args.callerName) || args.callerName;
          }
          if (isV1BetaEndCall) {
            if (hasTurnAudio) {
              return { __skipToolResponse: true, status: "ok", success: true };
            }
            return { status: "ok", goodbye_required: true };
          }
          return {
            status: "ok",
            success: true,
            message: hasTurnAudio
              ? "Rozmowa zakończona w systemie. Pożegnanie zostało już wypowiedziane, zamilknij natychmiast, nic więcej nie mów."
              : "Połączenie jest kończone w systemie. Pożegnaj się teraz uprzejmie z rozmówcą dokładnie jednym krótkim, ciepłym zdaniem (np. 'Dziękuję bardzo za rozmowę, do usłyszenia, życzę miłego dnia!'). Po wypowiedzeniu pożegnania zamilknij."
          };
        default:
          return { error: `Narzędzie ${functionCall.name} nie istnieje.` };
      }
    } catch (err: any) {
      console.error(`[Backend] Błąd w ${functionCall.name}:`, err);
      return { error: err.message || "Błąd wewnętrzny serwera." };
    }
  }

  private async processIncomingAudio(payloadBase64: string) {
    if (this.isTerminating) {
      return;
    }

    const float32Array = AudioPipeline.decodeTwilioMulawTo16kHz(payloadBase64);
    
    // 1. Sprawdzamy lokalny Silero VAD pod kątem wtrącenia użytkownika (Barge-in)
    let isSpeechDetected = false;
    await this.vadService.processAudio(float32Array, (speechProb) => {
      this.lastActivityTime = Date.now(); // Wykryto ludzką mowę (nie szum w tle!)
      this.silencePromptSent = false;
      this.silenceFarewellSent = false;
      isSpeechDetected = true;
      if (this.isAwaitingUserAfterAction) {
        console.log(`🗣️ [VAD] Wykryto mowę rozmówcy po akcji asystenta (prob: ${speechProb.toFixed(2)}). Zwalniam blokadę endCall.`);
        this.isAwaitingUserAfterAction = false;
      }
      if (this.agentSpeaking || this.isTurnStreaming || this.turnAudioQueue.length > 0) {
        console.log(`🗣️ [VAD Barge-in] Wykryto mowę użytkownika (prob: ${speechProb.toFixed(2)}) w trakcie wypowiedzi asystenta!`);
        this.executeBargeInMechanism();
      }
    });

    // Jeśli poprzednia tura została anulowana, a użytkownik mówi (i bot milczy), resetujemy flagę
    if (this.isTurnCanceled && !this.agentSpeaking && !this.isTurnStreaming) {
      this.isTurnCanceled = false;
    }

    // 2. FULL-DUPLEX: Zawsze przesyłamy dźwięk dzwoniącego do Gemini Live API w trybie ciągłym,
    // co pozwala modelowi Gemini natychmiast wykrywać wejście w słowo (interrupted: true),
    // podczas gdy lokalny Silero VAD (z progiem 0.28) służy jako lokalny akcelerator szybkiego uciszania Twilio.
    if (!this.agentSpeaking && this.callMulawTotalBytes < this.MAX_TRANSCRIPT_AUDIO_BYTES) {
      const callerMulawChunk = Buffer.from(payloadBase64, 'base64');
      this.callMulawChunks.push(callerMulawChunk);
      this.callMulawTotalBytes += callerMulawChunk.length;
    }

    const pcmBase64 = AudioPipeline.float32ToPcm16Base64(float32Array);
    this.geminiClient.sendRealtimeAudio(pcmBase64);
  }

  private streamGeminiAudioToCaller(audioBase64: string) {
    try {
      this.isModelInteractionInProgress = false;
      // Jeśli bieżąca tura została przerwana (barge-in) lub rozmowa została zakończona, odrzucamy spóźnione pakiety z Gemini
      if (this.isTurnCanceled || this.isTerminatedAudio) {
        return;
      }

      const outMulawBuffer = AudioPipeline.encodeGemini24kHzToTwilioMulaw(audioBase64);
      if (this.callMulawTotalBytes < this.MAX_TRANSCRIPT_AUDIO_BYTES) {
        const botMulawChunk = Buffer.from(outMulawBuffer);
        this.callMulawChunks.push(botMulawChunk);
        this.callMulawTotalBytes += botMulawChunk.length;
      }
      const durationMs = outMulawBuffer.length / 8; // 8 bajtów na ms (8000Hz mulaw)
      this.lastActivityTime = Math.max(this.lastActivityTime, Date.now() + durationMs); // Asystentka mówi - uwzględniamy czas rzeczywistego odtwarzania w Twilio
      if (!this.agentSpeaking || this.turnStartTime === 0) {
        this.turnStartTime = Date.now();
      }
      this.agentSpeaking = true;
      this.currentTurnAudioDurationMs += durationMs;

      if (this.isTerminating) {
        if (!this.farewellStartTime) {
          this.farewellStartTime = Date.now();
        }
        this.farewellAudioDurationMs += durationMs;

        // Dynamiczne podtrzymanie watchdoga: dopóki Gemini aktywnie dosyła pakiety mowy pożegnalnej, nie zrywaj połączenia
        if (this.hangupTimeout) {
          clearTimeout(this.hangupTimeout);
          const elapsed = Date.now() - (this.farewellStartTime || this.turnStartTime || Date.now());
          const remaining = Math.max(0, this.farewellAudioDurationMs - elapsed);
          const delay = Math.min(Math.max(remaining + 800, 1500), 10000);
          this.hangupTimeout = setTimeout(async () => {
            console.log('⏱️ [EndCall] Zamknięcie połączenia po zakończeniu odtwarzania mowy pożegnalnej.');
            await this.terminateTwilioCall();
          }, delay);
        }
      }

      if (this.isTurnStreaming) {
        // Faza ciągłego strumieniowania: Twilio ma już poduszkę rozbiegową, wysyłamy od razu!
        this.sendMediaMessage(Buffer.from(outMulawBuffer).toString('base64'));
      } else {
        // Faza bufora rozbiegowego (Adaptive Jitter Buffer): gromadzimy pierwsze 200ms
        this.turnAudioQueue.push(outMulawBuffer);
        this.turnBufferedDurationMs += durationMs;

        if (this.turnBufferedDurationMs >= this.PREBUFFER_THRESHOLD_MS) {
          this.flushTurnBufferToTwilio();
        }
      }
    } catch (err) {
      console.error('[Egress] Błąd transformacji audio:', err);
    }
  }

  private flushTurnBufferToTwilio() {
    if (this.turnAudioQueue.length === 0 || this.isTurnCanceled) return;

    // Łączymy wszystkie zbuforowane klatki w jedną spójną poduszkę dźwiękową (200ms)
    const totalBytes = this.turnAudioQueue.reduce((acc, buf) => acc + buf.length, 0);
    const combinedBuffer = new Uint8Array(totalBytes);
    let offset = 0;
    for (const buf of this.turnAudioQueue) {
      combinedBuffer.set(buf, offset);
      offset += buf.length;
    }

    this.sendMediaMessage(Buffer.from(combinedBuffer).toString('base64'));
    this.isTurnStreaming = true;
    this.turnAudioQueue = [];
    this.turnBufferedDurationMs = 0;
  }

  private sendMediaMessage(payloadBase64: string) {
    if (!this.streamSid || this.twilioWs.readyState !== WebSocket.OPEN) return;
    this.twilioWs.send(JSON.stringify({
      event: 'media',
      streamSid: this.streamSid,
      media: { payload: payloadBase64 }
    }));
  }
}
