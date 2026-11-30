import { SMSService } from './services/sms/SMSService';
import { parseWarsawDateTime } from './services/BookingService';
import express from 'express';
import cors from 'cors';
import twilio from 'twilio';
import { webhookController } from './controllers/WebhookController';
import { knowledgeService } from './services/KnowledgeExtractorService';
import { VoiceOutboundService } from './services/voice/VoiceOutboundService';
import { PushService } from './services/PushService';
import {
  isTenantEligibleForTranscripts,
  shouldRecordTranscriptForTenant,
  isPiiRedactionEnabledForTenant,
  sanitizeTranscriptPII
} from './services/LanguageSafetyService';

const app = express();

app.use(cors());
app.use(express.json({
  limit: '50mb',
  verify: (req: any, _res, buf) => {
    if (req.originalUrl && req.originalUrl.startsWith('/api/stripe/webhook')) {
      req.rawBody = buf;
    }
  }
}));
app.use((req, res, next) => { res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate'); res.setHeader('Pragma', 'no-cache'); res.setHeader('Expires', '0'); res.setHeader('Surrogate-Control', 'no-store'); next(); });

app.use((req, res, next) => {
  (req as any).tenantId = req.headers['x-tenant-id'] || req.body?.tenantId || req.query?.tenantId;
  next();
});

async function getContextTenant(req: any) {
  const rawTid = req.headers?.['x-tenant-id'] || req.body?.tenantId || req.query?.tenantId || req.tenantId;
  const tid = (rawTid && rawTid !== 'null' && rawTid !== 'undefined' && rawTid !== '00000000-0000-0000-0000-000000000000') ? String(rawTid).trim() : null;

  if (tid) {
    try {
      const found = await prisma.tenant.findUnique({ where: { id: tid } });
      if (found) return found;
    } catch (_) {}
  }

  // 2. Try looking up by phone
  const rawPhone = req.headers?.['x-tenant-phone'] || req.body?.phoneNumber || req.body?.tenantPhone || req.query?.phoneNumber;
  if (rawPhone && rawPhone !== 'null' && rawPhone !== 'undefined') {
    try {
      const clean = String(rawPhone).replace(/[\s\-()]/g, '');
      const found = await prisma.tenant.findFirst({
        where: {
          OR: [
            { phoneNumber: String(rawPhone).trim() },
            { phoneNumber: clean },
            { phoneNumber: { contains: clean.length > 6 ? clean.slice(-9) : clean } }
          ]
        }
      });
      if (found) return found;
    } catch (_) {}
  }

  // 3. Fallback: non-DEMO tenant with an active subscription or newest non-DEMO tenant
  try {
    const activeWithSub = await prisma.tenant.findFirst({
      where: { 
        name: { not: 'DEMO' },
        subscription: { isNot: null }
      },
      orderBy: { createdAt: 'desc' }
    });
    if (activeWithSub) return activeWithSub;

    const nonDemo = await prisma.tenant.findFirst({
      where: { name: { not: 'DEMO' } },
      orderBy: { createdAt: 'desc' }
    });
    if (nonDemo) return nonDemo;
  } catch (_) {}

  // 4. Ultimate fallback: any tenant
  return await prisma.tenant.findFirst();
}

app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Endpoint używany przez asystenta głosowego (np. Vapi.ai) lub nasz frontendowy symulator
app.post('/api/chat', (req, res) => webhookController.handleIncomingChat(req, res));

// Endpoint specyficzny dla Custom LLM z Vapi.ai (wymaga standardu OpenAI)
app.post('/api/vapi-llm/chat/completions', (req, res) => webhookController.handleVapiCustomLLM(req, res));

// --- API dla PWA Dashboard ---
import { prisma } from './prisma';

import { adminAuthMiddleware } from './middleware/adminAuth';

app.get('/api/fix-db', adminAuthMiddleware, async (req, res) => {
  const tenants = await prisma.tenant.findMany({ include: { subscription: true } });
  res.json({ tenants });
});

// Kampanie Wychodzące - Egzekucja
app.post('/api/campaigns/execute', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(403).json({ error: 'Brak dostępu' });

    const { toolName, args } = req.body;

    // Pobierz subskrypcje
    const sub = await prisma.subscription.findUnique({ where: { tenantId: tenant.id } });
    const planName = (sub?.planName || '').toLowerCase();
    const isPersonal = tenant.businessProfile === 'personal' || planName.includes('personal');
    const isPremium = !isPersonal && (planName === 'premium' || planName === 'beta_pilot' || planName === 'pilot');
    if (!isPremium) {
      return res.status(403).json({ error: 'Moduł Marketing AI wymaga Pakietu Premium B2B' });
    }

    if (toolName === 'create_informational_campaign') {
      const { campaign_name, channel, audience_tags, message_content, scheduled_time } = args;
      
      const campaign = await prisma.campaign.create({
        data: {
          tenantId: tenant.id,
          name: campaign_name || 'Kampania Informacyjna',
          type: channel === 'voice_call' ? 'voice' : 'sms',
          status: 'scheduled',
          messageContent: message_content,
        }
      });

      let whereClause: any = { tenantId: tenant.id };
      if (audience_tags) {
        const tagsArray = audience_tags.split(',').map((t: string) => t.trim());
        const normalTags = tagsArray.filter(t => t.toLowerCase() !== '#uśpieni' && t.toLowerCase() !== 'uśpieni');
        
        if (normalTags.length > 0) {
           whereClause.tags = { hasSome: normalTags };
        }
        
        if (tagsArray.some(t => t.toLowerCase() === '#uśpieni' || t.toLowerCase() === 'uśpieni')) {
           const ninetyDaysAgo = new Date();
           ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);
           whereClause.OR = [
             { lastVisitAt: { lt: ninetyDaysAgo } },
             { lastVisitAt: null, createdAt: { lt: ninetyDaysAgo } }
           ];
        }
      }

      const customers = await prisma.customer.findMany({ where: whereClause });

      // Dodaj do kolejki
      for (const cust of customers) {
        if (!cust.phone) continue;
        await prisma.outboundQueue.create({
          data: {
            tenantId: tenant.id,
            targetPhone: cust.phone,
            channel: channel === 'voice_call' ? 'voice' : 'sms',
            payload: { customerId: cust.id, campaignId: campaign.id, text: message_content },
            status: 'pending',
            scheduledFor: new Date()
          }
        });
      }

      return res.json({ success: true, customersCount: customers.length, campaignId: campaign.id });
    } 
    
    
    if (toolName === 'send_nps_surveys') {
        const yesterday = new Date();
        yesterday.setDate(yesterday.getDate() - 1);
        yesterday.setHours(0, 0, 0, 0);
        const endOfYesterday = new Date(yesterday);
        endOfYesterday.setHours(23, 59, 59, 999);
        
        const apps = await prisma.appointment.findMany({
          where: {
            tenantId: tenant.id,
            endTime: { gte: yesterday, lte: endOfYesterday },
            surveySent: false,
            status: { not: 'cancelled' }
          }
        });

        if (apps.length === 0) {
          return res.json({ success: true, message: 'Brak nowych wizyt do wysłania ankiet.' });
        }

        for (const app of apps) {
          await prisma.outboundQueue.create({
            data: {
              tenantId: app.tenantId,
              targetPhone: app.customerPhone,
              channel: 'sms',
              payload: { text: "Dziękujemy za wczorajszą wizytę! Jak oceniasz nasze usługi w skali od 1 do 5? Odpisz oceniając naszą pracę!" },
              status: 'pending',
              scheduledFor: new Date()
            }
          });
          await prisma.appointment.update({
            where: { id: app.id },
            data: { surveySent: true }
          });
        }
        return res.json({ success: true, message: `Kolejka zasilona (${apps.length} ankiet).` });
    } else if (toolName === 'create_last_minute_offer') {
      const { campaign_name, audience_tags, message_content, target_datetime } = args;
      
      const campaign = await prisma.campaign.create({
        data: {
          tenantId: tenant.id,
          name: campaign_name || 'Last Minute Offer',
          type: 'sms',
          status: 'scheduled',
          messageContent: message_content,
        }
      });

      // Zarejestruj wirtualną rezerwację (Last minute slot)
      const targetDate = target_datetime ? new Date(target_datetime) : new Date();
      // Dodaj godzinę końca (+1h)
      const endDate = new Date(targetDate.getTime() + 60*60*1000);
      
      // Wybierzmy pierwszą usługę i pracownika (fallback)
      const service = await prisma.service.findFirst({ where: { tenantId: tenant.id } });
      const staff = await prisma.staffMember.findFirst({ where: { tenantId: tenant.id } });
      
      await prisma.appointment.create({
        data: {
          tenantId: tenant.id,
          serviceId: service ? service.id : '',
          staffId: staff ? staff.id : null,
          customerName: 'Last Minute Slot',
          customerPhone: 'SYSTEM',
          startTime: targetDate,
          endTime: endDate,
          status: 'last_minute_offer'
        }
      });

      let whereClause: any = { tenantId: tenant.id };
      if (audience_tags) {
        const tagsArray = audience_tags.split(',').map((t: string) => t.trim());
        const normalTags = tagsArray.filter(t => t.toLowerCase() !== '#uśpieni' && t.toLowerCase() !== 'uśpieni');
        
        if (normalTags.length > 0) {
           whereClause.tags = { hasSome: normalTags };
        }
        
        if (tagsArray.some(t => t.toLowerCase() === '#uśpieni' || t.toLowerCase() === 'uśpieni')) {
           const ninetyDaysAgo = new Date();
           ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);
           whereClause.OR = [
             { lastVisitAt: { lt: ninetyDaysAgo } },
             { lastVisitAt: null, createdAt: { lt: ninetyDaysAgo } }
           ];
        }
      }

      const customers = await prisma.customer.findMany({ where: whereClause });

      for (const cust of customers) {
        if (!cust.phone) continue;
        await prisma.outboundQueue.create({
          data: {
            tenantId: tenant.id,
            targetPhone: cust.phone,
            channel: 'sms',
            payload: { customerId: cust.id, campaignId: campaign.id, text: message_content },
            status: 'pending',
            scheduledFor: new Date()
          }
        });
      }

      return res.json({ success: true, customersCount: customers.length, campaignId: campaign.id });
    }

    if (toolName === 'schedule_confirmation_flow') {
      const { confirmation_method, target_scope, customerPhone, appointmentId, additional_note, additionalNote, event_type, eventType } = args;
      const userNote = (additional_note || additionalNote || '').trim();
      const finalEventType = (event_type || eventType || 'meeting') === 'visit' ? 'visit' : 'meeting';
      const isPersonal = tenant.businessProfile === 'personal';

      let appointments: any[] = [];

      if (appointmentId) {
        const singleAppt = await prisma.appointment.findFirst({
          where: { id: appointmentId, tenantId: tenant.id }
        });
        if (singleAppt) appointments = [singleAppt];
      } else if (target_scope === 'all_unconfirmed') {
        appointments = await prisma.appointment.findMany({
          where: {
            tenantId: tenant.id,
            startTime: { gte: new Date() },
            status: { in: ['pending', 'unconfirmed', 'confirmed', 'pending_confirmation'] },
            contactLevel: { not: 'CALL' },
            customerName: { not: { startsWith: '📞' } }
          },
          orderBy: { startTime: 'asc' }
        });
      } else if (target_scope === 'tomorrow_appointments' || target_scope === 'tomorrow') {
        const tomorrow = new Date();
        tomorrow.setDate(tomorrow.getDate() + 1);
        const tomorrowEnd = new Date(tomorrow);
        tomorrow.setHours(0,0,0,0);
        tomorrowEnd.setHours(23,59,59,999);

        appointments = await prisma.appointment.findMany({
          where: { 
            tenantId: tenant.id, 
            startTime: { gte: tomorrow, lte: tomorrowEnd },
            status: { notIn: ['cancelled', 'confirmed_by_client'] },
            contactLevel: { not: 'CALL' },
            customerName: { not: { startsWith: '📞' } }
          },
          orderBy: { startTime: 'asc' }
        });
      } else if (customerPhone) {
        const cleanPhone = customerPhone.replace(/[\s\-()]/g, '');
        // Szukamy wyłącznie rzeczywistych spotkań (wykluczamy wewnętrzne zadania oddzwonienia CALL)
        let phoneAppts = await prisma.appointment.findMany({
          where: { 
            tenantId: tenant.id,
            customerPhone: { contains: cleanPhone.slice(-9) },
            startTime: { gte: new Date() },
            contactLevel: { not: 'CALL' },
            customerName: { not: { startsWith: '📞' } },
            status: { notIn: ['cancelled', 'confirmed_by_client'] }
          },
          orderBy: { startTime: 'asc' },
          take: 1
        });

        // Jeśli wszystkie są potwierdzone lub brak niepotwierdzonych, weź najbliższe aktywne spotkanie
        if (phoneAppts.length === 0) {
          phoneAppts = await prisma.appointment.findMany({
            where: { 
              tenantId: tenant.id,
              customerPhone: { contains: cleanPhone.slice(-9) },
              startTime: { gte: new Date() },
              contactLevel: { not: 'CALL' },
              customerName: { not: { startsWith: '📞' } },
              status: { notIn: ['cancelled'] }
            },
            orderBy: { startTime: 'asc' },
            take: 1
          });
        }

        if (phoneAppts.length > 0) {
          appointments = phoneAppts;
        } else {
          // Jeśli brak w kalendarzu, utwórz zadanie bezpośrednie dla podanego numeru
          appointments = [{
            id: 'adhoc_' + Date.now(),
            customerPhone: cleanPhone,
            customerName: 'Klient',
            startTime: new Date(Date.now() + 24 * 3600 * 1000)
          }];
        }
      } else {
        // Domyślnie: jutrzejsze spotkania
        const tomorrow = new Date();
        tomorrow.setDate(tomorrow.getDate() + 1);
        const tomorrowEnd = new Date(tomorrow);
        tomorrow.setHours(0,0,0,0);
        tomorrowEnd.setHours(23,59,59,999);

        appointments = await prisma.appointment.findMany({
          where: { 
            tenantId: tenant.id, 
            startTime: { gte: tomorrow, lte: tomorrowEnd },
            status: { notIn: ['cancelled', 'confirmed_by_client'] },
            contactLevel: { not: 'CALL' },
            customerName: { not: { startsWith: '📞' } }
          }
        });

        // Jeśli na jutro brak spotkań, pobierz najbliższe nadchodzące spotkania
        if (appointments.length === 0) {
          appointments = await prisma.appointment.findMany({
            where: { 
              tenantId: tenant.id, 
              startTime: { gte: new Date() },
              status: { notIn: ['cancelled', 'confirmed_by_client'] },
              contactLevel: { not: 'CALL' },
              customerName: { not: { startsWith: '📞' } }
            },
            orderBy: { startTime: 'asc' },
            take: 3
          });
        }
      }

      let added = 0;
      for (const appt of appointments) {
        if (!appt.customerPhone) continue;

        const isVoice = confirmation_method === 'voice_call' || confirmation_method === 'voice' || confirmation_method === 'voice_interactive';
        const channel = isVoice ? 'voice' : 'sms';

        const timeStr = new Date(appt.startTime).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Warsaw' });
        const dateStr = new Date(appt.startTime).toLocaleDateString('pl-PL', { day: 'numeric', month: 'long', timeZone: 'Europe/Warsaw' });

        const eventWordLocative = finalEventType === 'visit' ? 'zaplanowanej wizycie' : 'zaplanowanym spotkaniu';
        const eventWordAccusative = finalEventType === 'visit' ? 'zaplanowaną wizytę' : 'zaplanowane spotkanie';

        let text = '';
        if (isVoice) {
          text = `Dzwonisz do klienta ${appt.customerName || ''} w imieniu firmy, aby potwierdzić ${eventWordAccusative} w dniu ${dateStr} o godz. ${timeStr}.${userNote ? ' Przekaż ważną informację: ' + userNote + '.' : ''} Zapytaj uprzejmie, czy termin jest aktualny i czy klient potwierdza obecność.`;
        } else {
          text = `Dzień dobry, przypominam o ${eventWordLocative} w dniu ${dateStr} o godz. ${timeStr}.${userNote ? ' Ważne: ' + userNote + '.' : ''} Odpisz TAK, aby potwierdzić obecność, lub ANULUJ, aby zwolnić termin.`;
        }

        // Natychmiastowa zmiana statusu w kalendarzu na 'pending_confirmation' (pomarańczowa obwódka)
        if (appt.id && !String(appt.id).startsWith('adhoc_')) {
          await prisma.appointment.update({
            where: { id: appt.id },
            data: { status: 'pending_confirmation' }
          }).catch(console.error);
        }

        await prisma.outboundQueue.create({
          data: {
            tenantId: tenant.id,
            targetPhone: appt.customerPhone,
            channel: channel,
            payload: {
              appointmentId: appt.id,
              eventType: finalEventType,
              text: text,
              additionalNote: userNote,
              customerName: appt.customerName,
              dateStr,
              timeStr,
              attempts: 0,
              maxAttempts: 3
            },
            status: 'pending',
            scheduledFor: new Date()
          }
        });
        added++;
      }

      // Natychmiastowe przetworzenie zlecenia uruchomionego manualnie przez użytkownika
      import('./jobs/OutboundProcessor').then(m => m.processOutboundQueue(true)).catch(console.error);

      return res.json({
        success: true,
        count: added,
        customersCount: added,
        message: added > 0 
          ? `Zaplanowano ${added} powiadomień potwierdzających spotkania (${confirmation_method === 'voice_call' || confirmation_method === 'voice' ? 'Voice / Telefon' : 'SMS'}).`
          : 'Brak nadchodzących spotkań wymagających potwierdzenia.'
      });
    }

    res.status(400).json({ error: 'Nieznane narzędzie' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Błąd serwera' });
  }
});

// Tenant Settings API
app.get('/api/tenant', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(404).json({ error: 'Brak' });
    const sub = await prisma.subscription.findUnique({ where: { tenantId: tenant.id } });

    // Auto-sync legacy betaNotes if subscription is personal
    if (sub?.planName === 'personal' && tenant.betaNotes?.includes('Osobisty Ekspert')) {
      tenant.betaNotes = '[Pakiet Osobisty]';
      await prisma.tenant.update({
        where: { id: tenant.id },
        data: { betaNotes: '[Pakiet Osobisty]' }
      }).catch(() => {});
    }

    const fullTenant = { ...tenant, subscription: sub };
    if (tenant.name === 'DEMO') {
      return res.json({ ...fullTenant, proactiveMode: tenant.proactiveMode ?? true });
    }
    res.json(fullTenant);
  } catch (err) { res.status(500).json({ error: 'Błąd' }); }
});
app.post('/api/tenant/fcm-token', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(404).json({ error: 'Brak salonu' });
    const token = req.body?.token;
    if (token && typeof token === 'string' && token.trim().length > 10) {
      const cleanToken = token.trim();
      const currentTokens = Array.isArray(tenant.fcmTokens) ? tenant.fcmTokens : [];
      // Usuwamy ten sam token jeśli już był (by wstawić go na koniec jako najświeższy)
      const filtered = currentTokens.filter(t => t && t !== cleanToken);
      const updatedTokens = [...filtered, cleanToken].slice(-5); // Zawsze max 5 najświeższych unikalnych urządzeń

      await prisma.tenant.update({
        where: { id: tenant.id },
        data: {
          fcmTokens: updatedTokens
        }
      });
      console.log(`[FCM] Zaktualizowano tokeny (${updatedTokens.length}) dla tenanta ${tenant.name} (${tenant.id}): ${cleanToken.substring(0, 20)}...`);
    }
    res.json({ success: true });
  } catch (err) {
    console.error('[FCM] Error saving token:', err);
    res.status(500).json({ error: 'Błąd' });
  }
});

app.post('/api/tenant/test-push', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(404).json({ error: 'Brak tenanta' });
    if (!tenant.fcmTokens || tenant.fcmTokens.length === 0) {
      return res.status(400).json({ error: 'Brak zarejestrowanych tokenów FCM' });
    }
    await PushService.sendNotification(
      tenant.fcmTokens,
      'Test powiadomienia EVA 🚀',
      'Pojedyncze markowe powiadomienie aplikacji z przyciskiem Zadzwoń.',
      'https://beautyvoice-bff.web.app/dashboard',
      tenant.phoneNumber || '',
      tenant.id
    );
    res.json({ success: true, tokensCount: tenant.fcmTokens.length });
  } catch (err: any) {
    console.error('[test-push error]', err);
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/tenant', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(404).json({ error: 'Brak salonu' });
    
    let modeToSave = req.body.bookingMode ?? undefined;
    if (req.body.businessProfile && req.body.businessProfile !== 'facility') {
      modeToSave = 'hourly';
    }

    const updated = await prisma.tenant.update({
      where: { id: tenant.id },
      data: { 
        name: req.body.name !== undefined ? req.body.name : undefined,
        businessProfile: req.body.businessProfile, 
        aiVoice: req.body.aiVoice ?? undefined,
        bookingMode: modeToSave,
        botName: req.body.botName !== undefined ? req.body.botName : undefined,
        toneOfVoice: req.body.toneOfVoice ?? undefined,
        proactiveMode: req.body.proactiveMode !== undefined ? Boolean(req.body.proactiveMode) : undefined,
        termsAcceptedAt: req.body.termsAcceptedAt ? new Date(req.body.termsAcceptedAt) : undefined,
        fcmTokens: req.body.fcmToken ? { push: req.body.fcmToken } : undefined,
        reviewLink: req.body.reviewLink ?? undefined,
        reviewLink1: req.body.reviewLink1 ?? undefined,
        reviewLink2: req.body.reviewLink2 ?? undefined,
        contactEmail: req.body.contactEmail !== undefined ? req.body.contactEmail : undefined,
        emailPublicForAi: req.body.emailPublicForAi !== undefined ? req.body.emailPublicForAi : undefined,
        profession: req.body.profession !== undefined ? req.body.profession : undefined,
        bioSummary: req.body.bioSummary !== undefined ? req.body.bioSummary : undefined,
        bufferMinutes: req.body.bufferMinutes !== undefined ? parseInt(req.body.bufferMinutes, 10) : undefined,
        ownerRequirePin: req.body.ownerRequirePin !== undefined ? Boolean(req.body.ownerRequirePin) : undefined,
        pinCode: req.body.pinCode !== undefined ? req.body.pinCode : undefined,
        confidentialPin: req.body.confidentialPin !== undefined ? req.body.confidentialPin : undefined,
        morningBriefingEnabled: req.body.morningBriefingEnabled !== undefined ? Boolean(req.body.morningBriefingEnabled) : undefined,
        morningBriefingHour: req.body.morningBriefingHour !== undefined ? parseInt(req.body.morningBriefingHour, 10) : undefined,
        personalSchedule: req.body.personalSchedule !== undefined ? req.body.personalSchedule : undefined,
        ownerName: req.body.ownerName !== undefined ? req.body.ownerName : undefined,
        ownerGender: req.body.ownerGender !== undefined ? req.body.ownerGender : undefined,
        companyName: req.body.companyName !== undefined ? req.body.companyName : undefined,
        businessCategory: req.body.businessCategory !== undefined ? req.body.businessCategory : undefined,
        assistantRole: req.body.assistantRole !== undefined ? req.body.assistantRole : undefined,
        defaultFormalityLevel: req.body.defaultFormalityLevel !== undefined ? req.body.defaultFormalityLevel : undefined,
        bookingExternalUrl: req.body.bookingExternalUrl !== undefined ? req.body.bookingExternalUrl : undefined,
        serviceAreaDescription: req.body.serviceAreaDescription !== undefined ? req.body.serviceAreaDescription : undefined,
        rejectionSmsTemplate: req.body.rejectionSmsTemplate !== undefined ? req.body.rejectionSmsTemplate : undefined,
        qualificationPrompt: req.body.qualificationPrompt !== undefined ? req.body.qualificationPrompt : undefined,
        leadQuestion1: req.body.leadQuestion1 !== undefined ? req.body.leadQuestion1 : undefined,
        leadQuestion2: req.body.leadQuestion2 !== undefined ? req.body.leadQuestion2 : undefined,
        leadQuestion3: req.body.leadQuestion3 !== undefined ? req.body.leadQuestion3 : undefined,
        assignedPhoneNumber: req.body.assignedPhoneNumber !== undefined 
          ? (req.body.assignedPhoneNumber ? String(req.body.assignedPhoneNumber).trim() : null) 
          : undefined,
        companyLandlinePhone: req.body.companyLandlinePhone !== undefined 
          ? (req.body.companyLandlinePhone ? String(req.body.companyLandlinePhone).trim() : null) 
          : undefined,
        companyLandlineVerified: req.body.companyLandlineVerified !== undefined
          ? Boolean(req.body.companyLandlineVerified)
          : undefined
      }
    });

    // Jeśli użytkownik nie ma jeszcze żadnej subskrypcji, utwórz początkowy pakiet próbny
    if (req.body.businessProfile) {
      const isPersonal = req.body.businessProfile === 'personal';
      const targetPlan = isPersonal ? 'personal_expert' : 'premium';
      
      const sub = await prisma.subscription.findUnique({ where: { tenantId: tenant.id } });
      if (!sub) {
        await prisma.subscription.create({
          data: {
            tenantId: tenant.id,
            planName: targetPlan,
            status: 'trialing',
            minutesIncluded: 300,
            minutesUsed: 0
          }
        });
      }
    }

    // Zawsze uruchamiaj audyt moderacji przy aktualizacji profilu lub wytycznych firmy
    import('./services/ModerationService').then(async mod => {
      mod.moderationService.moderateTenant(tenant.id).catch(console.error);
    }).catch(console.error);

    res.json(updated);
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// Staff API

// Staff API
app.get('/api/staff', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.json([]);
    const staff = await prisma.staffMember.findMany({
      where: { tenantId: tenant.id },
      include: { services: true }
    });
    res.json(staff);
  } catch (err) { res.status(500).json({ error: 'Błąd' }); }
});

app.post('/api/staff', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(400).json({ error: 'Brak salonu' });
    
    const created = await prisma.staffMember.create({
      data: {
        tenantId: tenant.id,
        name: req.body.name,
        role: req.body.role,
        schedule: req.body.schedule || {},
        services: {
          create: (req.body.serviceIds || []).map((sId: string) => ({
            service: { connect: { id: sId } }
          }))
        }
      },
      include: { services: true }
    });
    res.json(created);
  } catch (err) { res.status(500).json({ error: 'Błąd tworzenia pracownika' }); }
});

app.put('/api/staff/:id', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(400).json({ error: 'Brak salonu' });
    
    const item = await prisma.staffMember.findUnique({ where: { id: req.params.id } });
    if (!item || item.tenantId !== tenant.id) return res.status(403).json({ error: 'Odmowa dostępu' });

    await prisma.staffService.deleteMany({ where: { staffId: req.params.id } });
    const updated = await prisma.staffMember.update({
      where: { id: req.params.id },
      data: {
        name: req.body.name,
        role: req.body.role,
        schedule: req.body.schedule || {},
        services: {
          create: (req.body.serviceIds || []).map((sId: string) => ({
            service: { connect: { id: sId } }
          }))
        }
      },
      include: { services: true }
    });
    res.json(updated);
  } catch (err) { res.status(500).json({ error: 'Błąd aktualizacji pracownika' }); }
});

app.delete('/api/staff/:id', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(400).json({ error: 'Brak salonu' });
    const item = await prisma.staffMember.findUnique({ where: { id: req.params.id } });
    if (!item || item.tenantId !== tenant.id) return res.status(403).json({ error: 'Odmowa dostępu' });

    await prisma.staffMember.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Błąd usuwania pracownika' }); }
});


// TimeOff API
app.get('/api/timeoff', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.json([]);
    const to = await prisma.timeOff.findMany({
      where: { tenantId: tenant.id },
      include: { staff: true }
    });
    res.json(to);
  } catch (err) { res.status(500).json({ error: 'Błąd' }); }
});

app.post('/api/timeoff', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(400).json({ error: 'Brak salonu' });
    
    const created = await prisma.timeOff.create({
      data: {
        tenantId: tenant.id,
        staffId: req.body.staffId || null,
        startDate: new Date(req.body.startDate),
        endDate: new Date(req.body.endDate),
        reason: req.body.reason
      },
      include: { staff: true }
    });
    res.json(created);
  } catch (err) { res.status(500).json({ error: 'Błąd dodawania nieobecności' }); }
});

app.delete('/api/timeoff/:id', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(400).json({ error: 'Brak salonu' });
    const item = await prisma.timeOff.findUnique({ where: { id: req.params.id } });
    if (!item || item.tenantId !== tenant.id) return res.status(403).json({ error: 'Odmowa dostępu' });

    await prisma.timeOff.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Błąd usuwania nieobecności' }); }
});


// Appointments API
app.get('/api/appointments', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.json([]);

    // Automatyczna synchronizacja: upewnij się, że wszystkie wpisy z CallLog (nie-właściciel) mają swoje odzwierciedlenie w kalendarzu
    try {
      const unlinkedLogs = await prisma.callLog.findMany({
        where: {
          tenantId: tenant.id,
          callerRole: { not: 'OWNER' }
        }
      });

      if (unlinkedLogs.length > 0) {
        const existingApptLogIds = new Set(
          (await prisma.appointment.findMany({
            where: { tenantId: tenant.id, callLogId: { not: null } },
            select: { callLogId: true }
          })).map(a => a.callLogId)
        );

        let defaultService: any = null;
        for (const log of unlinkedLogs) {
          if (!existingApptLogIds.has(log.id)) {
            if (!defaultService) {
              defaultService = await prisma.service.findFirst({
                where: { tenantId: tenant.id, name: { contains: 'Telefon', mode: 'insensitive' } }
              }) || await prisma.service.findFirst({ where: { tenantId: tenant.id } });

              if (!defaultService) {
                defaultService = await prisma.service.create({
                  data: {
                    tenantId: tenant.id,
                    name: 'Połączenie telefoniczne',
                    price: 0,
                    durationMinutes: 15
                  }
                });
              }
            }

            const apptStartTime = log.createdAt || new Date();
            const apptEndTime = new Date(apptStartTime.getTime() + Math.max(15 * 60000, (log.durationSeconds || 0) * 1000));
            const callerDisplayName = log.callerName 
              ? `📞 ${log.callerName}` 
              : `📞 Połączenie: ${log.callerPhone}`;

            await prisma.appointment.create({
              data: {
                tenantId: tenant.id,
                serviceId: defaultService.id,
                customerName: callerDisplayName,
                customerPhone: log.callerPhone,
                callerPhone: log.callerPhone,
                startTime: apptStartTime,
                endTime: apptEndTime,
                status: 'confirmed',
                contactLevel: 'CALL',
                callDuration: log.durationSeconds,
                callSummary: log.summary,
                actionItems: log.actionItems,
                notes: log.summary,
                isProcessed: log.isProcessed || false,
                callLogId: log.id
              }
            });
          }
        }
      }
    } catch (syncErr) {
      console.error('[GET /api/appointments] Błąd synchronizacji CallLog do kalendarza:', syncErr);
    }

    const apps = await prisma.appointment.findMany({
      where: { tenantId: tenant.id },
      include: { service: true, staff: true }
    });
    res.json(apps);
  } catch (err) { res.status(500).json({ error: 'Błąd' }); }
});

app.post('/api/appointments', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(400).json({ error: 'Brak salonu' });

    let serviceId = req.body.serviceId;
    if (!serviceId) {
      let defaultSvc = await prisma.service.findFirst({ where: { tenantId: tenant.id } });
      if (!defaultSvc) {
        defaultSvc = await prisma.service.create({
          data: {
            tenantId: tenant.id,
            name: 'Spotkanie / Konsultacja',
            price: 0,
            durationMinutes: 45
          }
        });
      }
      serviceId = defaultSvc.id;
    } else {
       const svc = await prisma.service.findUnique({ where: { id: serviceId }});
       if (!svc || svc.tenantId !== tenant.id) return res.status(400).json({ error: 'Usługa nie istnieje' });
    }

    
    let customerId = null;
    if (req.body.customerPhone) {
      let customer = await prisma.customer.findFirst({
        where: { tenantId: tenant.id, phone: req.body.customerPhone }
      });
      if (!customer) {
        customer = await prisma.customer.create({
          data: { tenantId: tenant.id, name: req.body.customerName || '', phone: req.body.customerPhone, tags: [] }
        });
      }
      customerId = customer.id;
      
      const newTags = new Set(customer.tags || []);
      const visitCount = await prisma.appointment.count({
        where: { tenantId: tenant.id, customerId: customer.id, status: 'confirmed' }
      });
      if (visitCount + 1 >= 3) newTags.add('#lojalny');
      if (visitCount + 1 >= 5) newTags.add('#vip');
      
      await prisma.customer.update({
        where: { id: customer.id },
        data: { lastVisitAt: parseWarsawDateTime(req.body.startTime), tags: Array.from(newTags) }
      });
    }

    const created = await prisma.appointment.create({
      data: {
        tenantId: tenant.id,
        serviceId: serviceId,
        staffId: req.body.staffId || null,
        customerId: customerId,
        customerName: req.body.customerName,
        customerPhone: req.body.customerPhone,
        startTime: parseWarsawDateTime(req.body.startTime),
        endTime: parseWarsawDateTime(req.body.endTime),
        status: req.body.status || 'confirmed',
        contactLevel: req.body.contactLevel || 'MEETING'
      }
    });
    res.json(created);
  } catch (err) { res.status(500).json({ error: 'Błąd tworzenia wizyty' }); }
});

app.put('/api/appointments/:id', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(400).json({ error: 'Brak salonu' });
    const item = await prisma.appointment.findUnique({ where: { id: req.params.id } });
    if (!item || item.tenantId !== tenant.id) return res.status(403).json({ error: 'Odmowa dostępu' });

    const newIsProcessed = req.body.isProcessed !== undefined ? Boolean(req.body.isProcessed) : item.isProcessed;

    const updated = await prisma.appointment.update({
      where: { id: req.params.id },
      data: {
        serviceId: req.body.serviceId !== undefined ? req.body.serviceId : item.serviceId,
        staffId: req.body.staffId !== undefined ? req.body.staffId : item.staffId,
        customerName: req.body.customerName !== undefined ? req.body.customerName : item.customerName,
        customerPhone: req.body.customerPhone !== undefined ? req.body.customerPhone : item.customerPhone,
        startTime: req.body.startTime ? parseWarsawDateTime(req.body.startTime) : item.startTime,
        endTime: req.body.endTime ? parseWarsawDateTime(req.body.endTime) : item.endTime,
        status: req.body.status !== undefined ? req.body.status : (newIsProcessed ? 'completed' : item.status),
        contactLevel: req.body.contactLevel !== undefined ? req.body.contactLevel : item.contactLevel,
        isProcessed: newIsProcessed,
        notes: req.body.notes !== undefined ? req.body.notes : item.notes,
        callSummary: req.body.callSummary !== undefined ? req.body.callSummary : item.callSummary,
        actionItems: req.body.actionItems !== undefined ? req.body.actionItems : item.actionItems
      },
      include: { service: true, staff: true }
    });

    // Synchronizuj status z powiązanym CallLog jeśli istnieje
    if (item.callLogId && req.body.isProcessed !== undefined) {
      await prisma.callLog.updateMany({
        where: { id: item.callLogId, tenantId: tenant.id },
        data: { isProcessed: newIsProcessed }
      });
      console.log(`🔄 [PUT /api/appointments/:id] Zsynchronizowano CallLog (${item.callLogId}) ze statusem isProcessed=${newIsProcessed}`);
    }

    res.json(updated);
  } catch (err) { res.status(500).json({ error: 'Błąd edycji wizyty' }); }
});

app.delete('/api/appointments/:id', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(400).json({ error: 'Brak salonu' });
    const item = await prisma.appointment.findUnique({ where: { id: req.params.id } });
    if (!item || item.tenantId !== tenant.id) return res.status(403).json({ error: 'Odmowa dostępu' });

    await prisma.appointment.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Błąd usuwania wizyty' }); }
});


// Services API
app.get('/api/services', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.json([]);
    const services = await prisma.service.findMany({ where: { tenantId: tenant.id } });
    res.json(services);
  } catch (err) { res.status(500).json({ error: 'Błąd' }); }
});

app.post('/api/services', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(400).json({ error: 'No tenant' });
    
    const created = await prisma.service.create({
      data: {
        tenantId: tenant.id,
        name: req.body.name,
        price: Number(req.body.price),
        durationMinutes: Number(req.body.durationMinutes),
        description: req.body.description || ''
      }
    });
    res.json(created);
  } catch (err) { res.status(500).json({ error: 'Błąd tworzenia' }); }
});

app.put('/api/services/:id', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(400).json({ error: 'No tenant' });
    const item = await prisma.service.findUnique({ where: { id: req.params.id } });
    if (!item || item.tenantId !== tenant.id) return res.status(403).json({ error: 'Odmowa dostępu' });

    const updated = await prisma.service.update({
      where: { id: req.params.id },
      data: {
        name: req.body.name,
        price: Number(req.body.price),
        durationMinutes: Number(req.body.durationMinutes),
        description: req.body.description || ''
      }
    });
    res.json(updated);
  } catch (err) { res.status(500).json({ error: 'Błąd edycji' }); }
});

app.delete('/api/services/:id', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(400).json({ error: 'No tenant' });
    const item = await prisma.service.findUnique({ where: { id: req.params.id } });
    if (!item || item.tenantId !== tenant.id) return res.status(403).json({ error: 'Odmowa dostępu' });

    await prisma.service.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Błąd usuwania' }); }
});



// CRM Customers API
app.get('/api/customers', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.json([]);
    const customers = await prisma.customer.findMany({ 
      where: { tenantId: tenant.id },
      orderBy: { lastVisitAt: 'desc' }
    });
    res.json(customers);
  } catch (err) { res.status(500).json({ error: 'Błąd' }); }
});

app.post('/api/customers', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(400).json({ error: 'Brak' });
    const created = await prisma.customer.create({
      data: {
        tenantId: tenant.id,
        name: req.body.name,
        phone: req.body.phone,
        tags: req.body.tags || [],
        notes: req.body.notes || '',
        formalityLevel: req.body.formalityLevel || 'default'
      }
    });
    res.json(created);
  } catch (err) { res.status(500).json({ error: 'Błąd' }); }
});

app.put('/api/customers/:id', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(400).json({ error: 'Brak' });
    const item = await prisma.customer.findUnique({ where: { id: req.params.id } });
    if (!item || item.tenantId !== tenant.id) return res.status(403).json({ error: 'Odmowa' });
    
    const updated = await prisma.customer.update({
      where: { id: req.params.id },
      data: {
        name: req.body.name !== undefined ? req.body.name : item.name,
        phone: req.body.phone !== undefined ? req.body.phone : item.phone,
        tags: req.body.tags !== undefined ? req.body.tags : item.tags,
        notes: req.body.notes !== undefined ? req.body.notes : item.notes,
        formalityLevel: req.body.formalityLevel !== undefined ? req.body.formalityLevel : undefined
      }
    });
    res.json(updated);
  } catch (err) { res.status(500).json({ error: 'Błąd' }); }
});

app.get('/api/customers/search', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(401).json({ error: 'Brak autoryzacji' });

    const rawPhone = String(req.query.phone || '').replace(/[\s\-\+]/g, '');
    const last9 = rawPhone.length >= 9 ? rawPhone.slice(-9) : rawPhone;

    if (!last9) return res.json({ customer: null, recentCalls: [], callLogs: [], appointments: [] });

    const [customer, callLogs, appointments] = await Promise.all([
      prisma.customer.findFirst({
        where: {
          tenantId: tenant.id,
          phone: { contains: last9 }
        }
      }),
      prisma.callLog.findMany({
        where: {
          tenantId: tenant.id,
          callerPhone: { contains: last9 }
        },
        orderBy: { createdAt: 'desc' },
        take: 5
      }),
      prisma.appointment.findMany({
        where: {
          tenantId: tenant.id,
          customerPhone: { contains: last9 }
        },
        include: { service: true },
        orderBy: { startTime: 'desc' },
        take: 5
      })
    ]);

    return res.json({
      customer,
      recentCalls: callLogs,
      callLogs,
      appointments
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/customers/:id/history', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(401).json({ error: 'Brak autoryzacji' });
    const customer = await prisma.customer.findUnique({ where: { id: req.params.id } });
    if (!customer || customer.tenantId !== tenant.id) return res.status(404).json({ error: 'Nie znaleziono klienta' });

    const rawDigits = customer.phone.replace(/[\s\-\+]/g, '');
    const last9 = rawDigits.length >= 9 ? rawDigits.slice(-9) : rawDigits;

    const [appointments, callLogs] = await Promise.all([
      prisma.appointment.findMany({
        where: {
          tenantId: tenant.id,
          OR: [
            { customerId: customer.id },
            { customerPhone: { contains: last9 } }
          ]
        },
        include: { service: true },
        orderBy: { startTime: 'desc' },
        take: 10
      }),
      prisma.callLog.findMany({
        where: {
          tenantId: tenant.id,
          callerPhone: { contains: last9 }
        },
        orderBy: { createdAt: 'desc' },
        take: 10
      })
    ]);

    res.json({
      customer,
      appointments,
      callLogs
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Błąd pobierania historii klienta' });
  }
});

app.delete('/api/customers/:id', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(400).json({ error: 'Brak' });
    const item = await prisma.customer.findUnique({ where: { id: req.params.id } });
    if (!item || item.tenantId !== tenant.id) return res.status(403).json({ error: 'Odmowa' });
    await prisma.customer.delete({ where: { id: req.params.id } });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Błąd' }); }
});


// FAQ API
app.get('/api/faq', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.json([]);
    const faqs = await prisma.faqEntry.findMany({ 
      where: { tenantId: tenant.id },
      orderBy: { id: 'desc' }
    });
    res.json(faqs);
  } catch (err) { res.status(500).json({ error: 'Błąd' }); }
});

app.post('/api/faq', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(400).json({ error: 'No tenant' });
    
    // Limit 150 Q&A dla osobisty i standard, nielimitowany dla premium
    const sub = await prisma.subscription.findUnique({ where: { tenantId: tenant.id } });
    const isPremium = sub?.planName?.toLowerCase() === 'premium';
    const maxFaqLimit = isPremium ? 10000 : 150;

    const currentCount = await prisma.faqEntry.count({ where: { tenantId: tenant.id } });
    if (currentCount >= maxFaqLimit) {
      return res.status(400).json({ 
        error: `Osiągnięto limit ${maxFaqLimit} pytań i odpowiedzi (Q&A) dla Twojego pakietu. Aby dodać więcej, usuń zbędne wpisy lub przejdź na pakiet Premium.` 
      });
    }

    const created = await prisma.faqEntry.create({
      data: {
        tenantId: tenant.id,
        question: req.body.question,
        answer: req.body.answer,
        category: req.body.category || 'permanent',
        isConfidential: Boolean(req.body.isConfidential)
      }
    });

    // Automatyczny audyt moderacji AI po dodaniu pytania
    import('./services/ModerationService').then(mod => {
      mod.moderationService.moderateTenant(tenant.id).catch(console.error);
    }).catch(console.error);

    res.json(created);
  } catch (err) { res.status(500).json({ error: 'Błąd zapisu' }); }
});

app.put('/api/faq/:id', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(400).json({ error: 'No tenant' });
    const item = await prisma.faqEntry.findUnique({ where: { id: req.params.id } });
    if (!item || item.tenantId !== tenant.id) return res.status(403).json({ error: 'Odmowa dostępu' });
    
    const updated = await prisma.faqEntry.update({
      where: { id: req.params.id },
      data: {
        question: req.body.question,
        answer: req.body.answer,
        category: req.body.category !== undefined ? req.body.category : undefined,
        isConfidential: req.body.isConfidential !== undefined ? Boolean(req.body.isConfidential) : undefined
      }
    });

    // Automatyczny audyt moderacji AI po edycji pytania
    import('./services/ModerationService').then(mod => {
      mod.moderationService.moderateTenant(tenant.id).catch(console.error);
    }).catch(console.error);

    res.json(updated);
  } catch (err) { res.status(500).json({ error: 'Błąd edycji' }); }
});

// Endpoint masowego usuwania całego bloku FAQ ('current' lub 'permanent')
app.delete('/api/faq/block/:category', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(400).json({ error: 'No tenant' });
    const { category } = req.params;

    let deleteFilter: any = { tenantId: tenant.id };
    if (category === 'permanent') {
      deleteFilter = {
        tenantId: tenant.id,
        OR: [{ category: 'permanent' }, { category: null }]
      };
    } else {
      deleteFilter = {
        tenantId: tenant.id,
        category: category
      };
    }

    const result = await prisma.faqEntry.deleteMany({ where: deleteFilter });

    import('./services/ModerationService').then(mod => {
      mod.moderationService.moderateTenant(tenant.id).catch(console.error);
    }).catch(console.error);

    res.json({ success: true, count: result.count });
  } catch (err) {
    console.error('[FAQ API] Błąd usuwania bloku FAQ:', err);
    res.status(500).json({ error: 'Błąd usuwania bloku FAQ' });
  }
});

app.delete('/api/faq/:id', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(400).json({ error: 'No tenant' });
    const item = await prisma.faqEntry.findUnique({ where: { id: req.params.id } });
    if (!item || item.tenantId !== tenant.id) return res.status(403).json({ error: 'Odmowa dostępu' });

    await prisma.faqEntry.delete({ where: { id: req.params.id } });

    // Ponowny audyt moderacji po usunięciu pytania
    import('./services/ModerationService').then(mod => {
      mod.moderationService.moderateTenant(tenant.id).catch(console.error);
    }).catch(console.error);

    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Błąd usuwania' }); }
});



// --- API dla Autoryzacji i Subskrypcji ---

app.post('/api/tenants/init', async (req, res) => {
  // Ten endpoint wywoła się z frontendu zaraz po rejestracji przez Supabase Auth.
  const { tenantId, name, phoneNumber } = req.body;
  if (!tenantId) return res.status(400).json({ error: 'Brak tenantId z Supabase' });

  try {
    const existing = await prisma.tenant.findUnique({ where: { id: tenantId } });
    if (existing) return res.json(existing);

    const tenant = await prisma.tenant.create({
      data: {
        id: tenantId, // Używamy ID z Supabase
        name: name || 'Nowy Salon',
        phoneNumber: phoneNumber || 'Brak',
        subscription: {
          create: {
            planName: 'starter',
            minutesIncluded: 100,
            minutesUsed: 0,
            status: 'trialing'
          }
        }
      }
    });
    res.json(tenant);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

import { stripeController, getOrCreatePlatformConfig, PLAN_CATALOG, TOPUP_CATALOG } from './controllers/StripeController';

app.post('/api/stripe/create-checkout-session', (req, res) => stripeController.createCheckoutSession(req, res));
app.post('/api/stripe/portal', (req, res) => stripeController.createPortalSession(req, res));
app.post('/api/stripe/webhook', (req, res) => stripeController.webhook(req, res));

app.get('/api/platform-config', async (_req, res) => {
  try {
    const config = await getOrCreatePlatformConfig();
    const stripeConfigured = Boolean(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_SECRET_KEY !== 'sk_test_mock');
    res.json({
      ...config,
      stripeConfigured,
      plans: PLAN_CATALOG,
      topups: TOPUP_CATALOG
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Endpoint na potrzeby deweloperskie / mockowania płatności (Faza 8)
app.post('/api/stripe/bypass', adminAuthMiddleware, async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(400).json({ error: 'Brak salonu w bazie' });

    const planName = (req.body?.planName || 'premium').toLowerCase();
    const minutesIncluded = planName === 'standard' ? 100 : 300;

    const sub = await prisma.subscription.upsert({
      where: { tenantId: tenant.id },
      create: {
        tenantId: tenant.id,
        planName,
        status: 'active',
        minutesIncluded,
        minutesUsed: 0
      },
      update: {
        planName,
        status: 'active',
        minutesIncluded
      }
    });
    res.json({ success: true, subscription: sub });
  } catch (err: any) {
    console.error('Bypass error:', err);
    res.status(500).json({ error: 'Błąd aktywacji subskrypcji: ' + err.message });
  }
});

app.post('/api/knowledge/extract', async (req, res) => {
  let { rawText, fileData, mimeType, tenantId } = req.body;
  
  if (!rawText && !fileData) {
    return res.status(400).json({ error: 'Należy dostarczyć tekst (rawText) lub plik (fileData)' });
  }

  try {
    if (!tenantId || tenantId === '00000000-0000-0000-0000-000000000000') {
      const defaultTenant = await prisma.tenant.findFirst();
      if (!defaultTenant) {
        return res.status(400).json({ error: 'Brak jakiegokolwiek salonu w bazie. Uruchom seed.' });
      }
      tenantId = defaultTenant.id;
    }

    const subscription = await prisma.subscription.findUnique({
      where: { tenantId }
    });

    // Zwiększamy licznik użyć AI (zawsze)
    if (subscription) {
      await prisma.subscription.update({
        where: { tenantId },
        data: { aiGenerationsUsed: { increment: 1 } }
      });
    }

    const result = await knowledgeService.generateStructuredKnowledge(rawText, fileData, mimeType);
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/knowledge/save', async (req, res) => {
  let { services, faq } = req.body;
  
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(400).json({ error: 'Brak jakiegokolwiek salonu w bazie. Uruchom seed.' });
    const tenantId = tenant.id;

    // Remove old knowledge before saving new one (to prevent duplicates when clicking "Zapisz" again)
    // We no longer delete services or FAQ here to prevent wiping manually entered data.
      // If the user clicks "Zapisz" multiple times, they might get duplicates, but that's better than deleting manual data.

    const transactions: any[] = [];
    
    // Zapisujemy usługi
    if (services && services.length > 0) {
      const servicesData = services.map((s: any) => ({
        tenantId,
        name: s.name,
        price: parseFloat(s.price) || 0,
        durationMinutes: parseInt(s.durationMinutes) || 30,
        description: s.description || ''
      }));
      transactions.push(prisma.service.createMany({ data: servicesData }));
    }

    // Zapisujemy FAQ z uwzględnieniem limitu Q&A
    if (faq && faq.length > 0) {
      const sub = await prisma.subscription.findUnique({ where: { tenantId } });
      const plan = (sub?.planName || '').toLowerCase();
      const isPremium = plan === 'premium' || plan === 'beta_pilot' || plan === 'pilot' || plan === 'personal_expert';
      const maxFaqLimit = isPremium ? 10000 : 500;

      const currentCount = await prisma.faqEntry.count({ where: { tenantId } });
      const availableSlots = Math.max(0, maxFaqLimit - currentCount);

      if (availableSlots <= 0) {
        return res.status(400).json({ 
          error: `Osiągnięto limit ${maxFaqLimit} pytań i odpowiedzi (Q&A). Usuń zbędne wpisy lub przejdź na pakiet Premium.` 
        });
      }

      const faqToSave = faq.slice(0, availableSlots);
      const faqData = faqToSave.map((f: any) => ({
        tenantId,
        question: f.question,
        answer: f.answer,
        category: f.category || req.body.targetCategory || 'permanent',
        isConfidential: Boolean(f.isConfidential)
      }));
      transactions.push(prisma.faqEntry.createMany({ data: faqData }));
    }

    if (transactions.length > 0) {
      await prisma.$transaction(transactions);

      // Automatyczny audyt moderacji AI po masowym imporcie bazy wiedzy
      import('./services/ModerationService').then(mod => {
        mod.moderationService.moderateTenant(tenantId).catch(console.error);
      }).catch(console.error);
    }
    
    res.json({ success: true, message: 'Dane zapisane pomyślnie' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Endpoint kontrolny health check (wymagany np. przez Google Cloud Run)
app.get('/health', (req, res) => {
  res.status(200).send('OK');
});


// --- AUTH ENDPOINTS ---
app.post('/api/auth/register', async (req, res) => {
  try {
    const { name, phoneNumber, pinCode } = req.body;
    if (!name || !phoneNumber || !pinCode) {
      return res.status(400).json({ error: 'Brakujące dane (nazwa, telefon, PIN)' });
    }
    const existing = await prisma.tenant.findUnique({ where: { phoneNumber } });
    if (existing) {
      return res.status(400).json({ error: 'Konto dla tego numeru telefonu już istnieje.' });
    }
    const tenant = await prisma.tenant.create({
      data: { 
        name, 
        phoneNumber, 
        pinCode,
        subscription: {
          create: {
            planName: 'starter',
            minutesIncluded: 100,
            minutesUsed: 0,
            status: 'trialing'
          }
        }
      }
    });
    res.json({ tenantId: tenant.id, phoneNumber: tenant.phoneNumber, name: tenant.name, message: 'Zarejestrowano pomyślnie' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Błąd podczas rejestracji' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { phoneNumber, pinCode } = req.body;
    if (!phoneNumber || !pinCode) {
      return res.status(400).json({ error: 'Podaj numer telefonu i 4-cyfrowy kod PIN.' });
    }
    const clean = String(phoneNumber).replace(/[\s\-()]/g, '');
    const variants = [phoneNumber, clean];
    if (!clean.startsWith('+')) variants.push('+' + clean);
    if (clean.startsWith('+48')) variants.push(clean.replace('+48', ''));
    else if (!clean.startsWith('+')) variants.push('+48' + clean);

    const tenant = await prisma.tenant.findFirst({
      where: { phoneNumber: { in: variants } }
    });
    if (!tenant) {
      return res.status(404).json({ error: 'Nie znaleziono konta dla podanego numeru telefonu.' });
    }
    if (tenant.pinCode !== String(pinCode).trim()) {
      return res.status(401).json({ error: 'Podany kod PIN jest nieprawidłowy.' });
    }
    res.json({ tenantId: tenant.id, phoneNumber: tenant.phoneNumber, name: tenant.name, message: 'Zalogowano pomyślnie' });
  } catch (err) {
    console.error('[auth/login error]', err);
    res.status(500).json({ error: 'Wystąpił błąd serwera podczas logowania. Spróbuj ponownie za chwilę.' });
  }
});

// --- RESET KODU PIN PRZEZ SMS ---
const pinResetStore = new Map<string, { code: string; expiresAt: number; tenantId: string }>();

app.post('/api/auth/forgot-pin/send-otp', async (req, res) => {
  try {
    const { phoneNumber } = req.body;
    if (!phoneNumber) {
      return res.status(400).json({ error: 'Podaj numer telefonu' });
    }
    const clean = phoneNumber.replace(/[\s\-()]/g, '');
    const variants = [phoneNumber, clean];
    if (!clean.startsWith('+')) variants.push('+' + clean);
    if (clean.startsWith('+48')) variants.push(clean.replace('+48', ''));
    else if (!clean.startsWith('+')) variants.push('+48' + clean);

    const tenant = await prisma.tenant.findFirst({
      where: { phoneNumber: { in: variants } }
    });
    if (!tenant) {
      return res.status(404).json({ error: 'Nie znaleziono konta dla podanego numeru telefonu.' });
    }

    // Rate Limiting ochrona przed spamem SMS
    const { RateLimiterService } = await import('./services/security/RateLimiterService');
    const clientIp = ((req.headers['x-forwarded-for'] as string)?.split(',')[0] || req.ip || req.socket.remoteAddress || '').trim();
    const rateCheck = RateLimiterService.checkSmsLimit(tenant.phoneNumber, clientIp);
    if (!rateCheck.allowed) {
      return res.status(429).json({ error: rateCheck.reason });
    }

    const code = Math.floor(100000 + Math.random() * 900000).toString();
    pinResetStore.set(tenant.id, {
      code,
      expiresAt: Date.now() + 10 * 60 * 1000,
      tenantId: tenant.id
    });

    console.log(`🔑 [PIN Reset] Wygenerowano kod dla ${tenant.name} (${tenant.phoneNumber}): ${code}`);
    await SMSService.sendSMS(
      tenant.phoneNumber,
      `Twój kod do zresetowania PIN w BeautyVoice to: ${code}. Kod jest ważny 10 minut.`
    );
    RateLimiterService.recordSmsSent(tenant.phoneNumber, clientIp);

    res.json({ success: true, message: 'Kod weryfikacyjny został wysłany SMS-em.' });
  } catch (err: any) {
    console.error('Error sending reset OTP:', err);
    res.status(500).json({ error: 'Błąd podczas wysyłania kodu SMS: ' + err.message });
  }
});

app.post('/api/auth/forgot-pin/verify-otp', async (req, res) => {
  try {
    const { phoneNumber, code, newPin } = req.body;
    if (!phoneNumber || !code || !newPin) {
      return res.status(400).json({ error: 'Wymagany numer telefonu, kod SMS oraz nowy PIN.' });
    }
    if (newPin.length < 4) {
      return res.status(400).json({ error: 'Kod PIN musi mieć co najmniej 4 cyfry.' });
    }
    const clean = phoneNumber.replace(/[\s\-()]/g, '');
    const variants = [phoneNumber, clean];
    if (!clean.startsWith('+')) variants.push('+' + clean);
    if (clean.startsWith('+48')) variants.push(clean.replace('+48', ''));
    else if (!clean.startsWith('+')) variants.push('+48' + clean);

    const tenant = await prisma.tenant.findFirst({
      where: { phoneNumber: { in: variants } }
    });
    if (!tenant) {
      return res.status(404).json({ error: 'Nie znaleziono konta.' });
    }

    const session = pinResetStore.get(tenant.id);
    if (!session || session.code !== code.trim()) {
      return res.status(400).json({ error: 'Nieprawidłowy kod weryfikacyjny SMS.' });
    }
    if (Date.now() > session.expiresAt) {
      pinResetStore.delete(tenant.id);
      return res.status(400).json({ error: 'Kod weryfikacyjny wygasł. Poproś o nowy kod.' });
    }

    await prisma.tenant.update({
      where: { id: tenant.id },
      data: { pinCode: newPin }
    });
    pinResetStore.delete(tenant.id);

    console.log(`✅ [PIN Reset] Pomyślnie zmieniono PIN dla tenanta ${tenant.name}`);
    res.json({ success: true, tenantId: tenant.id, message: 'Kod PIN został pomyślnie zaktualizowany.' });
  } catch (err: any) {
    console.error('Error verifying reset OTP:', err);
    res.status(500).json({ error: 'Błąd podczas zmiany PIN: ' + err.message });
  }
});

app.post('/api/tenant/wipe', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(404).json({ error: 'Brak tenanta' });

    // Weryfikacja PINu salonu lub potwierdzenia przed usunięciem (RODO)
    const { pinCode, confirmText } = req.body;
    if (tenant.pinCode) {
      if (!pinCode || String(pinCode).trim() !== tenant.pinCode) {
        return res.status(403).json({ error: 'Nieprawidłowy kod PIN. Wprowadź poprawny kod PIN, aby potwierdzić usunięcie konta.' });
      }
    } else {
      if (confirmText !== 'USUŃ' && req.body.confirm !== true) {
        return res.status(400).json({ error: 'Wymagane potwierdzenie wpisaniem słowa USUŃ.' });
      }
    }

    await prisma.tenant.delete({ where: { id: tenant.id } });
    res.json({ success: true, message: 'Dane usunięto bezpowrotnie zgodnie z art. 17 RODO.' });
  } catch (err: any) {
    console.error('[Tenant Wipe Error]', err);
    res.status(500).json({ error: err.message || 'Błąd podczas kasowania danych' });
  }
});

// --- SUBSCRIPTION ENDPOINTS ---
app.get('/api/subscription', async (req, res) => {
    try {
      const tenant = await getContextTenant(req);
      if (!tenant) return res.json({ status: 'none' });
      const sub = await prisma.subscription.findUnique({ where: { tenantId: tenant.id } });
      res.json(sub || { status: 'none' });
    } catch (err: any) { res.status(500).json({ error: err.message }); }
});

app.post('/api/subscription/pause', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(404).json({ error: 'Brak tenanta' });
    const pausedUntil = new Date();
    pausedUntil.setDate(pausedUntil.getDate() + 30);
    const sub = await prisma.subscription.update({
      where: { tenantId: tenant.id },
      data: { status: 'paused', pausedAt: new Date(), pausedUntil }
    });
    res.json(sub);
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

app.post('/api/subscription/resume', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(404).json({ error: 'Brak tenanta' });
    const sub = await prisma.subscription.update({
      where: { tenantId: tenant.id },
      data: { status: 'active', pausedAt: null, pausedUntil: null }
    });
    res.json(sub);
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

app.post('/api/subscription/cancel', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(404).json({ error: 'Brak tenanta' });
    const sub = await prisma.subscription.update({
      where: { tenantId: tenant.id },
      data: { status: 'canceled', canceledAt: new Date() }
    });
    res.json(sub);
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

app.post('/api/subscription/change-plan', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(404).json({ error: 'Nie znaleziono konta' });

    const targetPlan = req.body.targetPlan || req.body.planName;
    const sub = await prisma.subscription.findUnique({ where: { tenantId: tenant.id } });

    let newPlanName = targetPlan;
    if (!newPlanName) {
      if (sub?.planName === 'standard') newPlanName = 'premium';
      else if (sub?.planName === 'premium') newPlanName = 'personal_expert';
      else if (sub?.planName === 'personal_expert') newPlanName = 'personal';
      else newPlanName = 'standard';
    }

    let newMinutesIncluded = 100;
    if (newPlanName === 'premium' || newPlanName === 'personal_expert' || newPlanName === 'personal_pro') {
      newMinutesIncluded = 300;
    } else {
      newMinutesIncluded = 100;
    }

    const isTargetPersonal = newPlanName === 'personal' || newPlanName === 'personal_expert' || newPlanName === 'personal_pro';

    // Sprawdzamy, czy użytkownik ma aktywny darmowy okres od SuperAdmina / Pilotażu Beta
    const now = new Date();
    const hasActiveFreePeriod = Boolean(
      sub?.isLifetimeFree ||
      sub?.status === 'trialing' ||
      (sub?.currentPeriodEnd && new Date(sub.currentPeriodEnd) > now && !sub?.stripeSubscriptionId) ||
      (tenant.betaStatus === 'approved' && sub?.status !== 'expired' && !sub?.stripeSubscriptionId)
    );
    const stripeConfigured = Boolean(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_SECRET_KEY !== 'sk_test_mock');

    if (stripeConfigured && !hasActiveFreePeriod) {
      return res.json({
        requiresCheckout: true,
        targetPlan: newPlanName,
        tenantId: tenant.id
      });
    }

    const updatedSub = await prisma.subscription.upsert({
      where: { tenantId: tenant.id },
      create: {
        tenantId: tenant.id,
        planName: newPlanName,
        minutesIncluded: newMinutesIncluded,
        status: 'active'
      },
      update: {
        planName: newPlanName,
        minutesIncluded: newMinutesIncluded,
        status: sub?.status === 'trialing' ? 'trialing' : 'active'
      }
    });

    const tenantUpdateData: any = {};
    if (isTargetPersonal && tenant.businessProfile !== 'personal') {
      tenantUpdateData.businessProfile = 'personal';
      tenantUpdateData.name = tenant.ownerName || tenant.name;
    } else if (!isTargetPersonal && tenant.businessProfile === 'personal') {
      tenantUpdateData.businessProfile = 'solo';
      tenantUpdateData.name = tenant.companyName || tenant.name;
    }

    if (newPlanName === 'personal') {
      tenantUpdateData.betaNotes = '[Pakiet Osobisty]';
    } else if (newPlanName === 'personal_expert') {
      tenantUpdateData.betaNotes = '[Pakiet Osobisty Ekspert]';
    } else if (newPlanName === 'standard') {
      tenantUpdateData.betaNotes = '[Pakiet Standard B2B]';
    } else if (newPlanName === 'premium') {
      tenantUpdateData.betaNotes = '[Pakiet Premium B2B]';
    }

    if (Object.keys(tenantUpdateData).length > 0) {
      await prisma.tenant.update({
        where: { id: tenant.id },
        data: tenantUpdateData
      });
    }

    res.json({
      ...updatedSub,
      tenantId: tenant.id
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tenant/provision-number', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(404).json({ error: 'Nie znaleziono konta' });

    if (tenant.assignedPhoneNumber) {
      return res.json({ success: true, number: tenant.assignedPhoneNumber });
    }

    return res.status(400).json({ 
      error: 'Wirtualny numer telefonu nie został jeszcze przydzielony. Zgłoś wniosek pilotażowy w zakładce Subskrypcja, a administrator skonfiguruje numer dla Twojej firmy.' 
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

export { app };

app.post("/api/twilio-incoming", async (req, res) => {
  const host = req.headers.host;
  let callerPhone = req.body.From || 'unknown';
  let calledNumber = req.body.To || 'unknown';
  
  if (callerPhone.includes('sip:')) {
    const match = callerPhone.match(/sip:(.+)@/);
    if (match && match[1]) callerPhone = match[1];
    else callerPhone = 'unknown';
  }
  if (calledNumber.includes('sip:')) {
    const match = calledNumber.match(/sip:(.+)@/);
    if (match && match[1]) calledNumber = match[1];
    else calledNumber = 'unknown';
  }

  // 🔑 Automatyczna weryfikacja Outgoing Caller ID w Twilio (np. dla numeru EVA DEMO +48343433088)
  const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
  const pendingVerification = await prisma.outboundQueue.findFirst({
    where: {
      channel: 'verification',
      status: { in: ['pending', 'processing'] },
      scheduledFor: { gte: fiveMinutesAgo }
    },
    orderBy: { scheduledFor: 'desc' }
  });

  if (pendingVerification) {
    const payload = pendingVerification.payload as any;
    const code = payload?.code;
    console.log(`🔑 [Twilio Validation] Wykryto połączenie weryfikacyjne dla numeru ${pendingVerification.targetPhone}. Odsyłam kod DTMF: ${code}`);
    await prisma.outboundQueue.update({
      where: { id: pendingVerification.id },
      data: { status: 'done', processedAt: new Date() }
    });

    res.type("text/xml");
    return res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="4"/><Play digits="${code}#"/><Pause length="4"/><Hangup/></Response>`);
  }

  // Weryfikacja czy salon docelowy nie jest zawieszony lub zapauzowany
  let normalizedDialed = calledNumber;
  if (normalizedDialed !== 'unknown' && !normalizedDialed.startsWith('+')) {
    normalizedDialed = '+' + normalizedDialed;
  }

  // 🔀 Opcjonalne przekierowanie deweloperskie (Dev Proxy)
  // Pozwala na bezpieczne testowanie na numerze deweloperskim bez dotykania konfiguracji Zadarma dla salonów produkcyjnych
  const devForwardUrl = process.env.DEV_FORWARD_URL;
  const devTestNumber = process.env.DEV_TEST_PHONE_NUMBER;
  if (devForwardUrl && devTestNumber && (normalizedDialed === devTestNumber || calledNumber === devTestNumber)) {
    console.log(`🔀 [Dev Proxy] Przekierowanie połączenia testowego (${normalizedDialed}) na serwer dev: ${devForwardUrl}`);
    const cleanHost = devForwardUrl.replace(/^https?:\/\//, '').replace(/\/$/, '');
    res.type("text/xml");
    return res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="wss://${cleanHost}/api/twilio-voice"><Parameter name="callerPhone" value="${callerPhone}" /><Parameter name="dialedNumber" value="${calledNumber}" /></Stream></Connect><Hangup/></Response>`);
  }
  
  let tenant = await prisma.tenant.findFirst({
    where: { OR: [{ assignedPhoneNumber: normalizedDialed }, { phoneNumber: normalizedDialed }] },
    include: { subscription: true }
  });

  // Bezpieczny fallback: jeśli numer nie jest bezpośrednio powiązany z żadnym salonem, kieruj do DEMO
  if (!tenant) {
    tenant = await prisma.tenant.findFirst({
      where: { name: 'DEMO' },
      include: { subscription: true }
    });
  }

  res.type("text/xml");

  // 0. Sprawdzenie czy połączenie nie pochodzi od handlowca dołączającego do Copilota w trybie Konferencji
  const pendingCopilot = copilotEngineService.getPendingConferenceSession(callerPhone, tenant?.id);
  if (pendingCopilot) {
    console.log(`🎧 [Twilio Incoming] Wykryto połączenie konferencyjne Copilota od właściciela ${callerPhone} dla sesji ${pendingCopilot.sessionId}`);
    pendingCopilot.callSid = req.body.CallSid;
    return res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Start><Stream url="wss://${host}/api/copilot-voice" track="both_tracks"><Parameter name="copilotSessionId" value="${pendingCopilot.sessionId}" /><Parameter name="tenantId" value="${pendingCopilot.tenantId}" /><Parameter name="customerPhone" value="${pendingCopilot.customerPhone}" /><Parameter name="isConference" value="true" /></Stream></Start><Pause length="3600"/></Response>`);
  }

  if (!tenant) {
    console.log(`⚠️ [Twilio Incoming] Odrzucono połączenie od ${callerPhone} do ${calledNumber}: Numer nie jest przypisany do żadnego aktywnego salonu.`);
    return res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Say language="pl-PL">Wybrany numer nie jest obecnie przypisany do żadnego aktywnego salonu. Prosimy sprawdzić poprawność numeru.</Say><Hangup/></Response>`);
  }

  if (tenant.isSuspended || (tenant.subscription && (tenant.subscription.status === 'paused' || tenant.subscription.status === 'canceled' || tenant.subscription.status === 'expired'))) {
    console.log(`🚫 [Twilio Incoming] Odrzucono połączenie od ${callerPhone} do ${calledNumber}. Salon: ${tenant.name} jest zawieszony (isSuspended: ${tenant.isSuspended}, sub: ${tenant.subscription?.status})`);
    return res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Say language="pl-PL">Przepraszamy, asystent głosowy jest obecnie niedostępny z przyczyn technicznych. Prosimy spróbować później.</Say><Hangup/></Response>`);
  }
  
  res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="wss://${host}/api/twilio-voice"><Parameter name="callerPhone" value="${callerPhone}" /><Parameter name="dialedNumber" value="${calledNumber}" /><Parameter name="callSid" value="${req.body.CallSid || ''}" /><Parameter name="tenantId" value="${tenant.id}" /></Stream></Connect><Hangup/></Response>`);
});

app.post("/api/voice/transfer-fallback", async (req, res) => {
  const dialCallStatus = req.body.DialCallStatus;
  const { tenantId, callerPhone, vipName, dialedNumber } = req.query;
  const host = req.headers.host;

  console.log(`📞 [Transfer Fallback] Status połączenia z właścicielem: ${dialCallStatus} dla dzwoniącego: ${callerPhone} (${vipName})`);

  res.type("text/xml");

  if (dialCallStatus === 'completed') {
    return res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>`);
  }

  // Właściciel nie odebrał (30s) lub odrzucił - natychmiast łączymy z powrotem z asystentem
  return res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="wss://${host}/api/twilio-voice"><Parameter name="callerPhone" value="${callerPhone || 'unknown'}" /><Parameter name="dialedNumber" value="${dialedNumber || ''}" /><Parameter name="callSid" value="${req.body.CallSid || ''}" /><Parameter name="isPostTransferFallback" value="true" /><Parameter name="vipName" value="${vipName || ''}" /><Parameter name="tenantId" value="${tenantId || ''}" /></Stream></Connect><Hangup/></Response>`);
});

app.get("/api/zadarma-sms", (req, res) => {
  if (req.query.zd_echo) {
    return res.send(req.query.zd_echo);
  }
  res.send("OK");
});

app.post("/api/zadarma-sms", async (req, res) => {
    console.log("📨 [Zadarma SMS Webhook] Otrzymano żądanie:", req.body);
    
    let callerPhone = "";
    let rawBody = "";

    try {
      if (req.body.result && typeof req.body.result === 'string') {
        const resultObj = JSON.parse(req.body.result);
        callerPhone = resultObj.caller_id || "";
        rawBody = resultObj.text || "";
      } else {
        callerPhone = req.body.caller_id || req.body.From || "";
        rawBody = req.body.message || req.body.text || req.body.Body || "";
      }
    } catch (e) {
      console.error("❌ Błąd parsowania payloadu Zadarmy:", e);
    }

    if (callerPhone && !callerPhone.startsWith('+')) {
      callerPhone = '+' + callerPhone;
    }

    const bodyText = rawBody.trim().toUpperCase();

    
    if ((bodyText === "TAK" || bodyText === "POTWIERDZAM") && callerPhone) {
      try {
        const ten = await prisma.tenant.findFirst({ where: { OR: [ { appointments: { some: { customerPhone: callerPhone } } } ] }, include: { subscription: true } }); if (ten && (ten.isSuspended || (ten.subscription && (ten.subscription.status === 'paused' || ten.subscription.status === 'canceled')))) { console.log('[Zadarma] SMS zignorowany, konto zawieszone'); return res.send('OK'); }

        const cleanPhone = callerPhone.replace(/[\s\-()]/g, '');

        // 1. Sprawdzamy, czy do tego numeru wysłano niedawno SMS potwierdzający z konkretnym appointmentId
        let upcoming: any = null;
        const recentOutboundSms = await prisma.outboundQueue.findFirst({
          where: {
            targetPhone: { contains: cleanPhone.slice(-9) },
            channel: 'sms',
            status: 'done'
          },
          orderBy: { scheduledFor: 'desc' }
        });

        if (recentOutboundSms && recentOutboundSms.payload) {
          const payload = recentOutboundSms.payload as any;
          if (payload.appointmentId && !String(payload.appointmentId).startsWith('adhoc_')) {
            upcoming = await prisma.appointment.findFirst({
              where: { id: payload.appointmentId }
            });
          }
        }

        // 2. Jeśli nie znaleziono po zadaniu z kolejki, szukamy wizyty oczekującej na potwierdzenie ('pending_confirmation')
        if (!upcoming) {
          upcoming = await prisma.appointment.findFirst({
            where: {
              customerPhone: { contains: cleanPhone.slice(-9) },
              status: 'pending_confirmation',
              startTime: { gt: new Date() },
              contactLevel: { not: 'CALL' },
              customerName: { not: { startsWith: '📞' } }
            },
            orderBy: { startTime: 'asc' }
          });
        }

        // 3. Fallback: najwcześniejsze spotkanie o statusie 'confirmed' lub 'pending'
        if (!upcoming) {
          upcoming = await prisma.appointment.findFirst({
            where: {
              customerPhone: { contains: cleanPhone.slice(-9) },
              status: { in: ['confirmed', 'pending', 'unconfirmed'] },
              startTime: { gt: new Date() },
              contactLevel: { not: 'CALL' },
              customerName: { not: { startsWith: '📞' } }
            },
            orderBy: { startTime: 'asc' }
          });
        }

        if (upcoming) {
          await prisma.appointment.update({ where: { id: upcoming.id }, data: { status: 'confirmed_by_client', isProcessed: true } });
          
          const dateStr = upcoming.startTime.toLocaleDateString('pl-PL');
          const timeStr = upcoming.startTime.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Warsaw' });
          await prisma.callLog.create({
            data: {
              tenantId: upcoming.tenantId,
              callerPhone: callerPhone,
              callerName: upcoming.customerName || 'Klient',
              callerRole: 'CLIENT',
              durationSeconds: 0,
              status: 'CONFIRMED_SMS',
              summary: `[Potwierdzenie SMS] Klient potwierdził SMS-em spotkanie/wizytę w dniu ${dateStr} o godz. ${timeStr}.`,
              isProcessed: true
            }
          }).catch(err => console.error('[Zadarma SMS] Błąd tworzenia CallLog CONFIRMED_SMS:', err));

          import('./services/sms/SMSService').then(sms => {
            sms.SMSService.sendSMS(callerPhone, `Dziękujemy, Twoja wizyta w dniu ${dateStr} o godz. ${timeStr} została pomyślnie potwierdzona!`).catch(console.error);
          });
          return res.send("OK");
        }
        
        // Logika Last Minute (Kto pierwszy ten lepszy)
        const lastMinuteList = await prisma.appointment.findMany({
          where: {
            status: 'last_minute_offer',
            startTime: { gt: new Date() }
          },
          orderBy: { startTime: 'asc' },
          take: 1
        });
        
        if (lastMinuteList.length === 1) {
          const offer = lastMinuteList[0];
          // Pobierz imię klienta z bazy, jeśli istnieje, inaczej domyślne
          const cust = await prisma.customer.findFirst({ where: { phone: callerPhone, tenantId: offer.tenantId } });
          const nameToSave = cust ? cust.name : 'Klient Last Minute';
          const idToSave = cust ? cust.id : null;
          
          await prisma.appointment.update({
             where: { id: offer.id },
             data: { status: 'confirmed_by_client', customerPhone: callerPhone, customerName: nameToSave, customerId: idToSave }
          });
          
          import('./services/sms/SMSService').then(sms => {
            sms.SMSService.sendSMS(callerPhone, `Zarejestrowano pomyślnie. Czekamy na Ciebie!`).catch(console.error);
          });
          return res.send("OK");
        } else {
          // Brak ofert last minute (zostały wykupione lub brak)
          // Jeśli wiemy, że odpowiada na ofertę, wyślij odrzucenie
          import('./services/sms/SMSService').then(sms => {
            sms.SMSService.sendSMS(callerPhone, `Przepraszamy, ale ten termin został już przed chwilą zarezerwowany. Zapraszamy do rezerwacji innych wolnych dat!`).catch(console.error);
          });
          return res.send("OK");
        }
        
      } catch (err) {}
    }

    const isCancel = bodyText === "NIE" || bodyText.startsWith("ANULUJ") || bodyText.startsWith("ODWOŁAJ") || bodyText.startsWith("ODWOLAJ");
    if (isCancel && callerPhone) {
      try {
        const ten = await prisma.tenant.findFirst({ where: { OR: [ { appointments: { some: { customerPhone: callerPhone } } } ] }, include: { subscription: true } }); if (ten && (ten.isSuspended || (ten.subscription && (ten.subscription.status === 'paused' || ten.subscription.status === 'canceled')))) { console.log('[Zadarma] SMS zignorowany, konto zawieszone'); return res.send('OK'); }

        const cleanPhone = callerPhone.replace(/[\s\-()]/g, '');

        // 1. Sprawdzamy, czy do tego numeru wysłano niedawno SMS potwierdzający z konkretnym appointmentId
        let targetAppt: any = null;
        const recentOutboundSms = await prisma.outboundQueue.findFirst({
          where: {
            targetPhone: { contains: cleanPhone.slice(-9) },
            channel: 'sms',
            status: 'done'
          },
          orderBy: { scheduledFor: 'desc' }
        });

        if (recentOutboundSms && recentOutboundSms.payload) {
          const payload = recentOutboundSms.payload as any;
          if (payload.appointmentId && !String(payload.appointmentId).startsWith('adhoc_')) {
            targetAppt = await prisma.appointment.findFirst({
              where: { id: payload.appointmentId }
            });
          }
        }

        // 2. Jeśli brak po zadaniu z kolejki, szukamy wizyty oczekującej na potwierdzenie ('pending_confirmation')
        if (!targetAppt) {
          targetAppt = await prisma.appointment.findFirst({
            where: {
              customerPhone: { contains: cleanPhone.slice(-9) },
              status: 'pending_confirmation',
              startTime: { gt: new Date() },
              contactLevel: { not: 'CALL' },
              customerName: { not: { startsWith: '📞' } }
            },
            orderBy: { startTime: 'asc' }
          });
        }

        const upcomingList = targetAppt ? [targetAppt] : await prisma.appointment.findMany({
          where: { 
            customerPhone: { contains: cleanPhone.slice(-9) }, 
            status: { in: ['pending_confirmation', 'confirmed', 'confirmed_by_client'] }, 
            startTime: { gt: new Date() },
            contactLevel: { not: 'CALL' },
            customerName: { not: { startsWith: '📞' } }
          },
          orderBy: { startTime: 'asc' }
        });

        if (upcomingList.length === 0) {
          return res.send("OK");
        }

        if (upcomingList.length === 1) {
          const upcoming = upcomingList[0];
          await prisma.appointment.update({ where: { id: upcoming.id }, data: { status: 'cancelled', isProcessed: true } });
          const dateStr = upcoming.startTime.toLocaleDateString('pl-PL');
          const timeStr = upcoming.startTime.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Warsaw' });
          
          await prisma.callLog.create({
            data: {
              tenantId: upcoming.tenantId,
              callerPhone: callerPhone,
              callerName: upcoming.customerName || 'Klient',
              callerRole: 'CLIENT',
              durationSeconds: 0,
              status: 'CANCELLED_SMS',
              summary: `[Odwołanie SMS] Klient odwołał SMS-em spotkanie/wizytę w dniu ${dateStr} o godz. ${timeStr}. Slot został zwolniony.`,
              isProcessed: true
            }
          }).catch(err => console.error('[Zadarma SMS] Błąd tworzenia CallLog CANCELLED_SMS:', err));

          import('./services/sms/SMSService').then(sms => {
            sms.SMSService.sendSMS(callerPhone, `Twoja rezerwacja na dzien ${dateStr} na godz. ${timeStr} zostala pomyslnie anulowana. Dziekujemy!`).catch(console.error);
          });
          return res.send("OK");
        }

        const msgTokens = bodyText.replace(/^(ANULUJ|ODWOŁAJ|ODWOLAJ|NIE)/, '').trim().split(/\s+/);
        let match = null;

        // 1. Spróbuj dopasować po indeksie (np. "ANULUJ 1")
        if (msgTokens.length === 1 && /^\d$/.test(msgTokens[0])) {
          const idx = parseInt(msgTokens[0], 10) - 1;
          if (idx >= 0 && idx < upcomingList.length) {
            match = upcomingList[idx];
          }
        }

        // 2. Spróbuj dopasować po dokładnej dacie i godzinie (np. "24.08 12:30" lub "24.08.12:30")
        if (!match) {
          const textToMatch = msgTokens.join('').replace(/[^\d]/g, ''); // "24081230"
          
          if (textToMatch.length >= 8) {
             const matchByDateTime = upcomingList.find(a => {
               const dateStr = a.startTime.toLocaleDateString('pl-PL', { day: '2-digit', month: '2-digit', timeZone: 'Europe/Warsaw' }).replace(/[^\d]/g, '');
               const timeStr = a.startTime.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Warsaw' }).replace(/[^\d]/g, '');
               return (dateStr + timeStr) === textToMatch.substring(0, 8);
             });
             if (matchByDateTime) match = matchByDateTime;
          }
          
          // 3. Dopasowanie po samej godzinie (pierwsza z brzegu)
          if (!match) {
             const timeMatch = bodyText.match(/(\d{1,2})[:.]?(\d{2})/);
             if (timeMatch) {
               const hour = parseInt(timeMatch[1], 10);
               const minute = parseInt(timeMatch[2], 10);
               const formattedTime = `${hour.toString().padStart(2, '0')}:${minute.toString().padStart(2, '0')}`;
               match = upcomingList.find(a => {
                 const timeStr = a.startTime.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Warsaw' });
                 return timeStr === formattedTime;
               });
             }
          }
        }

        if (match) {
          await prisma.appointment.update({ where: { id: match.id }, data: { status: 'cancelled' } });
          const dateStr = match.startTime.toLocaleDateString('pl-PL', { day: '2-digit', month: '2-digit', timeZone: 'Europe/Warsaw' });
          const timeStr = match.startTime.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Warsaw' });
          
          await prisma.callLog.create({
            data: {
              tenantId: match.tenantId,
              callerPhone: callerPhone,
              callerName: match.customerName || 'Klient',
              callerRole: 'CLIENT',
              durationSeconds: 0,
              status: 'CANCELLED_SMS',
              summary: `[Odwołanie SMS] Klient odwołał SMS-em spotkanie/wizytę w dniu ${dateStr} o godz. ${timeStr}. Slot został zwolniony.`,
              isProcessed: true
            }
          }).catch(err => console.error('[Zadarma SMS] Błąd tworzenia CallLog CANCELLED_SMS:', err));

          import('./services/sms/SMSService').then(sms => {
            sms.SMSService.sendSMS(callerPhone, `Rezerwacja z dnia ${dateStr} na godz. ${timeStr} zostala anulowana.`).catch(console.error);
          });
          return res.send("OK");
        }

        // Nie podano poprawnej godziny lub indeksu
        const msgList = upcomingList.map((a, i) => {
          const dateStr = a.startTime.toLocaleDateString('pl-PL', { day: '2-digit', month: '2-digit', timeZone: 'Europe/Warsaw' });
          const timeStr = a.startTime.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Warsaw' });
          return `${i+1}) ${dateStr} ${timeStr}`;
        }).join(", ");

        import('./services/sms/SMSService').then(sms => {
          sms.SMSService.sendSMS(callerPhone, `Masz kilka rezerwacji: ${msgList}. Odpisz np. 'ANULUJ 1' aby usunac pierwsza, lub 'ANULUJ 2' aby usunac druga.`).catch(console.error);
        });

      } catch (err) {
        console.error("❌ [Zadarma SMS Webhook] Błąd bazy danych:", err);
      }
    }

    res.send("OK");
  });

// ==========================================
// --- API DLA OSOBISTEGO ASYSTENTA AI ---
// ==========================================

// 1. VIP Contacts API
app.get('/api/vip-contacts', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(401).json({ error: 'Brak autoryzacji' });
    const vips = await prisma.vipContact.findMany({
      where: { tenantId: tenant.id },
      orderBy: { createdAt: 'desc' }
    });
    res.json(vips);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/vip-contacts', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(401).json({ error: 'Brak autoryzacji' });

    let { phoneNumber, contactName, category, customNotes, allowPrioritySlots, formalityLevel } = req.body;
    if (!phoneNumber || !contactName) {
      return res.status(400).json({ error: 'Numer telefonu i nazwa kontaktu są wymagane.' });
    }

    let cleaned = phoneNumber.replace(/[\s-()]/g, '');
    if (!cleaned.startsWith('+')) {
      if (cleaned.length === 9) cleaned = '+48' + cleaned;
      else cleaned = '+' + cleaned;
    }

    const vip = await prisma.vipContact.upsert({
      where: {
        tenantId_phoneNumber: {
          tenantId: tenant.id,
          phoneNumber: cleaned
        }
      },
      update: {
        contactName,
        category: category || 'VIP',
        customNotes: customNotes ?? null,
        allowPrioritySlots: allowPrioritySlots !== undefined ? Boolean(allowPrioritySlots) : true,
        formalityLevel: formalityLevel !== undefined ? formalityLevel : undefined
      },
      create: {
        tenantId: tenant.id,
        phoneNumber: cleaned,
        contactName,
        category: category || 'VIP',
        customNotes: customNotes ?? null,
        allowPrioritySlots: allowPrioritySlots !== undefined ? Boolean(allowPrioritySlots) : true,
        formalityLevel: formalityLevel || 'default'
      }
    });

    res.json(vip);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/vip-contacts/batch', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(401).json({ error: 'Brak autoryzacji' });

    const { contacts } = req.body;
    if (!Array.isArray(contacts) || contacts.length === 0) {
      return res.status(400).json({ error: 'Lista kontaktów jest pusta lub nieprawidłowa.' });
    }

    const validContacts = contacts.slice(0, 500);
    const operations = [];

    for (const item of validContacts) {
      const { phoneNumber, contactName, category, customNotes, allowPrioritySlots, formalityLevel } = item;
      if (!phoneNumber || !contactName) continue;

      let cleaned = String(phoneNumber).replace(/[\s-()]/g, '');
      if (!cleaned.startsWith('+')) {
        if (cleaned.length === 9) cleaned = '+48' + cleaned;
        else cleaned = '+' + cleaned;
      }
      if (cleaned.length < 8) continue;

      operations.push(
        prisma.vipContact.upsert({
          where: {
            tenantId_phoneNumber: {
              tenantId: tenant.id,
              phoneNumber: cleaned
            }
          },
          update: {
            contactName: String(contactName).trim(),
            category: category || 'VIP',
            customNotes: customNotes ?? null,
            allowPrioritySlots: allowPrioritySlots !== undefined ? Boolean(allowPrioritySlots) : true,
            formalityLevel: formalityLevel !== undefined ? formalityLevel : undefined
          },
          create: {
            tenantId: tenant.id,
            phoneNumber: cleaned,
            contactName: String(contactName).trim(),
            category: category || 'VIP',
            customNotes: customNotes ?? null,
            allowPrioritySlots: allowPrioritySlots !== undefined ? Boolean(allowPrioritySlots) : true,
            formalityLevel: formalityLevel || 'default'
          }
        })
      );
    }

    if (operations.length === 0) {
      return res.status(400).json({ error: 'Żaden z przekazanych kontaktów nie posiadał poprawnego numeru telefonu lub nazwy.' });
    }

    const saved = await prisma.$transaction(operations);

    res.json({
      success: true,
      count: saved.length,
      imported: saved
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/vip-contacts/:id', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(401).json({ error: 'Brak autoryzacji' });

    const { id } = req.params;
    const { contactName, category, customNotes, allowPrioritySlots, phoneNumber, formalityLevel } = req.body;

    let cleaned = phoneNumber ? phoneNumber.replace(/[\s-()]/g, '') : undefined;
    if (cleaned && !cleaned.startsWith('+')) {
      if (cleaned.length === 9) cleaned = '+48' + cleaned;
      else cleaned = '+' + cleaned;
    }

    const updated = await prisma.vipContact.updateMany({
      where: { id, tenantId: tenant.id },
      data: {
        contactName: contactName ?? undefined,
        phoneNumber: cleaned ?? undefined,
        category: category ?? undefined,
        customNotes: customNotes !== undefined ? customNotes : undefined,
        allowPrioritySlots: allowPrioritySlots !== undefined ? Boolean(allowPrioritySlots) : undefined,
        formalityLevel: formalityLevel !== undefined ? formalityLevel : undefined
      }
    });

    res.json({ success: true, count: updated.count });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/vip-contacts/:id', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(401).json({ error: 'Brak autoryzacji' });

    const { id } = req.params;
    await prisma.vipContact.deleteMany({
      where: { id, tenantId: tenant.id }
    });

    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Annual Events API (Rocznice, Urodziny, Podatki)
app.get('/api/annual-events', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(401).json({ error: 'Brak autoryzacji' });

    const events = await prisma.annualEvent.findMany({
      where: { tenantId: tenant.id },
      orderBy: [
        { month: 'asc' },
        { day: 'asc' }
      ]
    });
    res.json(events);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/annual-events', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(401).json({ error: 'Brak autoryzacji' });

    const { title, month, day, endMonth, endDay, category, reminderDaysAhead } = req.body;
    if (!title || !month || !day) {
      return res.status(400).json({ error: 'Tytuł, miesiąc i dzień są wymagane.' });
    }

    const event = await prisma.annualEvent.create({
      data: {
        tenantId: tenant.id,
        title,
        month: parseInt(month, 10),
        day: parseInt(day, 10),
        endMonth: endMonth ? parseInt(endMonth, 10) : null,
        endDay: endDay ? parseInt(endDay, 10) : null,
        category: category || 'custom',
        reminderDaysAhead: reminderDaysAhead !== undefined ? parseInt(reminderDaysAhead, 10) : 1
      }
    });

    res.json(event);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/annual-events/:id', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(401).json({ error: 'Brak autoryzacji' });

    const { id } = req.params;
    const { title, month, day, endMonth, endDay, category, reminderDaysAhead } = req.body;

    const updated = await prisma.annualEvent.updateMany({
      where: { id, tenantId: tenant.id },
      data: {
        title: title ?? undefined,
        month: month !== undefined ? parseInt(month, 10) : undefined,
        day: day !== undefined ? parseInt(day, 10) : undefined,
        endMonth: endMonth !== undefined ? (endMonth ? parseInt(endMonth, 10) : null) : undefined,
        endDay: endDay !== undefined ? (endDay ? parseInt(endDay, 10) : null) : undefined,
        category: category ?? undefined,
        reminderDaysAhead: reminderDaysAhead !== undefined ? parseInt(reminderDaysAhead, 10) : undefined
      }
    });

    res.json({ success: true, count: updated.count });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/annual-events/:id', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(401).json({ error: 'Brak autoryzacji' });

    const { id } = req.params;
    await prisma.annualEvent.deleteMany({
      where: { id, tenantId: tenant.id }
    });

    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 3. Call Logs & Messages API
app.get('/api/call-logs', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(401).json({ error: 'Brak autoryzacji' });

    const { onlyMessages, limit } = req.query;
    const whereClause: any = { tenantId: tenant.id };
    if (onlyMessages === 'true') {
      whereClause.OR = [
        { isMessageLeft: true },
        { summary: { not: null } }
      ];
    }

    const takeCount = limit ? parseInt(limit as string, 10) : 100;

    const logs = await prisma.callLog.findMany({
      where: whereClause,
      orderBy: { createdAt: 'desc' },
      take: takeCount
    });

    // Wzbogać wpisy o powiązane spotkanie z kalendarza (wykluczając wewnętrzne zadania CALL)
    const logIds = logs.map(l => l.id);
    const phones = Array.from(new Set(logs.map(l => l.callerPhone).filter(p => p && p !== 'nieznany')));

    const relatedAppts = await prisma.appointment.findMany({
      where: {
        tenantId: tenant.id,
        contactLevel: { not: 'CALL' },
        customerName: { not: { startsWith: '📞' } },
        OR: [
          { callLogId: { in: logIds } },
          { customerPhone: { in: phones } }
        ]
      },
      include: { service: true },
      orderBy: { startTime: 'asc' }
    });

    const sub = await prisma.subscription.findUnique({ where: { tenantId: tenant.id } });
    const canAccessTranscripts = isTenantEligibleForTranscripts({ ...tenant, subscription: sub });
    const sched = (tenant?.personalSchedule && typeof tenant.personalSchedule === 'object') ? (tenant.personalSchedule as any) : {};
    const retentionDays = Number(sched.transcriptRetentionDays) || 0;
    if (retentionDays > 0) {
      const cutoffDate = new Date(Date.now() - retentionDays * 24 * 3600 * 1000);
      prisma.callLog.updateMany({
        where: { tenantId: tenant.id, transcript: { not: null }, createdAt: { lt: cutoffDate } },
        data: { transcript: null }
      }).catch(() => {});
    }

    const enrichedLogs = logs.map(log => {
      // 1. Szukaj po bezpośrednim callLogId
      let appt = relatedAppts.find(a => a.callLogId === log.id);
      // 2. Jeśli brak po ID, szukaj nadchodzącej rezerwacji dla numeru telefonu
      if (!appt && log.callerPhone && log.callerPhone !== 'nieznany') {
        const cleanPhone = log.callerPhone.replace(/[\s\-()]/g, '');
        appt = relatedAppts.find(a => 
          a.customerPhone && 
          a.customerPhone.replace(/[\s\-()]/g, '').endsWith(cleanPhone.slice(-9)) && 
          new Date(a.startTime) >= new Date(Date.now() - 24 * 3600 * 1000)
        );
      }

      return {
        ...log,
        hasTranscript: Boolean(log.transcript),
        transcript: canAccessTranscripts ? log.transcript : null,
        appointmentId: appt?.id || null,
        appointmentDate: appt?.startTime || null,
        appointmentStatus: appt?.status || null,
        appointmentService: appt?.service?.name || null
      };
    });

    res.json(enrichedLogs);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/call-logs/:id/processed', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(401).json({ error: 'Brak autoryzacji' });

    const { id } = req.params;
    const targetStatus = (req.body && req.body.isProcessed !== undefined) ? Boolean(req.body.isProcessed) : true;

    const updated = await prisma.callLog.updateMany({
      where: { id, tenantId: tenant.id },
      data: { isProcessed: targetStatus }
    });

    // Synchronizuj powiązany Appointment w kalendarzu
    await prisma.appointment.updateMany({
      where: { callLogId: id, tenantId: tenant.id },
      data: { 
        isProcessed: targetStatus,
        status: targetStatus ? 'completed' : 'confirmed'
      }
    });

    res.json({ success: true, count: updated.count, isProcessed: targetStatus });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/call-logs/:id', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(401).json({ error: 'Brak autoryzacji' });

    const { id } = req.params;
    await prisma.callLog.deleteMany({
      where: { id, tenantId: tenant.id }
    });

    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/call-logs/:id/transcript', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(401).json({ error: 'Brak autoryzacji' });

    const { id } = req.params;
    await prisma.callLog.updateMany({
      where: { id, tenantId: tenant.id },
      data: { transcript: null }
    });

    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// --- Odrzucenie zlecenia poza rejonem (Pakiet Osobisty Ekspert) z wysyłką SMS ---
app.post('/api/call-logs/:id/reject-out-of-area', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(401).json({ error: 'Brak autoryzacji' });

    const { id } = req.params;
    const callLog = await prisma.callLog.findFirst({
      where: { id, tenantId: tenant.id }
    });

    if (!callLog) return res.status(404).json({ error: 'Nie znaleziono wpisu rozmowy' });

    const defaultSms = `Dzień dobry, dziękujemy za kontakt. Ze względu na lokalizację poza naszym bieżącym rejonem dojazdów, z przykrością informujemy, że nie możemy zrealizować tego zlecenia. Pozdrawiamy, ${tenant.companyName || tenant.ownerName || tenant.name}`;
    const smsText = (req.body && req.body.smsText) ? req.body.smsText.trim() : (tenant.rejectionSmsTemplate || defaultSms);

    let smsSuccess = false;
    if (callLog.callerPhone && callLog.callerPhone !== 'nieznany') {
      try {
        const { SMSService } = await import('./services/sms/SMSService');
        await SMSService.sendSMS(callLog.callerPhone, smsText);
        smsSuccess = true;
      } catch (smsErr: any) {
        console.error('[RejectOutOfArea] Błąd wysyłki SMS:', smsErr);
      }
    }

    const updated = await prisma.callLog.update({
      where: { id: callLog.id },
      data: {
        status: 'REJECTED_OUT_OF_AREA',
        rejectionReason: 'OUT_OF_AREA',
        isProcessed: true
      }
    });

    res.json({
      success: true,
      smsSent: smsSuccess,
      callLog: updated
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// --- Moduł Audyt Rozmów i Doszkalanie (1-klik FAQ) ---
app.post('/api/call-logs/:id/train-faq', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(401).json({ error: 'Brak autoryzacji' });

    const { question, answer, category, isConfidential } = req.body || {};
    if (!question || !answer) {
      return res.status(400).json({ error: 'Pytanie i odpowiedź są wymagane.' });
    }

    const newFaq = await prisma.faqEntry.create({
      data: {
        tenantId: tenant.id,
        question: question.trim(),
        answer: answer.trim(),
        category: category?.trim() || 'Audyt Rozmów',
        isConfidential: Boolean(isConfidential)
      }
    });

    // Automatyczny audyt moderacji AI po dodaniu pytania z doszkalania
    import('./services/ModerationService').then(mod => {
      mod.moderationService.moderateTenant(tenant.id).catch(console.error);
    }).catch(console.error);

    res.json({
      success: true,
      faq: newFaq
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// --- Ochrona anty-abuse / IRSF dla publicznego widżetu Live Callback ---
const CALLBACK_SECURITY_LIMITS = {
  RAW_REQUESTS_PER_IP_15M: 15,       // Maks. surowych prób z 1 IP / 15 min (w pamięci — blokuje boty skanujące numery)
  MAX_INFLIGHT_LOCAL: 2,             // Maks. równoległych żądań inicjacji w locie na instancji
  MAX_CONCURRENT_ACTIVE_GLOBAL: 2,   // Globalny bezpiecznik: maks. 2 równoległe aktywne połączenia callback
  ACTIVE_WINDOW_MS: 6 * 60 * 1000,   // 6 min okno dla aktywnego połączenia (5 min limit + 1 min bufor zestawiania)
  MAX_GLOBAL_PER_HOUR: 10,           // Globalny bezpiecznik: maks. 10 połączeń callback / godzinę
  MAX_GLOBAL_PER_24H: 30,            // Globalny bezpiecznik: maks. 30 połączeń callback / 24h
  MAX_PER_PHONE_15M: 2,              // Maks. 2 próby na ten sam numer / 15 min
  MAX_PER_PHONE_24H: 4,              // Maks. 4 próby na ten sam numer / 24h
  MAX_PER_IP_15M: 2,                 // Maks. 2 próby z tego samego IP / 15 min
  MAX_PER_IP_24H: 5,                 // Maks. 5 prób z tego samego IP / 24h
  DEMO_MAX_DURATION_SECONDS: 300,    // 5 minut (automatyczne rozłączenie callback DEMO)
  PAID_MAX_DURATION_SECONDS: 600     // 10 minut dla płatnych kont z osadzonym widżetem
};

const callbackRawIpHits = new Map<string, number[]>();
let callbackInFlightLocal = 0;

function extractClientIp(req: express.Request): string {
  const xffRaw = (req.headers['x-forwarded-for'] as string) || '';
  const firstHop = xffRaw.split(',')[0]?.trim();
  const rawIp = firstHop || req.ip || req.socket?.remoteAddress || 'unknown';
  return rawIp.replace(/^::ffff:/, '').slice(0, 64) || 'unknown';
}

function recordAndCheckRawIpFlood(ip: string, nowMs: number): boolean {
  if (!ip || ip === 'unknown') return false;
  const windowMs = 15 * 60 * 1000;
  const cutoff = nowMs - windowMs;
  const existing = (callbackRawIpHits.get(ip) || []).filter(ts => ts >= cutoff);
  existing.push(nowMs);
  callbackRawIpHits.set(ip, existing);

  // Okresowe sprzątanie starych wpisów, by uniknąć wycieku pamięci
  if (callbackRawIpHits.size > 500) {
    for (const [key, timestamps] of callbackRawIpHits.entries()) {
      const fresh = timestamps.filter(ts => ts >= cutoff);
      if (fresh.length === 0) callbackRawIpHits.delete(key);
      else callbackRawIpHits.set(key, fresh);
    }
  }
  return existing.length > CALLBACK_SECURITY_LIMITS.RAW_REQUESTS_PER_IP_15M;
}

// --- Widżet Live Callback w 30 sekund (Landing Page i Zewnętrzne WWW) ---
app.post('/api/callback/request', async (req, res) => {
  const nowMs = Date.now();
  const clientIp = extractClientIp(req);

  // 0. Szybki filtr w pamięci przed bazą danych (odcina boty skanujące dziesiątki numerów)
  if (recordAndCheckRawIpFlood(clientIp, nowMs)) {
    console.warn(`🚫 [LiveCallback] Blokada raw flood z IP ${clientIp}`);
    return res.status(429).json({
      error: 'Zbyt wiele żądań z tego adresu IP. Prosimy spróbować ponownie za 15 minut.'
    });
  }

  let acquiredInFlight = false;
  try {
    const { phoneNumber, tenantId, name, source } = req.body || {};
    if (!phoneNumber || typeof phoneNumber !== 'string' || phoneNumber.trim().length > 32) {
      return res.status(400).json({ error: 'Podaj poprawny polski numer telefonu (+48).' });
    }

    // 1. Twarda whitelista wyłącznie polskich numerów (+48) z blokadą numerów premium/specjalnych (70x, 80x itd.)
    const phoneClass = SMSService.classifyPhoneNumber(phoneNumber);
    if (!phoneClass.isPolish) {
      const trimmedRaw = phoneNumber.trim();
      const looksInternational = trimmedRaw.startsWith('+') || trimmedRaw.startsWith('00') || phoneClass.isValid;
      console.warn(`🚫 [LiveCallback] Odrzucono numer spoza Polski: "${trimmedRaw}" (IP: ${clientIp})`);
      return res.status(400).json({
        error: looksInternational
          ? 'Obsługujemy wyłącznie polskie numery telefonów (+48).'
          : 'Nieprawidłowy numer telefonu. Podaj 9-cyfrowy polski numer telefonu (+48).'
      });
    }

    if (!phoneClass.isValid) {
      console.warn(`🚫 [LiveCallback] Odrzucono niepoprawny/specjalny polski numer: "${phoneNumber}" (${phoneClass.reason}) (IP: ${clientIp})`);
      const isSpecialNumber = Boolean(phoneClass.reason && phoneClass.reason.toLowerCase().includes('specjaln'));
      return res.status(400).json({
        error: isSpecialNumber
          ? 'Numer specjalny lub o podwyższonej opłacie nie jest obsługiwany. Podaj standardowy polski numer telefonu (+48).'
          : 'Nieprawidłowy format polskiego numeru telefonu. Wymagane 9 cyfr (np. 500 123 456).'
      });
    }

    const cleaned = phoneClass.formattedNumber; // Zawsze znormalizowane +48XXXXXXXXX

    // 2. Lokalny bezpiecznik równoległych inicjacji (eliminuje bursty w tej samej milisekundzie)
    if (callbackInFlightLocal >= CALLBACK_SECURITY_LIMITS.MAX_INFLIGHT_LOCAL) {
      console.warn(`🚫 [LiveCallback] Odrzucono burst równoległych żądań (inFlight=${callbackInFlightLocal}, IP: ${clientIp})`);
      return res.status(429).json({
        error: 'Wszystkie linie szybkiego kontaktu są w tej chwili zajęte. Spróbuj ponownie za chwilę.'
      });
    }
    callbackInFlightLocal++;
    acquiredInFlight = true;

    // 3. Wyznacz tenanta dla połączenia
    let targetTenant = null;
    if (tenantId) {
      targetTenant = await prisma.tenant.findUnique({
        where: { id: tenantId },
        include: { subscription: true }
      });
    }
    if (!targetTenant) {
      targetTenant = await prisma.tenant.findFirst({
        where: { name: 'DEMO' },
        include: { subscription: true }
      });
    }
    if (!targetTenant) {
      targetTenant = await prisma.tenant.findFirst({
        include: { subscription: true }
      });
    }

    if (!targetTenant) {
      return res.status(404).json({ error: 'Nie znaleziono aktywnego profilu asystenta' });
    }

    if (targetTenant.isSuspended) {
      return res.status(403).json({ error: 'Profil asystenta jest tymczasowo zawieszony.' });
    }

    // 4. Ochrona przed pętlą połączenia na własny numer centrali / asystenta
    const blockedSelfNumbers = new Set(
      [
        process.env.TWILIO_CALLER_ID || '+48343433088',
        '+48343433088',
        targetTenant.assignedPhoneNumber || ''
      ]
        .filter(Boolean)
        .map(n => SMSService.classifyPhoneNumber(n).formattedNumber || n)
    );
    if (blockedSelfNumbers.has(cleaned)) {
      console.warn(`🚫 [LiveCallback] Próba oddzwonienia na numer własny centrali: ${cleaned} (IP: ${clientIp})`);
      return res.status(400).json({ error: 'Nie można zamówić oddzwonienia na numer centrali asystenta.' });
    }

    // 5. Wielowarstwowe limity w PostgreSQL (bezpieczne dla wielu instancji Cloud Run):
    //    - globalny limit równoległych aktywnych callbacków (max 2)
    //    - globalny limit godzinowy (max 10/h) i dobowy (max 30/24h)
    //    - limit per numer telefonu (max 2/15 min, max 4/24h)
    //    - limit per adres IP (max 2/15 min, max 5/24h)
    const activeCutoff = new Date(nowMs - CALLBACK_SECURITY_LIMITS.ACTIVE_WINDOW_MS);
    const fifteenMinutesAgo = new Date(nowMs - 15 * 60 * 1000);
    const oneHourAgo = new Date(nowMs - 60 * 60 * 1000);
    const twentyFourHoursAgo = new Date(nowMs - 24 * 60 * 60 * 1000);

    const recentVoiceTasks = await prisma.outboundQueue.findMany({
      where: {
        channel: 'voice',
        scheduledFor: { gte: twentyFourHoursAgo }
      },
      select: {
        id: true,
        targetPhone: true,
        status: true,
        scheduledFor: true,
        payload: true
      }
    });

    const recentCallbacks = recentVoiceTasks.filter(
      t => typeof t.payload === 'object' && t.payload !== null && (t.payload as any).type === 'live_callback_30s'
    );

    const activeConcurrent = recentCallbacks.filter(
      t => t.status === 'in_progress' && t.scheduledFor >= activeCutoff
    ).length;
    if (activeConcurrent >= CALLBACK_SECURITY_LIMITS.MAX_CONCURRENT_ACTIVE_GLOBAL) {
      console.warn(`🚫 [LiveCallback] Osiągnięto globalny limit równoległych połączeń (${activeConcurrent}/${CALLBACK_SECURITY_LIMITS.MAX_CONCURRENT_ACTIVE_GLOBAL}). IP: ${clientIp}`);
      return res.status(429).json({
        error: 'Wszystkie linie szybkiego kontaktu są obecnie zajęte. Spróbuj ponownie za kilka minut lub zadzwoń bezpośrednio.'
      });
    }

    const globalLastHour = recentCallbacks.filter(t => t.scheduledFor >= oneHourAgo).length;
    if (globalLastHour >= CALLBACK_SECURITY_LIMITS.MAX_GLOBAL_PER_HOUR) {
      console.warn(`🚫 [LiveCallback] Osiągnięto globalny limit godzinowy (${globalLastHour}/${CALLBACK_SECURITY_LIMITS.MAX_GLOBAL_PER_HOUR}). IP: ${clientIp}`);
      return res.status(429).json({
        error: 'Osiągnięto chwilowy limit połączeń szybkiego kontaktu. Spróbuj ponownie później lub zadzwoń bezpośrednio.'
      });
    }

    const globalLast24h = recentCallbacks.length;
    if (globalLast24h >= CALLBACK_SECURITY_LIMITS.MAX_GLOBAL_PER_24H) {
      console.warn(`🚫 [LiveCallback] Osiągnięto globalny limit dobowy (${globalLast24h}/${CALLBACK_SECURITY_LIMITS.MAX_GLOBAL_PER_24H}). IP: ${clientIp}`);
      return res.status(429).json({
        error: 'Osiągnięto dzienny limit połączeń szybkiego kontaktu. Zadzwoń bezpośrednio na nasz numer.'
      });
    }

    const phoneLast15m = recentCallbacks.filter(
      t => t.targetPhone === cleaned && t.scheduledFor >= fifteenMinutesAgo
    ).length;
    if (phoneLast15m >= CALLBACK_SECURITY_LIMITS.MAX_PER_PHONE_15M) {
      console.warn(`🚫 [LiveCallback] Limit per numer (15m) dla ${cleaned}: ${phoneLast15m}/${CALLBACK_SECURITY_LIMITS.MAX_PER_PHONE_15M} (IP: ${clientIp})`);
      return res.status(429).json({
        error: 'Przekroczono limit prób szybkiego kontaktu dla tego numeru. Spróbuj ponownie za 15 minut lub zadzwoń bezpośrednio.'
      });
    }

    const phoneLast24h = recentCallbacks.filter(t => t.targetPhone === cleaned).length;
    if (phoneLast24h >= CALLBACK_SECURITY_LIMITS.MAX_PER_PHONE_24H) {
      console.warn(`🚫 [LiveCallback] Limit per numer (24h) dla ${cleaned}: ${phoneLast24h}/${CALLBACK_SECURITY_LIMITS.MAX_PER_PHONE_24H} (IP: ${clientIp})`);
      return res.status(429).json({
        error: 'Osiągnięto dzienny limit połączeń zwrotnych dla tego numeru telefonu.'
      });
    }

    if (clientIp !== 'unknown') {
      const ipLast15m = recentCallbacks.filter(
        t => (t.payload as any)?.clientIp === clientIp && t.scheduledFor >= fifteenMinutesAgo
      ).length;
      if (ipLast15m >= CALLBACK_SECURITY_LIMITS.MAX_PER_IP_15M) {
        console.warn(`🚫 [LiveCallback] Limit per IP (15m) dla ${clientIp}: ${ipLast15m}/${CALLBACK_SECURITY_LIMITS.MAX_PER_IP_15M}`);
        return res.status(429).json({
          error: 'Przekroczono limit prób szybkiego kontaktu z tego połączenia internetowego. Spróbuj ponownie za 15 minut.'
        });
      }

      const ipLast24h = recentCallbacks.filter(t => (t.payload as any)?.clientIp === clientIp).length;
      if (ipLast24h >= CALLBACK_SECURITY_LIMITS.MAX_PER_IP_24H) {
        console.warn(`🚫 [LiveCallback] Limit per IP (24h) dla ${clientIp}: ${ipLast24h}/${CALLBACK_SECURITY_LIMITS.MAX_PER_IP_24H}`);
        return res.status(429).json({
          error: 'Osiągnięto dzienny limit prób szybkiego kontaktu z tego adresu IP.'
        });
      }
    }

    const isDemoCallback = targetTenant.name === 'DEMO' || targetTenant.businessProfile === 'demo';
    const maxDurationSeconds = isDemoCallback
      ? CALLBACK_SECURITY_LIMITS.DEMO_MAX_DURATION_SECONDS
      : CALLBACK_SECURITY_LIMITS.PAID_MAX_DURATION_SECONDS;

    // 6. Zarejestruj zadanie ze statusem in_progress (z clientIp i limitem czasu rozmowy)
    const outboundTask = await prisma.outboundQueue.create({
      data: {
        tenantId: targetTenant.id,
        targetPhone: cleaned,
        channel: 'voice',
        status: 'in_progress',
        scheduledFor: new Date(),
        payload: {
          type: 'live_callback_30s',
          name: (typeof name === 'string' && name.trim()) ? name.trim().slice(0, 80) : 'Klient ze strony WWW',
          source: (typeof source === 'string' && source.trim()) ? source.trim().slice(0, 60) : 'landing_page_widget',
          clientIp,
          maxDurationSeconds
        }
      }
    });

    // 7. Deterministyczna weryfikacja post-insert (chroni przed równoczesnym wyścigiem między wieloma instancjami Cloud Run)
    const concurrentCheckRows = await prisma.outboundQueue.findMany({
      where: {
        channel: 'voice',
        status: 'in_progress',
        scheduledFor: { gte: activeCutoff }
      },
      orderBy: [{ scheduledFor: 'asc' }, { id: 'asc' }],
      select: { id: true, payload: true }
    });
    const activeLiveIds = concurrentCheckRows
      .filter(r => typeof r.payload === 'object' && r.payload !== null && (r.payload as any).type === 'live_callback_30s')
      .map(r => r.id);

    const allowedSlots = activeLiveIds.slice(0, CALLBACK_SECURITY_LIMITS.MAX_CONCURRENT_ACTIVE_GLOBAL);
    if (!allowedSlots.includes(outboundTask.id)) {
      await prisma.outboundQueue.delete({ where: { id: outboundTask.id } }).catch(() => {});
      console.warn(`🚫 [LiveCallback] Race-guard odrzucił nadmiarowe równoległe połączenie (${activeLiveIds.length} aktywnych). IP: ${clientIp}`);
      return res.status(429).json({
        error: 'Wszystkie linie szybkiego kontaktu są obecnie zajęte. Spróbuj ponownie za kilka minut.'
      });
    }

    console.log(`⚡ [LiveCallback] Zainicjowano Live Callback do ${cleaned} dla: ${targetTenant.name} (task: ${outboundTask.id}, IP: ${clientIp}, limit: ${maxDurationSeconds}s)`);

    // 8. Natychmiastowe synchroniczne wywołanie połączenia z twardym limitem czasu (5 min dla DEMO) i statusCallback
    const host = process.env.HOST || 'beautyvoice-bff-739272851032.europe-central2.run.app';
    const statusCallbackUrl = `https://${host}/api/twilio-outbound-status?taskId=${encodeURIComponent(outboundTask.id)}`;

    let callInitiated = false;
    try {
      callInitiated = await VoiceOutboundService.initiateCall(outboundTask.id, cleaned, targetTenant.id, {
        timeLimitSeconds: maxDurationSeconds,
        polishOnly: true,
        statusCallbackUrl
      });
    } catch (callErr: any) {
      console.error('[LiveCallback] Błąd wywołania VoiceOutboundService:', callErr.message);
    }

    if (!callInitiated) {
      // Jeśli natychmiastowe połączenie zwróciło błąd, oznacz jako failed (zwalnia slot równoległy, ale liczy się do rate-limitu)
      await prisma.outboundQueue.update({
        where: { id: outboundTask.id },
        data: { status: 'failed', processedAt: new Date(), errorMessage: 'Błąd inicjacji połączenia telefonicznego' }
      }).catch(() => {});

      return res.status(500).json({
        error: 'Nie udało się nawiązać połączenia telefonicznego. Spróbuj ponownie lub zadzwoń bezpośrednio.'
      });
    }

    res.json({
      success: true,
      message: 'Zlecono połączenie. Odbierz telefon w ciągu kilku sekund!',
      taskId: outboundTask.id,
      countdownSeconds: 30,
      maxDurationSeconds,
      targetPhone: cleaned
    });
  } catch (err: any) {
    console.error('[LiveCallback] Błąd:', err);
    res.status(500).json({ error: err.message || 'Wystąpił błąd podczas zamawiania połączenia' });
  } finally {
    if (acquiredInFlight) {
      callbackInFlightLocal = Math.max(0, callbackInFlightLocal - 1);
    }
  }
});

// Webhook statusu połączenia wychodzącego Twilio (zwalnia slot równoległy po zakończeniu lub nieodebraniu callbacku)
app.post('/api/twilio-outbound-status', async (req, res) => {
  try {
    const taskId = typeof req.query.taskId === 'string' ? req.query.taskId : '';
    const callStatus = String(req.body?.CallStatus || '').toLowerCase();
    const accountSid = String(req.body?.AccountSid || '');
    const expectedSid = process.env.TWILIO_ACCOUNT_SID || '';

    if (expectedSid && accountSid !== expectedSid) {
      console.warn('🚫 [TwilioOutboundStatus] Odrzucono nieautoryzowany webhook (niezgodny AccountSid).');
      return res.status(403).send('Forbidden');
    }

    if (taskId && ['completed', 'busy', 'no-answer', 'failed', 'canceled'].includes(callStatus)) {
      const task = await prisma.outboundQueue.findUnique({ where: { id: taskId } });
      const payload = (task && typeof task.payload === 'object' && task.payload !== null) ? task.payload as any : {};
      if (task && task.status === 'in_progress' && payload.type === 'live_callback_30s') {
        const nextStatus = callStatus === 'completed' ? 'done' : 'failed';
        await prisma.outboundQueue.update({
          where: { id: task.id },
          data: {
            status: nextStatus,
            processedAt: new Date(),
            errorMessage: nextStatus === 'failed' ? `Twilio status: ${callStatus}` : undefined
          }
        });
        console.log(`📞 [TwilioOutboundStatus] Zamknięto live_callback_30s (${task.id}) -> status=${nextStatus} (Twilio: ${callStatus})`);
      }
    }
    res.status(200).send('OK');
  } catch (err: any) {
    console.error('[TwilioOutboundStatus] Błąd:', err);
    res.status(200).send('OK');
  }
});

// --- API dla Super-Administratora i Pilotażu Beta ---
import { adminController } from './controllers/AdminController';
import { betaController } from './controllers/BetaController';

// Trasy pilotażowe (Beta Onboarding)
app.post('/api/beta/apply', (req, res) => betaController.apply(req, res));
app.get('/api/beta/status', (req, res) => betaController.getStatus(req, res));

// Trasa logowania SuperAdmina (weryfikacja PINu i dwuetapowa autoryzacja 2FA SMS)
app.post('/api/admin/login', (req, res) => adminController.login(req, res));
app.post('/api/admin/login/initiate', (req, res) => adminController.initiateLogin(req, res));
app.post('/api/admin/login/verify-2fa', (req, res) => adminController.verify2FA(req, res));
app.post('/api/admin/login/resend', (req, res) => adminController.resend2FA(req, res));

// Trasy SuperAdmina (chronione przez adminAuthMiddleware)
app.get('/api/admin/tenants', adminAuthMiddleware, (req, res) => adminController.getTenants(req, res));
app.get('/api/admin/tenants/:id', adminAuthMiddleware, (req, res) => adminController.getTenantDetails(req, res));
app.post('/api/admin/tenants/:id/suspend', adminAuthMiddleware, (req, res) => adminController.suspendTenant(req, res));
app.post('/api/admin/tenants/:id/approve', adminAuthMiddleware, (req, res) => adminController.approveTenant(req, res));
app.post('/api/admin/tenants/:id/adjust-minutes', adminAuthMiddleware, (req, res) => adminController.adjustMinutes(req, res));
app.post('/api/admin/tenants/:id/sms', adminAuthMiddleware, (req, res) => adminController.sendSmsNotification(req, res));
app.post('/api/admin/tenants/:id/subscription/status', adminAuthMiddleware, (req, res) => adminController.setSubscriptionStatus(req, res));
app.post('/api/admin/fcm-token', adminAuthMiddleware, (req, res) => adminController.registerAdminDevice(req, res));
app.get('/api/admin/beta-applications', adminAuthMiddleware, (req, res) => adminController.getBetaApplications(req, res));
app.post('/api/admin/beta-applications/:id/approve', adminAuthMiddleware, (req, res) => adminController.approveBetaApplication(req, res));
app.delete('/api/admin/beta-applications/:id', adminAuthMiddleware, (req, res) => adminController.deleteBetaApplication(req, res));
app.delete('/api/admin/tenants/:id', adminAuthMiddleware, (req, res) => adminController.deleteTenant(req, res));
app.delete('/api/admin/tenants/:tenantId/faq/:faqId', adminAuthMiddleware, (req, res) => adminController.deleteTenantFaqEntry(req, res));
app.post('/api/admin/tenants/:id/audit', adminAuthMiddleware, (req, res) => adminController.auditTenantKnowledge(req, res));
app.post('/api/admin/tenants/:id/grant-free-period', adminAuthMiddleware, (req, res) => adminController.grantFreePeriod(req, res));
app.get('/api/admin/platform-config', adminAuthMiddleware, (req, res) => adminController.getPlatformConfig(req, res));
app.put('/api/admin/platform-config', adminAuthMiddleware, (req, res) => adminController.updatePlatformConfig(req, res));
app.get('/api/admin/stats', adminAuthMiddleware, (req, res) => adminController.getPlatformStats(req, res));

// Trasa automatycznej weryfikacji numeru wychodzącego w Twilio (np. +48343433088)
app.post('/api/admin/verify-caller-id', async (req, res) => {
  try {
    const phoneNumber = req.body.phoneNumber || '+48343433088';
    const client = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
    console.log(`[Twilio Verify] Rozpoczynam żądanie weryfikacji Caller ID dla: ${phoneNumber}...`);
    
    const validation = await client.validationRequests.create({
      phoneNumber: phoneNumber,
      friendlyName: `EVA DEMO ${phoneNumber}`
    });
    
    console.log(`[Twilio Verify] Twilio przydzieliło kod ${validation.validationCode} dla ${phoneNumber}. Zapisuję do bazy...`);

    const tenant = await prisma.tenant.findFirst({ where: { name: 'DEMO' } }) || await prisma.tenant.findFirst();
    if (tenant) {
      await prisma.outboundQueue.create({
        data: {
          tenantId: tenant.id,
          targetPhone: phoneNumber,
          channel: 'verification',
          status: 'pending',
          scheduledFor: new Date(),
          payload: {
            code: String(validation.validationCode),
            callSid: validation.callSid
          }
        }
      });
    }

    return res.json({
      success: true,
      validationCode: validation.validationCode,
      callSid: validation.callSid,
      phoneNumber,
      message: `Wysłano żądanie weryfikacji. Twilio zadzwoni na ${phoneNumber}, a serwer automatycznie przekaże kod ${validation.validationCode} przez DTMF.`
    });
  } catch (err: any) {
    console.error('[Twilio Verify] Błąd:', err);
    return res.status(500).json({ error: err.message });
  }
});

// ==========================================
// --- WERYFIKACJA NUMERU STACJONARNEGO FIRMY ---
// ==========================================

// 1. Zlecenie weryfikacji telefonicznej numeru stacjonarnego firmy (Pakiety Osobisty Ekspert & B2B Premium)
app.post('/api/telecom/verify-landline/start', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(401).json({ error: 'Brak autoryzacji' });

    let phone = (req.body?.phoneNumber || tenant.companyLandlinePhone || '').trim();
    if (!phone) {
      return res.status(400).json({ error: 'Podaj numer stacjonarny do weryfikacji' });
    }

    // Normalizacja do formatu międzynarodowego +48...
    const digitsOnly = phone.replace(/\D/g, '');
    if (digitsOnly.length < 9) {
      return res.status(400).json({ error: 'Podaj poprawny numer telefonu stacjonarnego (minimum 9 cyfr).' });
    }
    const formattedPhone = digitsOnly.length === 9 
      ? `+48${digitsOnly}` 
      : `+${digitsOnly}`;

    if (formattedPhone === '+48343433088' || formattedPhone.includes('343433088')) {
      return res.status(400).json({ error: 'Numer centrali demonstracyjnej nie może być numerem stacjonarnym Twojej firmy.' });
    }

    const result = await VoiceOutboundService.requestCallerIdValidation(
      formattedPhone,
      `Firma: ${tenant.companyName || tenant.name || formattedPhone}`
    );

    if (!result.success) {
      return res.status(400).json({ error: result.error || 'Nie udało się nawiązać połączenia weryfikacyjnego na podany numer stacjonarny.' });
    }

    // Zapisz numer w profilu tenanta jako oczekujący na autoryzację DTMF
    await prisma.tenant.update({
      where: { id: tenant.id },
      data: {
        companyLandlinePhone: formattedPhone,
        companyLandlineVerified: false
      }
    });

    return res.json({
      success: true,
      validationCode: result.validationCode,
      phoneNumber: formattedPhone,
      message: 'System realizuje połączenie na Twój numer stacjonarny w biurze. Podnieś słuchawkę i wprowadź 6-cyfrowy kod na klawiaturze telefonu.'
    });
  } catch (err: any) {
    console.error('❌ [Telecom Verify] Błąd weryfikacji numeru stacjonarnego:', err);
    return res.status(500).json({ error: err.message || 'Błąd serwera podczas weryfikacji numeru stacjonarnego.' });
  }
});

// 2. Sprawdzenie statusu weryfikacji numeru stacjonarnego firmy (u operatora oraz w bazie)
app.post('/api/telecom/verify-landline/status', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(401).json({ error: 'Brak autoryzacji' });

    let phone = (req.body?.phoneNumber || tenant.companyLandlinePhone || '').trim();
    if (!phone) {
      return res.json({ verified: false });
    }

    const digitsOnly = phone.replace(/\D/g, '');
    const formattedPhone = digitsOnly.length === 9 
      ? `+48${digitsOnly}` 
      : `+${digitsOnly}`;

    const status = await VoiceOutboundService.checkCallerIdVerificationStatus(formattedPhone);

    if (status.isVerified) {
      await prisma.tenant.update({
        where: { id: tenant.id },
        data: {
          companyLandlineVerified: true,
          companyLandlinePhone: formattedPhone
        }
      });
      console.log(`✅ [Telecom Verify] Numer ${formattedPhone} został pomyślnie zweryfikowany dla tenanta ${tenant.name}`);
      return res.json({ verified: true, phoneNumber: formattedPhone });
    }

    // Jeśli w bazie profilu był już oznaczony jako zweryfikowany
    if (tenant.companyLandlineVerified && tenant.companyLandlinePhone === formattedPhone) {
      return res.json({ verified: true, phoneNumber: formattedPhone });
    }

    return res.json({ verified: false, phoneNumber: formattedPhone });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ==========================================
// --- ASYSTENT INSTAGRAM (@asystent.ewa) ---
// ==========================================
import { instagramService } from './services/instagram/InstagramService';

// 1. Weryfikacja Webhooka Meta for Developers (GET /api/instagram/webhook)
app.get('/api/instagram/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === instagramService.verifyToken) {
    console.log('✅ [Instagram Webhook] Pomyślna weryfikacja subskrypcji Meta.');
    return res.status(200).send(challenge);
  }
  return res.status(403).send('Forbidden');
});

// 2. Odbiór zdarzeń z Webhooka Meta (POST /api/instagram/webhook)
app.post('/api/instagram/webhook', async (req, res) => {
  // Meta wymaga szybkiej odpowiedzi 200 OK
  res.status(200).send('EVENT_RECEIVED');
  try {
    await instagramService.handleWebhookPayload(req.body);
  } catch (err: any) {
    console.error('❌ [Instagram Webhook] Błąd przetwarzania zdarzenia:', err.message);
  }
});

// 3. Status konta i podgląd ostatnich publikacji (@asystent.ewa)
app.get('/api/instagram/status', async (req, res) => {
  try {
    const [profile, media] = await Promise.all([
      instagramService.getProfile(),
      instagramService.getRecentMedia(Number(req.query.limit) || 11),
    ]);
    return res.json({ success: true, autoSync: instagramService.getAutoSyncStatus(), profile, media });
  } catch (err: any) {
    const statusCode = err?.isAccessBlocked ? 503 : 500;
    return res.status(statusCode).json({
      success: false,
      error: err.message,
      isAccessBlocked: Boolean(err?.isAccessBlocked),
      autoSync: instagramService.getAutoSyncStatus(),
    });
  }
});

// 4. Aktywna synchronizacja i auto-odpowiedzi (Komentarze + DM na bazie EVA DEMO)
app.post('/api/instagram/sync', async (req, res) => {
  try {
    const dryRun = Boolean(req.body?.dryRun);
    const maxCommentReplies = req.body?.maxCommentReplies !== undefined ? Number(req.body.maxCommentReplies) : 5;
    const processDms = req.body?.processDms !== undefined ? Boolean(req.body.processDms) : true;

    const result = await instagramService.syncAndRespond({
      dryRun,
      maxCommentReplies,
      processDms,
    });
    return res.json({ success: true, ...result });
  } catch (err: any) {
    console.error('[Instagram Sync] Błąd:', err);
    return res.status(500).json({ error: err.message });
  }
});

// 5. Generowanie pojedynczej odpowiedzi Asystenta Ewa (DM lub Komentarz) na bazie wiedzy EVA DEMO
app.post('/api/instagram/generate-reply', async (req, res) => {
  try {
    const { message, mode, postCaption, authorUsername, history } = req.body || {};
    if (!message) {
      return res.status(400).json({ error: 'Pole message jest wymagane.' });
    }
    const reply = await instagramService.generateEvaReply(String(message), {
      mode: mode === 'comment' ? 'comment' : 'dm',
      postCaption,
      authorUsername,
      history,
    });
    return res.json({ success: true, reply });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ==========================================
// --- LIVE CALL COPILOT (Wspomaganie Rozmów na Żywo) ---
// ==========================================
import { copilotEngineService } from './services/voice/CopilotEngineService';

// 1. Rozpoczęcie sesji Copilota i inicjalizacja 2-Leg Call Bridge
app.post('/api/copilot/start-call', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(401).json({ error: 'Brak autoryzacji' });

    const { customerPhone, customerName, scenario } = req.body || {};
    if (!customerPhone) {
      return res.status(400).json({ error: 'Pole customerPhone jest wymagane' });
    }

    // Weryfikacja CLI: Ścieżka centrali automatycznej WYMAGA potwierdzonego i zweryfikowanego numeru stacjonarnego firmy
    const cleanLandline = (tenant.companyLandlinePhone || '').replace(/[\s\-\+]/g, '');
    const isConfirmed = Boolean(tenant.companyLandlineVerified && cleanLandline && cleanLandline !== '48343433088' && !cleanLandline.includes('343433088'));
    if (!isConfirmed) {
      return res.status(400).json({ 
        error: 'Ścieżka „Centrala automatyczna” jest zablokowana. Wprowadź i zweryfikuj numer stacjonarny firmy w Ustawieniach Asystenta (pakiety Osobisty Ekspert i B2B Premium) lub skorzystaj z trybu Konferencji telefonicznej.' 
      });
    }

    // Utwórz sesję w CopilotEngineService z wczytaniem 3-poziomowej Bazy Wiedzy FAQ
    const session = await copilotEngineService.createSession({
      tenantId: tenant.id,
      customerPhone,
      customerName,
      scenario,
      checklist: req.body?.checklist,
      mode: 'bridge'
    });

    // Uruchomienie mostka połączenia Twilio (Leg 1: Właściciel, Leg 2: Klient)
    const bridgeResult = await VoiceOutboundService.initiateCopilotBridge({
      sessionId: session.sessionId,
      tenantId: tenant.id,
      customerPhone,
      customerName
    });

    if (!bridgeResult.success) {
      console.error(`❌ [Copilot API] Bridge nie powiódł się: ${bridgeResult.error}`);
      return res.status(500).json({ error: bridgeResult.error || 'Nie udało się połączyć z operatorem telefonii Twilio.' });
    }

    if (bridgeResult.callSid) {
      session.callSid = bridgeResult.callSid;
    }

    return res.json({
      success: true,
      sessionId: session.sessionId,
      callSid: bridgeResult.callSid,
      status: 'bridging'
    });
  } catch (err: any) {
    console.error('❌ [Copilot API] Błąd uruchamiania Copilota:', err);
    return res.status(500).json({ error: err.message || 'Błąd inicjalizacji Copilota' });
  }
});

// 1b. Rozpoczęcie sesji Copilota w trybie Konferencji (Wariant A - Cichy Pasażer)
app.post('/api/copilot/start-conference', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(401).json({ error: 'Brak autoryzacji' });

    const { customerPhone, customerName, scenario, checklist } = req.body || {};
    if (!customerPhone) {
      return res.status(400).json({ error: 'Pole customerPhone jest wymagane' });
    }

    const session = await copilotEngineService.createSession({
      tenantId: tenant.id,
      customerPhone,
      customerName,
      scenario,
      checklist,
      mode: 'conference'
    });

    // Numer asystenta / centrali Twilio
    const assistantPhone = tenant.assignedPhoneNumber || process.env.TWILIO_CALLER_ID || '+48343433088';

    // Inicjacja połączenia z centrali do handlowca (Odwrócony Mostek - Inverted Conference Call)
    const confResult = await VoiceOutboundService.initiateCopilotConferenceCall({
      sessionId: session.sessionId,
      tenantId: tenant.id,
      customerPhone,
      customerName
    });

    if (confResult.callSid) {
      session.callSid = confResult.callSid;
    }

    console.log(`🎧 [Copilot API] Zainicjowano sesję odwróconej konferencji Copilota: ${session.sessionId} dla handlowca: ${tenant.phoneNumber} (Twilio Call SID: ${confResult.callSid || 'symulacja'})`);

    return res.json({
      success: true,
      sessionId: session.sessionId,
      callSid: confResult.callSid,
      assistantPhone,
      ownerPhone: tenant.phoneNumber,
      customerPhone,
      customerName: session.customerName,
      mode: 'conference'
    });
  } catch (err: any) {
    console.error('❌ [Copilot API] Błąd rejestracji konferencji Copilota:', err);
    return res.status(500).json({ error: err.message || 'Błąd inicjalizacji konferencji Copilota' });
  }
});

// 2. Pobranie stanu aktywnej sesji Copilota
app.get('/api/copilot/session/:id', async (req, res) => {
  try {
    const session = copilotEngineService.getSession(req.params.id);
    if (!session) return res.status(404).json({ error: 'Nie znaleziono sesji' });

    return res.json({
      sessionId: session.sessionId,
      customerName: session.customerName,
      customerPhone: session.customerPhone,
      checklist: session.checklist,
      activeBattlecard: session.activeBattlecard,
      battlecards: session.battlecards || [],
      isRepSpeaking: session.isRepSpeaking
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 2b. SSE (Server-Sent Events) strumień zdarzeń Copilota dla kokpitu PWA (niezawodny przez Firebase Hosting / Proxy)
app.get('/api/copilot/events', (req, res) => {
  const sessionId = req.query.sessionId as string;
  if (!sessionId) {
    return res.status(400).send('Missing sessionId');
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const unsubscribe = copilotEngineService.registerSseClient(sessionId, res);

  req.on('close', () => {
    unsubscribe();
  });
});

// 3. Zakończenie sesji Copilota (i natychmiastowe rozłączenie w Twilio z pobraniem szkicu AI)
app.post('/api/copilot/end-call', async (req, res) => {
  try {
    const { sessionId } = req.body || {};
    let draft = null;
    if (sessionId) {
      draft = await copilotEngineService.generateDraftSummary(sessionId);
      await copilotEngineService.endSession(sessionId);
    }
    return res.json({ success: true, draft });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 4. Zapisanie ustaleń po rozmowie w CRM (kartoteka klienta i pełny wpis w historii CallLog)
app.post('/api/copilot/save-summary', async (req, res) => {
  try {
    const tenant = await getContextTenant(req);
    if (!tenant) return res.status(401).json({ error: 'Brak autoryzacji' });

    const { customerPhone, customerName, notes, nextStepTask, nextStepDate, leadStage, callDurationSeconds, transcript } = req.body || {};
    if (!customerPhone) return res.status(400).json({ error: 'Brak numeru telefonu klienta' });

    const rawPhone = String(customerPhone).replace(/[\s\-\+]/g, '');
    const last9 = rawPhone.length >= 9 ? rawPhone.slice(-9) : rawPhone;

    // 1. Znajdź istniejącego klienta lub utwórz nowego
    let customer = await prisma.customer.findFirst({
      where: {
        tenantId: tenant.id,
        phone: { contains: last9 }
      }
    });

    const noteBody = notes ? notes.trim() : (nextStepTask ? `Kolejny krok: ${nextStepTask}` : 'Ukończono rozmowę handlową z Copilotem');
    const formattedNote = `[Rozmowa Copilot ${new Date().toLocaleDateString('pl-PL')}]: ${noteBody}${nextStepTask && notes ? `\nZadanie: ${nextStepTask} (${nextStepDate || 'wkrótce'})` : ''}`;

    if (customer) {
      const existingNotes = customer.notes ? `${customer.notes}\n\n` : '';
      const updatedTags = Array.from(new Set([...(customer.tags || []), '#copilot', ...(leadStage ? [`#${leadStage.toLowerCase()}`] : [])]));
      customer = await prisma.customer.update({
        where: { id: customer.id },
        data: {
          notes: `${existingNotes}${formattedNote}`,
          tags: updatedTags,
          lastVisitAt: new Date()
        }
      });
      console.log(`✅ [Copilot CRM] Zaktualizowano kartotekę klienta ${customer.name} (${customer.id})`);
    } else {
      customer = await prisma.customer.create({
        data: {
          tenantId: tenant.id,
          name: customerName || 'Nowy Klient Copilot',
          phone: customerPhone,
          notes: formattedNote,
          tags: ['#copilot', ...(leadStage ? [`#${leadStage.toLowerCase()}`] : [])],
          lastVisitAt: new Date()
        }
      });
      console.log(`✅ [Copilot CRM] Utworzono nową kartotekę klienta ${customer.name} (${customer.id})`);
    }

    // 2. Utwórz oficjalny rekord w tabeli CallLog (Historia połączeń)
    const duration = Number(callDurationSeconds) || 60;
    const summaryText = notes && notes.trim()
      ? `[Rozmowa Copilot] ${notes.trim()}` 
      : (nextStepTask 
          ? `[Rozmowa Copilot] Ustalenia: ${nextStepTask}` 
          : `[Rozmowa Copilot] Rozmowa z klientem ${customerName || customerPhone}.`);

    try {
      const newCallLog = await prisma.callLog.create({
        data: {
          tenantId: tenant.id,
          callerPhone: customerPhone,
          callerName: customerName || customer.name || 'Klient',
          callerRole: 'GUEST',
          durationSeconds: duration,
          status: 'COMPLETED',
          summary: summaryText,
          transcript: (typeof transcript === 'string' && transcript.trim().length > 0)
            ? sanitizeTranscriptPII(transcript.trim(), isPiiRedactionEnabledForTenant(tenant), [tenant.pinCode || '', tenant.confidentialPin || ''].filter(Boolean))
            : null,
          actionItems: nextStepTask ? `${nextStepTask}${nextStepDate ? ` (Termin: ${nextStepDate})` : ''}` : null,
          isProcessed: true,
          urgency: 'NORMAL'
        }
      });
      console.log(`✅ [Copilot CRM] Utworzono wpis CallLog w historii: ${newCallLog.id}`);
    } catch (logErr: any) {
      console.warn('⚠️ [Copilot CRM] Błąd zapisu wpisu CallLog:', logErr.message);
    }

    // 3. Jeśli zdefiniowano zadanie / kolejny krok, utwórz wpis Appointment jako contactLevel = 'TASK'
    if (nextStepTask) {
      try {
        const taskDate = nextStepDate ? new Date(nextStepDate) : new Date(Date.now() + 24 * 60 * 60 * 1000);
        const defaultService = await prisma.service.findFirst({ where: { tenantId: tenant.id } });
        if (defaultService) {
          await prisma.appointment.create({
            data: {
              tenantId: tenant.id,
              serviceId: defaultService.id,
              customerId: customer.id,
              customerName: customer.name,
              customerPhone: customer.phone,
              startTime: isNaN(taskDate.getTime()) ? new Date() : taskDate,
              endTime: new Date((isNaN(taskDate.getTime()) ? Date.now() : taskDate.getTime()) + 30 * 60 * 1000),
              status: 'confirmed',
              contactLevel: 'TASK',
              notes: nextStepTask,
              isProcessed: false
            }
          });
          console.log(`✅ [Copilot CRM] Utworzono zadanie CRM: "${nextStepTask}" na ${taskDate.toISOString()}`);
        }
      } catch (taskErr: any) {
        console.warn('[Copilot CRM] Ostrzeżenie przy tworzeniu zadania CRM:', taskErr.message);
      }
    }

    // 4. Oznacz wcześniejsze oczekujące wpisy CallLog dla tego numeru jako obsłużone
    try {
      await prisma.callLog.updateMany({
        where: {
          tenantId: tenant.id,
          callerPhone: { contains: last9 }
        },
        data: {
          isProcessed: true
        }
      });
    } catch (_) {}

    return res.json({ success: true, customer });
  } catch (err: any) {
    console.error('❌ [Copilot CRM] Błąd zapisu podsumowania:', err);
    return res.status(500).json({ error: err.message || 'Błąd zapisu podsumowania' });
  }
});




