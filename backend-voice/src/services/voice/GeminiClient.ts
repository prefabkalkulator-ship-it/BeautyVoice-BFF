import { WebSocket } from 'ws';
import { getSystemPrompt } from '../../prompts/systemPrompt';
import { BookingService } from '../BookingService';
import { prisma } from '../../prisma';
import { AI_MODELS, GeminiLiveApiVersion, GeminiThinkingLevel } from '../../config/aiModels';

export interface GeminiUsageSummary {
  turnsWithUsage: number;
  sumPromptTokens: number;
  sumCachedTokens: number;
  sumResponseTokens: number;
  sumThoughtsTokens: number;
  lastPromptTokens: number;
  lastCachedTokens: number;
  lastTotalTokens: number;
  resumptionsCount: number;
}

export interface GeminiClientCallbacks {
  onAudioReceived: (audioBase64: string) => void;
  onToolCall: (toolCall: any) => void;
  onInterrupted?: () => void;
  onTurnComplete?: (meta?: { interactionStatus?: string }) => void;
  onVoiceActivity?: () => void;
  onClose?: (code: number, reason: string) => void;
  onUsageMetadata?: (usage: any) => void;
  onOutputTranscript?: (text: string) => void;
  voiceModel?: string;
  apiVersion?: GeminiLiveApiVersion;
  thinkingLevel?: GeminiThinkingLevel;
  enableSessionResumption?: boolean;
  enableContextCompression?: boolean;
  enableOutputTranscription?: boolean;
  voiceName: string;
  businessProfile: string;
  bookingMode: string;
  tenantId?: string;
  botName?: string;
  tenantName?: string;
  toneOfVoice?: string;
  contextHistory?: string;
  // Właściwości Asystenta Osobistego
  callerRole?: 'OWNER' | 'VIP' | 'GUEST' | 'SPAM';
  vipName?: string;
  vipCategory?: string;
  vipNotes?: string;
  profession?: string;
  bioSummary?: string;
  bufferMinutes?: number;
  ownerName?: string;
  ownerGender?: string;
  companyName?: string;
  businessCategory?: string;
  assistantRole?: string;
  formalityLevel?: string;
  personalSchedule?: any;
  callerPhone?: string;
  proactiveMode?: boolean;
  isReturningCaller?: boolean;
  returningCallerName?: string;
  returningCallerGender?: 'MALE' | 'FEMALE' | 'UNKNOWN';
  ownerRequirePin?: boolean;
  isOwnerPinVerified?: boolean;
  confidentialTopics?: string[];
  bookingExternalUrl?: string;
  serviceAreaDescription?: string;
  qualificationPrompt?: string;
  leadQuestion1?: string;
  leadQuestion2?: string;
  leadQuestion3?: string;
  isPersonalExpert?: boolean;
  shouldSaveTranscript?: boolean;
}

export class GeminiClient {
  private ws: WebSocket | null = null;
  private callbacks: GeminiClientCallbacks;
  private pendingGreetingObj: any = null;
  private intentionalClose: boolean = false;

  private readonly model: string;
  private readonly apiVersion: GeminiLiveApiVersion;
  private readonly thinkingLevel?: GeminiThinkingLevel;
  private readonly enableSessionResumption: boolean;
  private readonly enableContextCompression: boolean;
  private readonly enableOutputTranscription: boolean;
  private currentOutputTranscript: string = '';

  private cachedSystemPromptText: string | null = null;
  private resumptionHandle: string | null = null;
  private isReconnecting: boolean = false;
  private reconnectAttempts: number = 0;
  private reconnectTimeout: NodeJS.Timeout | null = null;
  private readonly MAX_RECONNECT_ATTEMPTS: number = 3;
  private hasSetupComplete: boolean = false;

  private usageSummary: GeminiUsageSummary = {
    turnsWithUsage: 0,
    sumPromptTokens: 0,
    sumCachedTokens: 0,
    sumResponseTokens: 0,
    sumThoughtsTokens: 0,
    lastPromptTokens: 0,
    lastCachedTokens: 0,
    lastTotalTokens: 0,
    resumptionsCount: 0
  };

  constructor(callbacks: GeminiClientCallbacks) {
    this.callbacks = callbacks;
    this.model = callbacks.voiceModel || AI_MODELS.VOICE_LIVE;
    this.apiVersion = callbacks.apiVersion || 'v1alpha';
    this.thinkingLevel = callbacks.thinkingLevel;
    this.enableSessionResumption = Boolean(callbacks.enableSessionResumption);
    this.enableContextCompression = Boolean(callbacks.enableContextCompression);
    this.enableOutputTranscription = Boolean(callbacks.enableOutputTranscription);
  }

  getUsageSummary(): GeminiUsageSummary {
    return { ...this.usageSummary };
  }

  getModelInfo(): { model: string; apiVersion: GeminiLiveApiVersion; thinkingLevel?: GeminiThinkingLevel } {
    return { model: this.model, apiVersion: this.apiVersion, thinkingLevel: this.thinkingLevel };
  }

  connect(isResume: boolean = false) {
    this.intentionalClose = false;
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      console.error('[Gemini] Brak klucza GEMINI_API_KEY.');
      return;
    }

    const url = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.${this.apiVersion}.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(apiKey)}`;
    const currentWs = new WebSocket(url);
    this.ws = currentWs;
    this.hasSetupComplete = false;

    currentWs.on('open', () => {
      if (this.ws !== currentWs) return;
      this.isReconnecting = false;
      console.log(`🔗 [Gemini] Nawiązano połączenie WebSocket (${this.apiVersion}, model: ${this.model}${isResume ? ', RESUME' : ''})`);
      this.sendSetup(isResume);
    });

    currentWs.on('message', (data: Buffer | string) => {
      if (this.ws !== currentWs) return;
      this.handleMessage(data);
    });

    currentWs.on('close', (code, reason) => {
      if (this.ws !== currentWs) return;
      const reasonStr = reason.toString();
      console.log(`🔌 [Gemini] Zamknięto połączenie (${this.model}, ${this.apiVersion}). Kod: ${code}, Powód: ${reasonStr}`);

      // Automatyczne wznowienie sesji (np. po rotacji WebSocketu ~10 min lub chwilowym zerwaniu sieci).
      // Celowo NIE wznawiamy przy błędach konfiguracji (1007/1008) ani wyczerpanym limicie quota (1011 quota).
      const canResume =
        !this.intentionalClose &&
        this.enableSessionResumption &&
        Boolean(this.resumptionHandle) &&
        this.reconnectAttempts < this.MAX_RECONNECT_ATTEMPTS &&
        code !== 1007 &&
        code !== 1008 &&
        !/quota/i.test(reasonStr);

      if (canResume) {
        this.isReconnecting = true;
        this.reconnectAttempts++;
        this.usageSummary.resumptionsCount++;
        console.log(`🔄 [Gemini] Wznawiam sesję przez sessionResumption (próba ${this.reconnectAttempts}/${this.MAX_RECONNECT_ATTEMPTS})...`);
        this.reconnectTimeout = setTimeout(() => {
          this.reconnectTimeout = null;
          if (!this.intentionalClose) {
            this.connect(true);
          }
        }, 200);
        return;
      }

      if (!this.intentionalClose) {
        this.callbacks.onClose?.(code, reasonStr);
      }
    });

    currentWs.on('error', (err) => {
      if (this.ws !== currentWs) return;
      console.error(`[Gemini] Błąd WS (${this.model}, ${this.apiVersion}):`, err.message || err);
    });
  }

  private flushPendingGreeting() {
    if (!this.pendingGreetingObj || this.ws?.readyState !== WebSocket.OPEN) return;
    console.log("[Gemini] Wysyłanie zbuforowanego powitania początkowego po nawiązaniu sesji.");
    this.send(this.pendingGreetingObj);
    this.pendingGreetingObj = null;
  }

  private sendSetup(isResume: boolean = false) {
    const aiVoice = this.callbacks.voiceName;
    const businessProfile = this.callbacks.businessProfile;
    const bookingMode = this.callbacks.bookingMode;
    const callerRole = this.callbacks.callerRole || 'GUEST';

    if (this.cachedSystemPromptText === null) {
      this.cachedSystemPromptText = getSystemPrompt({
        tenantName: this.callbacks.tenantName || "BeautyVoice",
        businessProfile: businessProfile,
        voiceName: aiVoice,
        bookingMode: bookingMode,
        botNameArg: (this.callbacks.botName !== undefined && this.callbacks.botName !== null) ? this.callbacks.botName : "Ewa",
        toneOfVoiceArg: this.callbacks.toneOfVoice || "profesjonalny",
        contextHistory: this.callbacks.contextHistory || "",
        isTextChat: false,
        callerRole: callerRole,
        vipName: this.callbacks.vipName,
        vipCategory: this.callbacks.vipCategory,
        vipNotes: this.callbacks.vipNotes,
        profession: this.callbacks.profession,
        bioSummary: this.callbacks.bioSummary,
        bufferMinutes: this.callbacks.bufferMinutes,
        ownerName: this.callbacks.ownerName,
        ownerGender: this.callbacks.ownerGender,
        companyName: this.callbacks.companyName,
        businessCategory: this.callbacks.businessCategory,
        assistantRole: this.callbacks.assistantRole,
        formalityLevel: this.callbacks.formalityLevel,
        personalSchedule: this.callbacks.personalSchedule,
        callerPhone: this.callbacks.callerPhone,
        proactiveMode: this.callbacks.proactiveMode,
        isReturningCaller: this.callbacks.isReturningCaller,
        returningCallerName: this.callbacks.returningCallerName,
        returningCallerGender: this.callbacks.returningCallerGender,
        ownerRequirePin: this.callbacks.ownerRequirePin,
        isOwnerPinVerified: this.callbacks.isOwnerPinVerified,
        confidentialTopics: this.callbacks.confidentialTopics,
        bookingExternalUrl: this.callbacks.bookingExternalUrl,
        serviceAreaDescription: this.callbacks.serviceAreaDescription,
        qualificationPrompt: this.callbacks.qualificationPrompt,
        leadQuestion1: this.callbacks.leadQuestion1,
        leadQuestion2: this.callbacks.leadQuestion2,
        leadQuestion3: this.callbacks.leadQuestion3,
        isPersonalExpert: this.callbacks.isPersonalExpert,
        shouldSaveTranscript: this.callbacks.shouldSaveTranscript
      });
    }

    const generationConfig: Record<string, any> = {
      responseModalities: ["AUDIO"],
      speechConfig: {
        languageCode: "pl-PL",
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: aiVoice
          }
        }
      }
    };

    if (this.thinkingLevel) {
      generationConfig.thinkingConfig = {
        thinkingLevel: this.thinkingLevel
      };
    }

    const rawDeclarations = BookingService.getToolDefinitions(
      bookingMode,
      true,
      callerRole,
      businessProfile,
      this.callbacks.personalSchedule
    );
    // W gemini-live-1 (v1beta) domyślny tryb functionDeclarations zmienił się na NON_BLOCKING,
    // przez co model mówi dalej i uruchamia drugą turę po zwrocie toolResponse (np. save_call_message / endCall).
    // W trybie MINIMAL (lub bez thinkingLevel) wymuszamy jawnie BLOCKING dla deterministycznej telefonii.
    // Przy thinkingLevel LOW/MEDIUM/HIGH API dopuszcza wyłącznie NON_BLOCKING.
    const shouldForceBlockingTools =
      this.apiVersion === 'v1beta' &&
      (!this.thinkingLevel || this.thinkingLevel === 'MINIMAL');
    const functionDeclarations = shouldForceBlockingTools
      ? rawDeclarations.map((decl: any) => ({ ...decl, behavior: decl.behavior || 'BLOCKING' }))
      : rawDeclarations;

    const setupPayload: Record<string, any> = {
      model: this.model,
      systemInstruction: {
        parts: [{ text: this.cachedSystemPromptText }]
      },
      tools: [{
        functionDeclarations
      }],
      generationConfig,
      realtimeInputConfig: {
        automaticActivityDetection: {
          disabled: false,
          startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
          endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
          prefixPaddingMs: 300,
          silenceDurationMs: 900
        }
      }
    };

    if (this.enableSessionResumption) {
      setupPayload.sessionResumption = (isResume && this.resumptionHandle)
        ? { handle: this.resumptionHandle }
        : {};
    }

    if (this.enableContextCompression) {
      // Okno 128K: nie kompresujemy standardowych krótkich rozmów (1-8 min),
      // dzięki czemu Implicit Context Caching zostaje nietknięty, a długie rozmowy (10-15 min)
      // są bezpiecznie przycinane do 24K tokenów (systemInstruction pozostaje zachowany).
      setupPayload.contextWindowCompression = {
        triggerTokens: "48000",
        slidingWindow: {
          targetTokens: "24000"
        }
      };
    }

    if (this.enableOutputTranscription) {
      setupPayload.outputAudioTranscription = {};
    }

    const setupMessage = { setup: setupPayload };

    console.log(
      `[Gemini] Wysyłanie setupMessage dla: ${aiVoice}, Model: ${this.model}, API: ${this.apiVersion}` +
      (this.thinkingLevel ? `, thinking: ${this.thinkingLevel}` : '') +
      (shouldForceBlockingTools ? ', tools: BLOCKING' : '') +
      (this.enableOutputTranscription ? ', outTranscript: on' : '') +
      (isResume ? ' [RESUME]' : '')
    );
    this.ws?.send(JSON.stringify(setupMessage));

    // Na v1alpha (gemini-3.8-live) zachowujemy dotychczasowe natychmiastowe wysłanie powitania.
    // Na v1beta (gemini-live-1) czekamy na setupComplete, aby serwer nie pominął wiadomości.
    if (!isResume && this.apiVersion === 'v1alpha') {
      this.flushPendingGreeting();
    }
  }

  private handleMessage(rawData: Buffer | string) {
    try {
      const dataStr = rawData.toString();
      const response = JSON.parse(dataStr);

      if (response.setupComplete) {
        this.hasSetupComplete = true;
        this.reconnectAttempts = 0;
        console.log(
          `✅ [Gemini] setupComplete (${this.model}, ${this.apiVersion}` +
          `${response.setupComplete.sessionId ? `, sessionId: ${response.setupComplete.sessionId}` : ''})`
        );
        this.flushPendingGreeting();
      }

      if (response.sessionResumptionUpdate) {
        const upd = response.sessionResumptionUpdate;
        if (upd.resumable && upd.newHandle) {
          this.resumptionHandle = upd.newHandle;
        } else if (upd.resumable === false) {
          this.resumptionHandle = null;
        }
      }

      if (response.usageMetadata) {
        const u = response.usageMetadata;
        const promptTokens = Number(u.promptTokenCount || 0);
        const cachedTokens = Number(u.cachedContentTokenCount || 0);
        const responseTokens = Number(u.responseTokenCount || u.candidatesTokenCount || 0);
        const thoughtsTokens = Number(u.thoughtsTokenCount || 0);
        const totalTokens = Number(u.totalTokenCount || (promptTokens + responseTokens + thoughtsTokens));
        const cachePct = promptTokens > 0 ? Math.round((cachedTokens / promptTokens) * 100) : 0;

        this.usageSummary.turnsWithUsage++;
        this.usageSummary.sumPromptTokens += promptTokens;
        this.usageSummary.sumCachedTokens += cachedTokens;
        this.usageSummary.sumResponseTokens += responseTokens;
        this.usageSummary.sumThoughtsTokens += thoughtsTokens;
        this.usageSummary.lastPromptTokens = promptTokens;
        this.usageSummary.lastCachedTokens = cachedTokens;
        this.usageSummary.lastTotalTokens = totalTokens;

        const promptDetails = Array.isArray(u.promptTokensDetails)
          ? u.promptTokensDetails.map((d: any) => `${d.modality}:${d.tokenCount}`).join(',')
          : '';
        const responseDetails = Array.isArray(u.responseTokensDetails)
          ? u.responseTokensDetails.map((d: any) => `${d.modality}:${d.tokenCount}`).join(',')
          : '';

        console.log(
          `📊 [Gemini Usage] model=${this.model} evt=${this.usageSummary.turnsWithUsage} ` +
          `prompt=${promptTokens} cached=${cachedTokens} (${cachePct}%) ` +
          `resp=${responseTokens} thoughts=${thoughtsTokens} total=${totalTokens}` +
          (promptDetails ? ` in[${promptDetails}]` : '') +
          (responseDetails ? ` out[${responseDetails}]` : '')
        );
        this.callbacks.onUsageMetadata?.(u);
      }

      if (response.goAway) {
        console.warn(`⏳ [Gemini] Otrzymano goAway (timeLeft: ${response.goAway.timeLeft || 'unknown'}).`);
        if (
          !this.intentionalClose &&
          this.enableSessionResumption &&
          this.resumptionHandle &&
          !this.isReconnecting &&
          this.reconnectAttempts < this.MAX_RECONNECT_ATTEMPTS
        ) {
          console.log('🔄 [Gemini] Proaktywne wznowienie sesji po goAway...');
          this.isReconnecting = true;
          this.reconnectAttempts++;
          this.usageSummary.resumptionsCount++;
          const oldWs = this.ws;
          this.ws = null;
          try { oldWs?.close(1000, 'Proactive session resumption'); } catch {}
          this.connect(true);
          return;
        }
      }

      if (response.toolCallCancellation) {
        console.warn('⚠️ [Gemini] Otrzymano toolCallCancellation:', JSON.stringify(response.toolCallCancellation));
      }

      if (response.serverContent?.outputTranscription?.text) {
        this.currentOutputTranscript += response.serverContent.outputTranscription.text;
      }

      const isAudioChunk = Boolean(response.serverContent?.modelTurn?.parts?.some((p: any) => p?.inlineData));
      const isThoughtOrTranscriptOnly = Boolean(
        response.serverContent &&
        !response.serverContent.interrupted &&
        !response.serverContent.turnComplete &&
        !response.serverContent.generationComplete &&
        (
          response.serverContent.outputTranscription ||
          response.serverContent.inputTranscription ||
          response.serverContent.modelTurn?.parts?.every((p: any) => p?.thought)
        )
      );
      const isOnlyTelemetryOrResumption = Object.keys(response).every(
        k => k === 'usageMetadata' || k === 'sessionResumptionUpdate' || k === 'setupComplete' || (k === 'serverContent' && isThoughtOrTranscriptOnly)
      );
      if (!isAudioChunk && !isOnlyTelemetryOrResumption) {
        console.log('[Gemini] Otrzymano zdarzenie:', Object.keys(response));
      }

      if (response.error) {
        console.error('⚠️ [Gemini] Błąd zwrócony przez API:', dataStr);
      }

      if (response.serverContent?.interrupted) {
        if (this.currentOutputTranscript.trim()) {
          this.callbacks.onOutputTranscript?.(`${this.currentOutputTranscript.trim()} [INTERRUPTED]`);
          this.currentOutputTranscript = '';
        }
        console.log('⚡ [Gemini] Model zgłasza interrupted: true (Barge-in)!');
        this.callbacks.onInterrupted?.();
      }

      if (response.voiceActivity) {
        this.callbacks.onVoiceActivity?.();
      }

      if (response.serverContent?.modelTurn) {
        const parts = response.serverContent.modelTurn.parts || [];
        for (const part of parts) {
          if (!part.thought && part.inlineData?.data) {
            this.callbacks.onAudioReceived(part.inlineData.data);
          }
        }
      }

      if (response.serverContent?.turnComplete) {
        if (this.currentOutputTranscript.trim()) {
          this.callbacks.onOutputTranscript?.(this.currentOutputTranscript.trim());
          this.currentOutputTranscript = '';
        }
        const interactionStatus = response.serverContent?.interactionStatus;
        this.callbacks.onTurnComplete?.({ interactionStatus });
      }

      if (response.toolCall) {
        if (this.currentOutputTranscript.trim()) {
          this.callbacks.onOutputTranscript?.(this.currentOutputTranscript.trim());
          this.currentOutputTranscript = '';
        }
        this.callbacks.onToolCall(response.toolCall);
      }
    } catch (err) {
      console.error('[Gemini] Błąd parsowania:', err);
    }
  }

  sendRealtimeAudio(pcmBase64: string) {
    this.send({
      realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: pcmBase64 } }
    });
  }

  sendTurnComplete() {
    this.send({ clientContent: { turnComplete: true } });
  }
  
  sendInitialGreeting(contextText?: string) {
    const now = new Date();
    const warsawHour = parseInt(now.toLocaleTimeString('pl-PL', { timeZone: 'Europe/Warsaw', hour: '2-digit', hour12: false }), 10);
    const exactGreeting = (warsawHour >= 6 && warsawHour < 18) ? 'Dzień dobry' : 'Dobry wieczór';

    const transcriptNotice = this.callbacks.shouldSaveTranscript ? ' Informuję, że rozmowa jest transkrybowana.' : '';
    const greetingInstruction = `Użyj eleganckiego powitania "${exactGreeting}". Powitaj się dokładnie jeden raz.${transcriptNotice}`;

    const text = contextText 
      ? `Rozmówca połączył się. ${contextText}` 
      : `Rozmówca połączył się. ${greetingInstruction} Przywitaj się zwięźle jednym zwrotem powitalnym.`;
      
    const greetingObj = {
      clientContent: {
        turns: [{ role: 'user', parts: [{ text }] }],
        turnComplete: true
      }
    };

    const readyForGreeting = this.apiVersion === 'v1beta'
      ? (this.ws?.readyState === WebSocket.OPEN && this.hasSetupComplete)
      : (this.ws?.readyState === WebSocket.OPEN);

    if (readyForGreeting) {
      this.send(greetingObj);
    } else {
      console.log("[Gemini] Sesja jeszcze nie jest gotowa na powitanie, buforuję powitanie początkowe.");
      this.pendingGreetingObj = greetingObj;
    }
  }

  sendToolResponse(functionResponses: any[]) {
    this.send({
      toolResponse: { functionResponses }
    });
  }

  sendInputText(text: string) {
    this.send({
      clientContent: {
        turns: [{ role: 'user', parts: [{ text: `[SYSTEM CONTEXT UPDATE] ${text}` }] }],
        turnComplete: false
      }
    });
  }

  isLive(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  sendSystemPromptTurn(text: string) {
    this.send({
      clientContent: {
        turns: [{ role: 'user', parts: [{ text }] }],
        turnComplete: true
      }
    });
  }

  private send(obj: any) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj));
    }
  }

  close() {
    this.intentionalClose = true;
    this.isReconnecting = false;
    if (this.currentOutputTranscript.trim()) {
      this.callbacks.onOutputTranscript?.(this.currentOutputTranscript.trim());
      this.currentOutputTranscript = '';
    }
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
    this.ws?.close();
  }
}
