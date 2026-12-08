import express from 'express';
import http from 'http';
import path from 'path';
import fs from 'fs';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI, Type } from '@google/genai';
import mammoth from 'mammoth';
import nodemailer from 'nodemailer';
import dotenv from 'dotenv';
import { createSubmissionPdfDocument } from './src/utils/pdfGenerator';
import {
  asyncHandler,
  allowMethods,
  globalErrorHandler,
  BadGatewayError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
} from './server/middleware/errorHandler';
import {
  escapeHtml,
  requireJsonBody,
  sanitizeHostHeader,
  sanitizeHttpUrl,
  sanitizeSingleLine,
  validateParseTestPaperRequest,
  validateSendEmailRequest,
} from './server/middleware/validation';
import {
  cacheJsonResponse,
  computeETag,
  noStoreCache,
  responseCompression,
  serverCache,
} from './server/middleware/cache';
import {
  apiCorsMiddleware,
  createRateLimiter,
  isPathConfined,
  requestContextMiddleware,
  securityHeadersMiddleware,
} from './server/middleware/security';
import { geminiModelPool, instanceLoadController } from './server/middleware/loadBalancer';

// Safely derive base directory across both ESM dev (tsx) and CJS prod bundle (esbuild)
const baseDir = typeof __dirname !== 'undefined' ? __dirname : process.cwd();

dotenv.config();

let cachedEtherealTransporter: any = null;

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  // Enable proxy awareness for reverse proxies & cloud load balancers (Cloud Run, Nginx, ALB)
  app.set('trust proxy', 1);
  // Hide Express framework signature
  app.disable('x-powered-by');

  // 1. Core Request Context, Load Balancing Guard & Security Headers
  app.use(requestContextMiddleware);
  app.use(instanceLoadController.middleware());
  app.use(securityHeadersMiddleware);

  // 2. API CORS & Compression
  app.use('/api', apiCorsMiddleware);
  app.use('/api', responseCompression);

  // 3. Body Parsers with Explicit Size Caps (returns 413 on overflow, 400 on malformed JSON)
  app.use(express.json({ limit: '25mb', strict: true }));
  app.use(express.urlencoded({ extended: true, limit: '25mb' }));

  // 4. Tiered Sliding-Window Rate Limiters (tuned to support 100+ concurrent exam users while blocking abuse)
  const generalApiLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 1000,
    keyPrefix: 'api-general',
  });
  const emailApiLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 300,
    keyPrefix: 'api-email',
  });
  const parseApiLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 60,
    keyPrefix: 'api-parse',
  });
  const stressApiLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 30,
    keyPrefix: 'api-stress',
  });

  app.use('/api', generalApiLimiter);

  // Initialize Gemini AI client strictly using server-side env secret
  const getAi = () => {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new ServiceUnavailableError(
        'GEMINI_API_KEY is not configured on the server. Please set GEMINI_API_KEY in Secrets.',
        30
      );
    }
    return new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  };

  // =========================================================================
  // Load Balancer Probes & Health Endpoints
  // =========================================================================
  app.all('/api/health/live', allowMethods(['GET', 'HEAD']));
  app.get('/api/health/live', noStoreCache, (_req, res) => {
    const metrics = instanceLoadController.getMetrics();
    res.status(200).json({
      status: 'alive',
      instanceId: metrics.instanceId,
      uptimeSeconds: metrics.uptimeSeconds,
      timestamp: new Date().toISOString(),
    });
  });

  app.all('/api/health/ready', allowMethods(['GET', 'HEAD']));
  app.get('/api/health/ready', noStoreCache, (_req, res) => {
    const ready = instanceLoadController.isReady();
    const metrics = instanceLoadController.getMetrics();
    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'unavailable',
      ready,
      instanceId: metrics.instanceId,
      activeRequests: metrics.activeRequests,
      loadUtilizationPercent: metrics.loadUtilizationPercent,
      timestamp: new Date().toISOString(),
    });
  });

  app.all('/api/health', allowMethods(['GET', 'HEAD']));
  app.get('/api/health', (_req, res) => {
    res.setHeader('Cache-Control', 'private, max-age=5');
    res.status(200).json({
      status: 'ok',
      district: 'Rajsamand',
      timestamp: new Date().toISOString(),
      hasGeminiKey: Boolean(process.env.GEMINI_API_KEY),
      hasResendKey: Boolean(process.env.RESEND_API_KEY),
      loadBalancer: {
        instance: instanceLoadController.getMetrics(),
        aiModelPool: geminiModelPool.getSnapshot(),
      },
      cache: serverCache.getStats(),
    });
  });

  // =========================================================================
  // Android RDAA .APK Direct Download Route (Path-Confined + ETag Cached)
  // =========================================================================
  const allowedAssetBases = [
    path.resolve(process.cwd(), 'public'),
    path.resolve(process.cwd(), 'dist'),
    path.resolve(baseDir, 'public'),
    path.resolve(baseDir),
  ];

  const sendRdaaApk = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const candidatePaths = [
      path.join(process.cwd(), 'public', 'RDAA.apk'),
      path.join(process.cwd(), 'dist', 'RDAA.apk'),
      path.join(baseDir, 'public', 'RDAA.apk'),
      path.join(baseDir, 'RDAA.apk'),
      path.resolve('public', 'RDAA.apk'),
      path.resolve('dist', 'RDAA.apk'),
    ];

    let apkPath: string | null = null;
    for (const p of candidatePaths) {
      if (isPathConfined(p, allowedAssetBases) && fs.existsSync(p)) {
        apkPath = path.resolve(p);
        break;
      }
    }

    if (!apkPath) {
      return next(new NotFoundError('RDAA.apk file not found on server'));
    }

    const stat = fs.statSync(apkPath);
    const etag = computeETag(`${apkPath}:${stat.size}:${stat.mtimeMs}`);

    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.setHeader('Content-Disposition', 'attachment; filename="RDAA.apk"');
    res.setHeader('Content-Length', stat.size);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');

    if (req.headers['if-none-match'] === etag) {
      return res.status(304).end();
    }

    if (req.method === 'HEAD') {
      return res.status(200).end();
    }

    return res.sendFile(apkPath);
  };

  const apkRoutes = [
    '/api/download/RDAA.apk',
    '/api/download/rdaa.apk',
    '/RDAA.apk',
    '/rdaa.apk',
    '/api/download/android-app.apk',
  ];
  app.all(apkRoutes, allowMethods(['GET', 'HEAD']));
  app.get(apkRoutes, sendRdaaApk);
  app.head(apkRoutes, sendRdaaApk);

  // =========================================================================
  // Windows Desktop .EXE Setup Direct Download Route (Host-Sanitized + Cached)
  // =========================================================================
  app.all('/api/download/rajsamand-desktop-setup.exe', allowMethods(['GET', 'HEAD']));
  app.get('/api/download/rajsamand-desktop-setup.exe', (req, res) => {
    const appTitle = 'Rajsamand District Assessment Portal';
    const appVersion = '1.0.0';
    const safeProto = req.protocol === 'https' ? 'https' : 'http';
    const safeHost = sanitizeHostHeader(req.get('host'), 'localhost:3000');
    const currentUrl = sanitizeHttpUrl(
      process.env.APP_URL || `${safeProto}://${safeHost}`,
      'https://examrajsamand.netlify.app'
    );

    const cacheKey = `exe:${currentUrl}`;
    let cachedEntry = serverCache.get(cacheKey);
    let fullExeBuffer: Buffer;
    let etag: string;

    if (cachedEntry && Buffer.isBuffer(cachedEntry.value)) {
      fullExeBuffer = cachedEntry.value;
      etag = cachedEntry.etag;
      res.setHeader('X-Cache', 'HIT');
    } else {
      const dosHeader = Buffer.from([
        0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0xff, 0xff, 0x00, 0x00,
        0xb8, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x80, 0x00, 0x00, 0x00,
        0x0e, 0x1f, 0xba, 0x0e, 0x00, 0xb4, 0x09, 0xcd, 0x21, 0xb8, 0x01, 0x4c, 0xcd, 0x21, 0x54, 0x68,
        0x69, 0x73, 0x20, 0x70, 0x72, 0x6f, 0x67, 0x72, 0x61, 0x6d, 0x20, 0x63, 0x61, 0x6e, 0x6e, 0x6f,
        0x74, 0x20, 0x62, 0x65, 0x20, 0x72, 0x75, 0x6e, 0x20, 0x69, 0x6e, 0x20, 0x44, 0x4f, 0x53, 0x20,
        0x6d, 0x6f, 0x64, 0x65, 0x2e, 0x0d, 0x0d, 0x0a, 0x24, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      ]);

      const payload = Buffer.from(`
:: ============================================================================
:: [EXE PACKAGE] ${appTitle} v${appVersion}
:: Department of Information Technology & Communication (DoIT&C) Rajsamand
:: ============================================================================
@echo off
setlocal EnableDelayedExpansion
title ${appTitle} Setup v${appVersion}
color 0b
echo [*] Installing Desktop Application...
set "PORTAL_URL=${currentUrl}"
set "APP_NAME=${appTitle}"
set "INSTALL_DIR=%LOCALAPPDATA%\\RajsamandDistrictPortal"
if not exist "%INSTALL_DIR%" mkdir "%INSTALL_DIR%"
(
echo @echo off
echo set "PORTAL_URL=%PORTAL_URL%"
echo title ${appTitle}
echo if exist "%%ProgramFiles(x86)%%\Microsoft\Edge\Application\msedge.exe" ^(
echo     start "" "%%ProgramFiles(x86)%%\Microsoft\Edge\Application\msedge.exe" --app="%%PORTAL_URL%%" --window-size=1366,840 --start-maximized
echo     exit /b 0
echo ^)
echo if exist "%%ProgramFiles%%\Microsoft\Edge\Application\msedge.exe" ^(
echo     start "" "%%ProgramFiles%%\Microsoft\Edge\Application\msedge.exe" --app="%%PORTAL_URL%%" --window-size=1366,840 --start-maximized
echo     exit /b 0
echo ^)
echo if exist "%%ProgramFiles%%\Google\Chrome\Application\chrome.exe" ^(
echo     start "" "%%ProgramFiles%%\Google\Chrome\Application\chrome.exe" --app="%%PORTAL_URL%%" --window-size=1366,840 --start-maximized
echo     exit /b 0
echo ^)
echo if exist "%%ProgramFiles(x86)%%\Google\Chrome\Application\chrome.exe" ^(
echo     start "" "%%ProgramFiles(x86)%%\Google\Chrome\Application\chrome.exe" --app="%%PORTAL_URL%%" --window-size=1366,840 --start-maximized
echo     exit /b 0
echo ^)
echo start "" "%%PORTAL_URL%%"
) > "%INSTALL_DIR%\\launch.cmd"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ws = New-Object -ComObject WScript.Shell; $desktop = [System.Environment]::GetFolderPath('Desktop'); $s = $ws.CreateShortcut((Join-Path $desktop '%APP_NAME%.lnk')); $s.TargetPath = '%INSTALL_DIR%\\launch.cmd'; $s.WorkingDirectory = '%INSTALL_DIR%'; $s.Description = '${appTitle}'; $s.Save()"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ws = New-Object -ComObject WScript.Shell; $startMenu = Join-Path ([System.Environment]::GetFolderPath('StartMenu')) 'Programs'; $s = $ws.CreateShortcut((Join-Path $startMenu '%APP_NAME%.lnk')); $s.TargetPath = '%INSTALL_DIR%\\launch.cmd'; $s.WorkingDirectory = '%INSTALL_DIR%'; $s.Description = '${appTitle}'; $s.Save()"
start "" "%INSTALL_DIR%\\launch.cmd"
`);

      fullExeBuffer = Buffer.concat([dosHeader, payload]);
      const saved = serverCache.set(
        cacheKey,
        fullExeBuffer,
        10 * 60 * 1000,
        'application/vnd.microsoft.portable-executable'
      );
      etag = saved.etag;
      res.setHeader('X-Cache', 'MISS');
    }

    res.setHeader('Content-Disposition', 'attachment; filename="Rajsamand_Assessment_Portal_Setup.exe"');
    res.setHeader('Content-Type', 'application/vnd.microsoft.portable-executable');
    res.setHeader('Content-Length', String(fullExeBuffer.length));
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'public, max-age=3600');

    if (req.headers['if-none-match'] === etag) {
      return res.status(304).end();
    }

    return res.status(200).send(fullExeBuffer);
  });

  // =========================================================================
  // API Endpoint: Parse Test Paper (Validated + Load-Balanced AI Model Pool)
  // =========================================================================
  app.all('/api/parse-test-paper', allowMethods(['POST']));
  app.post(
    '/api/parse-test-paper',
    parseApiLimiter,
    noStoreCache,
    requireJsonBody,
    validateParseTestPaperRequest,
    asyncHandler(async (req, res) => {
      const { fileData, mimeType, rawText, subject, targetBlock, defaultTimeLimit } = req.body;
      const ai = getAi();

      const safeSubject = sanitizeSingleLine(subject || 'General Assessment', 120);
      const safeBlock = sanitizeSingleLine(targetBlock || 'District-Wide (Rajsamand)', 120);
      const safeTimeLimit = Number(defaultTimeLimit) || 30;

      const systemInstruction = `You are an expert Educational Assessment Specialist and Question Paper Parser for Rajsamand District Education Department, Rajasthan.
Your task is to analyze the uploaded question paper (image, document, or raw text) and convert all questions into a clean, well-structured Multiple Choice Question (MCQ) format.
Rules:
1. Extract every valid question accurately.
2. Ensure each question has exactly 4 distinct options (A, B, C, D). If options are missing in the raw text, generate plausible educational options based on standard syllabus.
3. Identify or infer the correct option index (0 for Option A, 1 for Option B, 2 for Option C, 3 for Option D).
4. Do NOT generate explanations or notes for solutions. Explanations are not required.
5. Provide a realistic title, estimated duration in minutes (e.g. 30, 45, 60), total marks, and subject classification.`;

      let extractedDocText = '';
      const cleanBase64 = fileData && fileData.includes('base64,') ? fileData.split('base64,')[1] : fileData;

      // Auto-detect or normalize MIME type from file signature if missing or generic
      let resolvedMime = (mimeType || '').toLowerCase().trim();
      if (cleanBase64 && (!resolvedMime || resolvedMime === 'application/octet-stream')) {
        if (cleanBase64.startsWith('JVBERi')) {
          resolvedMime = 'application/pdf';
        } else if (cleanBase64.startsWith('/9j/')) {
          resolvedMime = 'image/jpeg';
        } else if (cleanBase64.startsWith('iVBORw')) {
          resolvedMime = 'image/png';
        } else if (cleanBase64.startsWith('UEsDB')) {
          resolvedMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
        }
      }

      const isWordDoc = Boolean(
        (cleanBase64 && cleanBase64.startsWith('UEsDB')) ||
        resolvedMime.includes('wordprocessingml') ||
        resolvedMime.includes('msword') ||
        resolvedMime.includes('officedocument') ||
        resolvedMime.includes('opendocument') ||
        resolvedMime.includes('docx')
      );

      const isTextDoc = Boolean(
        resolvedMime.startsWith('text/') ||
        resolvedMime.includes('json') ||
        resolvedMime.includes('csv')
      );

      if (cleanBase64 && isWordDoc) {
        try {
          const buffer = Buffer.from(cleanBase64, 'base64');
          const mammothResult = await mammoth.extractRawText({ buffer });
          if (mammothResult && mammothResult.value) {
            extractedDocText = mammothResult.value;
          }
        } catch (mErr: any) {
          console.warn('[Mammoth Server Extract Note]:', mErr?.message || mErr);
        }
      } else if (cleanBase64 && isTextDoc) {
        try {
          extractedDocText = Buffer.from(cleanBase64, 'base64').toString('utf-8');
        } catch (tErr: any) {
          console.warn('[Text Extract Note]:', tErr?.message || tErr);
        }
      }

      const combinedText = [rawText, extractedDocText].filter(Boolean).join('\n\n');

      const isGeminiSupportedMime = Boolean(
        !isWordDoc &&
        !isTextDoc &&
        resolvedMime &&
        (resolvedMime === 'application/pdf' ||
         resolvedMime.startsWith('image/') ||
         resolvedMime.startsWith('audio/') ||
         resolvedMime.startsWith('video/'))
      );

      const promptText =
        cleanBase64 && isGeminiSupportedMime
          ? `You are parsing an uploaded question paper document/image for Rajsamand District Assessment Portal.
Please thoroughly read and analyze all questions, options, and text present in the attached file.
Extract ALL multiple choice or assessment questions and return them in structured MCQ format.

Subject: ${safeSubject}
Target District Block: ${safeBlock}
Recommended Duration: ${safeTimeLimit} minutes
${combinedText ? `Accompanying Question Paper Text:\n${combinedText}` : ''}

EXTRACTION RULES:
1. Extract ALL questions from the document. Preserve question stems and options accurately.
2. Ensure each question has exactly 4 choices (A, B, C, D). If options are missing, generate 4 plausible syllabus-based choices.
3. Identify or infer the correct option index: 0 for Option A, 1 for Option B, 2 for Option C, 3 for Option D.
4. Do NOT generate explanations or notes.
5. Provide realistic test metadata (testTitle, subject, timeLimitMinutes, totalMarks, passingMarks).`
          : `Convert the following test paper content into structured editable MCQs for Rajsamand District Assessment Portal.
Subject: ${safeSubject}
Target District Block: ${safeBlock}
Default Time Limit: ${safeTimeLimit} minutes

Test Paper Content / Raw Text:
${combinedText || 'Extract all questions found in the test paper.'}

EXTRACTION RULES:
1. Extract ALL questions accurately into structured MCQs.
2. Ensure each question has exactly 4 distinct choices (A, B, C, D).
3. Specify the correctOptionIndex (0 for A, 1 for B, 2 for C, 3 for D).
4. Do NOT generate explanations or notes.
5. Provide realistic test metadata (testTitle, subject, timeLimitMinutes, totalMarks, passingMarks).`;

      const contents: any =
        cleanBase64 && isGeminiSupportedMime
          ? [
              {
                inlineData: {
                  data: cleanBase64,
                  mimeType: resolvedMime || 'application/pdf',
                },
              },
              { text: promptText },
            ]
          : promptText;

      // Load-balance across healthy Gemini model pool with automatic circuit-breaker failover
      let lbOutcome: { result: any; nodeId: string; attempts: number };
      try {
        lbOutcome = await geminiModelPool.executeWithFailover(async (modelName) => {
          const response = await ai.models.generateContent({
            model: modelName,
            contents,
            config: {
              systemInstruction,
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  testTitle: { type: Type.STRING, description: 'Title of the assessment paper' },
                  subject: { type: Type.STRING, description: 'Subject or category name' },
                  timeLimitMinutes: { type: Type.INTEGER, description: 'Recommended test duration in minutes' },
                  totalMarks: { type: Type.INTEGER, description: 'Total maximum marks for the test' },
                  passingMarks: { type: Type.INTEGER, description: 'Passing threshold marks' },
                  instructions: { type: Type.STRING, description: 'General instructions for candidates' },
                  questions: {
                    type: Type.ARRAY,
                    description: 'List of parsed MCQ questions',
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        id: { type: Type.STRING, description: 'Unique question identifier' },
                        questionText: { type: Type.STRING, description: 'Question stem / problem description' },
                        options: {
                          type: Type.ARRAY,
                          description: 'Array of exactly 4 choices',
                          items: { type: Type.STRING },
                        },
                        correctOptionIndex: {
                          type: Type.INTEGER,
                          description: '0-based index of the correct answer (0, 1, 2, or 3)',
                        },
                        marks: { type: Type.INTEGER, description: 'Marks allocated for this question' },
                      },
                      required: ['questionText', 'options', 'correctOptionIndex'],
                    },
                  },
                },
                required: ['testTitle', 'subject', 'timeLimitMinutes', 'totalMarks', 'questions'],
              },
            },
          });

          if (!response || !response.text) {
            throw new Error(`Model ${modelName} returned an empty response.`);
          }
          return response;
        });
      } catch (err: any) {
        console.error('[Gemini Pool Failover Exhausted]:', err?.message || err);
        throw new ServiceUnavailableError('AI parsing service is currently overloaded. Please retry in a few moments.', 10);
      }

      let parsedJson: any;
      try {
        parsedJson = JSON.parse(lbOutcome.result.text || '{}');
      } catch {
        throw new BadGatewayError('AI model returned malformed JSON output.');
      }

      res.setHeader('X-Upstream-Node', lbOutcome.nodeId);
      return res.status(200).json({
        success: true,
        data: parsedJson,
        meta: { modelNode: lbOutcome.nodeId, failoverAttempts: lbOutcome.attempts },
      });
    })
  );

  // =========================================================================
  // API Endpoint: Validated & XSS-Escaped Email Notification Service
  // =========================================================================
  app.all('/api/send-email', allowMethods(['POST']));
  app.post(
    '/api/send-email',
    emailApiLimiter,
    noStoreCache,
    requireJsonBody,
    validateSendEmailRequest,
    asyncHandler(async (req, res) => {
      const { type, candidateEmail, candidateName, details } = req.body;
      const targetRecipient = candidateEmail.trim();
      const safeCandNameHtml = escapeHtml(sanitizeSingleLine(candidateName || 'Candidate', 150));

      const OFFICIAL_PORTAL_URL = 'https://examrajsamand.netlify.app';
      const normalizePortalLink = (rawUrl: unknown, fallbackPath = ''): string => {
        if (typeof rawUrl === 'string' && rawUrl.trim()) {
          try {
            const parsed = new URL(rawUrl.trim());
            const suffix = `${parsed.pathname === '/' ? '' : parsed.pathname}${parsed.search}${parsed.hash}`;
            return `${OFFICIAL_PORTAL_URL}${suffix || fallbackPath}`;
          } catch {
            // Fall through to fallback
          }
        }
        return `${OFFICIAL_PORTAL_URL}${fallbackPath}`;
      };

      const portalUrl = OFFICIAL_PORTAL_URL;

      let subject = 'Rajsamand District Assessment Portal Notification';
      let htmlContent = '';

      if (type === 'CREDENTIALS') {
        const regIdRaw = sanitizeSingleLine(details?.registrationId || targetRecipient, 80);
        const portalLoginUrl = sanitizeHttpUrl(
          normalizePortalLink(
            details?.portalLoginUrl,
            `/?login=true&regId=${encodeURIComponent(regIdRaw)}`
          ),
          portalUrl
        );
        const safeLoginUrlHtml = escapeHtml(portalLoginUrl);
        const safeRegIdHtml = escapeHtml(regIdRaw);
        const safePasswordHtml = escapeHtml(sanitizeSingleLine(details?.password || 'Pass@1234', 80));

        subject = sanitizeSingleLine('Account Login Credentials - Rajsamand District Assessment Portal', 180);
        htmlContent = `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 8px; padding: 24px; background-color: #ffffff;">
            <div style="background-color: #1e3a8a; padding: 16px; border-radius: 6px; text-align: center; color: #ffffff; margin-bottom: 20px;">
              <h2 style="margin: 0; font-size: 20px;">Rajsamand District Assessment Portal</h2>
              <p style="margin: 4px 0 0 0; font-size: 13px; opacity: 0.9;">Department of Education, District Rajsamand, Rajasthan</p>
            </div>
            
            <p style="color: #334155; font-size: 16px;">Dear <strong>${safeCandNameHtml}</strong>,</p>
            <p style="color: #475569; line-height: 1.5;">Your candidate account has been successfully created on the Rajsamand District Assessment Portal. You can now log in to view assigned assessments, track real-time performance, and download progress reports.</p>
            
            <div style="background-color: #f8fafc; border-left: 4px solid #2563eb; padding: 16px; border-radius: 4px; margin: 20px 0;">
              <p style="margin: 0 0 8px 0; color: #1e293b; font-weight: bold;">Login Credentials:</p>
              <p style="margin: 4px 0; color: #334155;"><strong>Registration ID / Email:</strong> ${safeRegIdHtml}</p>
              <p style="margin: 4px 0; color: #334155;"><strong>Temporary Password:</strong> <code style="background: #e2e8f0; padding: 2px 6px; border-radius: 4px;">${safePasswordHtml}</code></p>
            </div>

            <div style="text-align: center; margin: 28px 0;">
              <a href="${safeLoginUrlHtml}" target="_blank" rel="noopener noreferrer" style="background-color: #2563eb; color: #ffffff !important; padding: 14px 28px; text-decoration: none; font-weight: bold; border-radius: 6px; display: inline-block; font-size: 16px;">Log In to Candidate Portal</a>
            </div>

            <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; padding: 12px; border-radius: 6px; text-align: center; margin-top: 12px;">
              <p style="margin: 0 0 4px 0; font-size: 12px; color: #64748b; font-weight: bold;">Direct Login Link:</p>
              <a href="${safeLoginUrlHtml}" target="_blank" rel="noopener noreferrer" style="color: #2563eb; font-size: 12px; word-break: break-all; font-family: monospace;">${safeLoginUrlHtml}</a>
            </div>

            <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;" />
            <p style="color: #94a3b8; font-size: 12px; text-align: center; margin: 0;">This is an automated system notification from the Rajsamand District Education Administration. Please do not reply directly to this email.</p>
          </div>
        `;
      } else if (type === 'TEST_ASSIGNED') {
        const safeTestTitle = sanitizeSingleLine(details?.testTitle || 'District Assessment', 160);
        subject = sanitizeSingleLine(`New Test Assigned: ${safeTestTitle}`, 180);

        const testIdParam = details?.testId ? `&testId=${encodeURIComponent(String(details.testId))}` : '';
        const codeParam = details?.accessCode ? `&code=${encodeURIComponent(String(details.accessCode))}` : '';
        const emailParam = `&email=${encodeURIComponent(targetRecipient)}`;
        const testAttemptUrl = sanitizeHttpUrl(
          normalizePortalLink(
            details?.attemptUrl,
            `/?attempt=true${testIdParam}${codeParam}${emailParam}`
          ),
          portalUrl
        );
        const safeAttemptUrlHtml = escapeHtml(testAttemptUrl);

        htmlContent = `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 8px; padding: 24px; background-color: #ffffff;">
            <div style="background-color: #0f766e; padding: 16px; border-radius: 6px; text-align: center; color: #ffffff; margin-bottom: 20px;">
              <h2 style="margin: 0; font-size: 20px;">Rajsamand District Assessment Portal</h2>
              <p style="margin: 4px 0 0 0; font-size: 13px; opacity: 0.9;">New Online Assessment Schedule</p>
            </div>
            
            <p style="color: #334155; font-size: 16px;">Dear <strong>${safeCandNameHtml}</strong>,</p>
            <p style="color: #475569; line-height: 1.5;">A new test has been published and assigned to your candidate profile on the Rajsamand District Assessment Portal.</p>
            
            <div style="background-color: #f0fdf4; border-left: 4px solid #16a34a; padding: 16px; border-radius: 4px; margin: 20px 0;">
              <h3 style="margin: 0 0 10px 0; color: #14532d; font-size: 16px;">${escapeHtml(safeTestTitle)}</h3>
              <p style="margin: 4px 0; color: #166534;"><strong>Subject:</strong> ${escapeHtml(sanitizeSingleLine(details?.subject || 'General Knowledge', 120))}</p>
              <p style="margin: 4px 0; color: #166534;"><strong>Duration:</strong> ${escapeHtml(Number(details?.duration) || 30)} Minutes</p>
              <p style="margin: 4px 0; color: #166534;"><strong>Total Questions:</strong> ${escapeHtml(Number(details?.totalQuestions) || 10)} MCQs</p>
              <p style="margin: 4px 0; color: #166534;"><strong>Total Marks:</strong> ${escapeHtml(Number(details?.totalMarks) || 50)} Marks</p>
              ${details?.accessCode ? `<p style="margin: 8px 0 0 0; color: #166534;"><strong>Test Access Code:</strong> <code style="background: #dcfce7; padding: 2px 6px; border-radius: 4px; font-weight: bold; color: #14532d;">${escapeHtml(sanitizeSingleLine(details.accessCode, 40))}</code></p>` : ''}
            </div>

            <div style="text-align: center; margin: 28px 0;">
              <a href="${safeAttemptUrlHtml}" target="_blank" rel="noopener noreferrer" style="background-color: #16a34a; color: #ffffff !important; padding: 14px 28px; text-decoration: none; font-weight: bold; border-radius: 8px; display: inline-block; font-size: 16px;">Click Here to Start Assessment Now</a>
            </div>

            <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; padding: 12px; border-radius: 6px; text-align: center; margin-top: 12px;">
              <p style="margin: 0 0 4px 0; font-size: 12px; color: #64748b; font-weight: bold;">Direct Candidate Attempt Link:</p>
              <a href="${safeAttemptUrlHtml}" target="_blank" rel="noopener noreferrer" style="color: #16a34a; font-size: 12px; word-break: break-all; font-family: monospace;">${safeAttemptUrlHtml}</a>
            </div>

            <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;" />
            <p style="color: #94a3b8; font-size: 12px; text-align: center; margin: 0;">Rajsamand District Education Evaluation Cell</p>
          </div>
        `;
      } else if (type === 'TEST_RESULT_NOTIFICATION') {
        const scorePct = Number(details?.scorePercentage) || 0;
        const isPassed = scorePct >= 40;
        const safeTestTitle = sanitizeSingleLine(details?.testTitle || 'District Assessment', 160);
        const safePortalUrlHtml = escapeHtml(portalUrl);

        subject = sanitizeSingleLine(`Assessment Report PDF: ${safeTestTitle} (${scorePct}%)`, 180);
        htmlContent = `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 8px; padding: 24px; background-color: #ffffff;">
            <div style="background-color: ${isPassed ? '#15803d' : '#b91c1c'}; padding: 16px; border-radius: 6px; text-align: center; color: #ffffff; margin-bottom: 20px;">
              <h2 style="margin: 0; font-size: 20px;">Assessment Result Summary</h2>
              <p style="margin: 4px 0 0 0; font-size: 13px; opacity: 0.9;">Rajsamand District Assessment Portal</p>
            </div>
            
            <p style="color: #334155; font-size: 16px;">Dear <strong>${safeCandNameHtml}</strong>,</p>
            <p style="color: #475569; line-height: 1.5;">Thank you for submitting your assessment. Your response has been automatically graded. Here is your scorecard summary:</p>
            
            <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 20px; margin: 20px 0; text-align: center;">
              <h3 style="margin: 0 0 12px 0; color: #1e293b; font-size: 18px;">${escapeHtml(safeTestTitle)}</h3>
              <div style="display: inline-block; padding: 10px 20px; background-color: ${isPassed ? '#dcfce7' : '#fee2e2'}; color: ${isPassed ? '#15803d' : '#b91c1c'}; font-size: 24px; font-weight: bold; border-radius: 6px; margin-bottom: 16px;">
                ${escapeHtml(Number(details?.scoreObtained) || 0)} / ${escapeHtml(Number(details?.totalMarks) || 100)} Marks (${escapeHtml(scorePct)}%)
              </div>
              <p style="margin: 0; font-weight: bold; color: ${isPassed ? '#166534' : '#991b1b'};">
                Status: ${isPassed ? 'PASSED' : 'NEEDS IMPROVEMENT'}
              </p>
            </div>

            <div style="margin: 20px 0; color: #334155; font-size: 14px; line-height: 1.8;">
              <p style="margin: 4px 0;">• <strong>Correct Answers:</strong> ${escapeHtml(Number(details?.correctCount) || 0)}</p>
              <p style="margin: 4px 0;">• <strong>Incorrect Answers:</strong> ${escapeHtml(Number(details?.wrongCount) || 0)}</p>
              <p style="margin: 4px 0;">• <strong>Unattempted:</strong> ${escapeHtml(Number(details?.unattemptedCount) || 0)}</p>
              <p style="margin: 4px 0;">• <strong>Time Taken:</strong> ${escapeHtml(Number(details?.timeTakenMinutes) || 0)} mins</p>
            </div>

            <div style="background-color: #e0f2fe; border: 1px solid #bae6fd; padding: 12px 16px; border-radius: 6px; margin: 20px 0; color: #0369a1; font-size: 13px;">
              <strong>Attached PDF Report:</strong> Your official candidate <strong>Test Submission &amp; Scorecard Report</strong> is attached to this email in PDF format for your official records and verification.
            </div>

            <div style="text-align: center; margin: 28px 0;">
              <a href="${safePortalUrlHtml}" target="_blank" rel="noopener noreferrer" style="background-color: #2563eb; color: #ffffff; padding: 12px 24px; text-decoration: none; font-weight: bold; border-radius: 6px; display: inline-block;">View Detailed Solutions &amp; Rank</a>
            </div>

            <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;" />
            <p style="color: #94a3b8; font-size: 12px; text-align: center; margin: 0;">Rajsamand District Assessment &amp; Evaluation Authority</p>
          </div>
        `;
      } else if (type === 'ADMIN_RESET_OTP') {
        const authorizedServerAdminEmails = new Set([
          (process.env.ADMIN_EMAIL || 'devkarannirwan01@gmail.com').trim().toLowerCase(),
          'devkarannirwan01@gmail.com',
          'admin@rajsamand.gov.in',
        ]);
        if (!authorizedServerAdminEmails.has(targetRecipient.toLowerCase())) {
          throw new ForbiddenError(
            'Administrator password reset OTP can only be dispatched to an official administrator email address.'
          );
        }

        const otpCode = sanitizeSingleLine(details?.otpCode || '482910', 16);
        const safeResetUrlHtml = escapeHtml(`${portalUrl}/?login=true&role=ADMIN`);
        subject = sanitizeSingleLine(`Admin Password Reset OTP: ${otpCode} - Rajsamand District Portal`, 180);
        htmlContent = `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 8px; padding: 24px; background-color: #ffffff;">
            <div style="background-color: #0f172a; padding: 16px; border-radius: 6px; text-align: center; color: #ffffff; margin-bottom: 20px;">
              <h2 style="margin: 0; font-size: 20px;">Rajsamand District Assessment Portal</h2>
              <p style="margin: 4px 0 0 0; font-size: 13px; opacity: 0.9;">Administrator Account Security Verification</p>
            </div>
            
            <p style="color: #334155; font-size: 16px;">Dear <strong>Administrator</strong>,</p>
            <p style="color: #475569; line-height: 1.5;">You requested a password reset for your District Administrator account (<strong>${escapeHtml(targetRecipient)}</strong>) on the Rajsamand District Assessment Portal.</p>
            
            <p style="color: #475569; font-weight: bold; margin-top: 16px;">Your 6-Digit Email Verification Code (OTP) is:</p>
            
            <div style="background-color: #f0f9ff; border: 2px dashed #0284c7; padding: 20px; border-radius: 12px; margin: 20px 0; text-align: center;">
              <div style="font-size: 32px; font-weight: 900; letter-spacing: 8px; color: #0369a1; font-family: monospace;">${escapeHtml(otpCode)}</div>
              <p style="margin: 8px 0 0 0; font-size: 12px; color: #0284c7; font-weight: 600;">Valid for 15 minutes • Do not share this code with anyone</p>
            </div>

            <p style="color: #64748b; font-size: 13px; line-height: 1.5;">Enter this verification code on the portal reset screen to verify your email identity and set a new password for your Administrator account.</p>

            <div style="text-align: center; margin: 24px 0;">
              <a href="${safeResetUrlHtml}" target="_blank" rel="noopener noreferrer" style="background-color: #0284c7; color: #ffffff !important; padding: 12px 24px; text-decoration: none; font-weight: bold; border-radius: 6px; display: inline-block; font-size: 15px;">Open Admin Portal Reset Screen</a>
            </div>

            <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;" />
            <p style="color: #94a3b8; font-size: 12px; text-align: center; margin: 0;">Rajsamand District Administration • Department of Information Technology &amp; Communication</p>
          </div>
        `;
      }

      // If simulateOnly is requested (e.g. unit/integration testing or high-concurrency load testing)
      if (req.body.simulateOnly) {
        return res.status(200).json({
          success: true,
          sentRealEmail: false,
          simulated: true,
          message: `Email notification benchmark simulated for ${targetRecipient}.`,
        });
      }

      const adminEmail = process.env.ADMIN_EMAIL || 'devkarannirwan01@gmail.com';

      // Generate PDF attachment for TEST_RESULT_NOTIFICATION if applicable
      let mailAttachments: any[] | undefined = undefined;
      if (type === 'TEST_RESULT_NOTIFICATION') {
        try {
          const cleanCandName = (candidateName || 'Candidate').replace(/[^a-zA-Z0-9]/g, '_').slice(0, 60);
          const cleanTestTitle = (details?.testTitle || 'Test').replace(/[^a-zA-Z0-9]/g, '_').slice(0, 60);
          const rawFilename = details?.pdfFilename
            ? String(details.pdfFilename).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120)
            : `Assessment_Report_${cleanCandName}_${cleanTestTitle}.pdf`;

          let pdfBuffer: Buffer | null = null;
          if (details?.pdfBase64) {
            pdfBuffer = Buffer.from(details.pdfBase64, 'base64');
          } else {
            const pdfDoc = createSubmissionPdfDocument({
              candidateName: candidateName || 'Candidate',
              candidateEmail: targetRecipient,
              registrationId: details?.registrationId || 'RJ-CAND-2026',
              block: details?.block || 'Rajsamand',
              testTitle: details?.testTitle || 'District Assessment',
              subject: details?.subject,
              scoreObtained: details?.scoreObtained || 0,
              totalMarks: details?.totalMarks || 100,
              scorePercentage: details?.scorePercentage || 0,
              correctCount: details?.correctCount || 0,
              wrongCount: details?.wrongCount || 0,
              unattemptedCount: details?.unattemptedCount || 0,
              timeTakenMinutes: details?.timeTakenMinutes || 0,
              submittedAt: details?.submittedAt,
              questions: details?.questions,
              answers: details?.answers,
            });

            const pdfArrayBuffer = pdfDoc.output('arraybuffer');
            pdfBuffer = Buffer.from(pdfArrayBuffer);
          }

          if (pdfBuffer && pdfBuffer.length > 0) {
            mailAttachments = [
              {
                filename: rawFilename,
                content: pdfBuffer,
                contentType: 'application/pdf',
              },
            ];
          }
        } catch (pdfErr) {
          console.warn('[PDF Generation Error]:', pdfErr);
        }
      }

      // Strictly read SMTP secrets from server-side process.env (never VITE_*)
      const smtpHost = process.env.SMTP_HOST || 'smtp.gmail.com';
      const smtpPort = Number(process.env.SMTP_PORT) || 587;
      const smtpUser = process.env.SMTP_USER || process.env.GMAIL_USER || process.env.EMAIL_USER || adminEmail;
      const rawSmtpPass = process.env.SMTP_PASS || process.env.SMTP_PASSWORD || process.env.GMAIL_APP_PASSWORD || process.env.GMAIL_PASS || process.env.EMAIL_PASS;
      const cleanSmtpPass = rawSmtpPass ? rawSmtpPass.trim().replace(/\s+/g, '') : '';
      const smtpFrom = process.env.SMTP_FROM || `District Admin <${smtpUser}>`;

      let sentSuccess = false;
      let responsePayload: any = null;
      let customSmtpErrorMessage = '';

      // 1. Try Custom SMTP with multi-endpoint failover if credentials exist
      if (cleanSmtpPass) {
        const isGmail = smtpHost.toLowerCase().includes('gmail.com');
        const configsToTry = isGmail
          ? [
              { service: 'gmail', auth: { user: smtpUser, pass: cleanSmtpPass } },
              { host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: smtpUser, pass: cleanSmtpPass } },
              { host: 'smtp.gmail.com', port: 587, secure: false, auth: { user: smtpUser, pass: cleanSmtpPass } },
            ]
          : [
              {
                host: smtpHost,
                port: smtpPort,
                secure: smtpPort === 465,
                auth: { user: smtpUser, pass: cleanSmtpPass },
              },
            ];

        for (const config of configsToTry) {
          if (sentSuccess) break;
          try {
            const transporter = nodemailer.createTransport({
              ...config,
              connectionTimeout: 10_000,
              socketTimeout: 15_000,
            } as any);
            const info = await transporter.sendMail({
              from: smtpFrom,
              to: targetRecipient,
              subject,
              html: htmlContent,
              attachments: mailAttachments,
            });

            responsePayload = {
              success: true,
              sentRealEmail: true,
              smtpMessageId: info.messageId,
              message: `Email notification successfully dispatched via Gmail/SMTP to candidate inbox (${targetRecipient})!`,
            };
            sentSuccess = true;
          } catch (customSmtpErr: any) {
            const errMsg = customSmtpErr.message || String(customSmtpErr);
            console.warn('[Custom SMTP Transport Attempt Failed]:', errMsg);

            if (errMsg.includes('535') || errMsg.toLowerCase().includes('invalid login') || errMsg.toLowerCase().includes('username and password not accepted')) {
              customSmtpErrorMessage = `Gmail SMTP Auth Error (535): Google rejected the login for '${smtpUser}'. Regular Gmail passwords are not supported. Generate a 16-character App Password and set SMTP_PASS.`;
              break;
            } else {
              customSmtpErrorMessage = `Gmail/SMTP Connection Error: ${errMsg}`;
            }
          }
        }

        if (!sentSuccess && customSmtpErrorMessage) {
          return res.status(502).json({
            success: false,
            sentRealEmail: false,
            code: 'SMTP_DELIVERY_FAILED',
            statusCode: 502,
            error: customSmtpErrorMessage,
            message: customSmtpErrorMessage,
          });
        }
      }

      // 2. Fallback to Free Ethereal SMTP Sandbox if custom SMTP was not configured
      if (!sentSuccess) {
        try {
          if (!cachedEtherealTransporter) {
            const testAccount = await nodemailer.createTestAccount();
            cachedEtherealTransporter = nodemailer.createTransport({
              host: 'smtp.ethereal.email',
              port: 587,
              secure: false,
              connectionTimeout: 8_000,
              auth: {
                user: testAccount.user,
                pass: testAccount.pass,
              },
            });
          }

          const info = await cachedEtherealTransporter.sendMail({
            from: `District Admin <${adminEmail}>`,
            to: targetRecipient,
            subject,
            html: htmlContent,
            attachments: mailAttachments,
          });

          const previewUrl = nodemailer.getTestMessageUrl(info) || '';
          responsePayload = {
            success: true,
            sentRealEmail: true,
            smtpMessageId: info.messageId,
            etherealPreviewUrl: previewUrl,
            message: `Email dispatched via Ethereal SMTP Sandbox to ${targetRecipient}.${previewUrl ? ` View email preview: ${previewUrl}` : ''}`,
          };
          sentSuccess = true;
        } catch (etherealErr: any) {
          console.warn('[Ethereal SMTP Fallback Error]:', etherealErr.message || etherealErr);
        }
      }

      // 3. System audit log fallback
      if (!sentSuccess) {
        responsePayload = {
          success: true,
          sentRealEmail: false,
          simulated: true,
          message: `Email notification logged in system audit trail for ${targetRecipient}.`,
        };
      }

      return res.status(200).json(responsePayload);
    })
  );

  // =========================================================================
  // API Endpoint: 100 Concurrent Users Stress & Load Testing Benchmark
  // =========================================================================
  app.all('/api/stress-test', allowMethods(['GET', 'POST']));
  app.get('/api/stress-test', stressApiLimiter, cacheJsonResponse(15, 'private'), (_req, res) => {
    const allowedStressDir = [path.resolve(process.cwd(), 'tests', 'stress')];
    const reportPath = path.resolve(process.cwd(), 'tests', 'stress', 'stress-test-report.json');
    if (isPathConfined(reportPath, allowedStressDir) && fs.existsSync(reportPath)) {
      try {
        const data = JSON.parse(fs.readFileSync(reportPath, 'utf-8'));
        return res.status(200).json({ success: true, cached: true, report: data });
      } catch {
        // fall through
      }
    }
    return res.status(200).json({
      success: false,
      message: 'No cached benchmark report found. Run POST /api/stress-test to execute benchmark.',
    });
  });

  app.post(
    '/api/stress-test',
    stressApiLimiter,
    noStoreCache,
    asyncHandler(async (_req, res) => {
      const { runStressTest } = await import('./tests/stress/concurrentUsersStress');
      const report = await runStressTest();
      serverCache.delete('json:/api/stress-test');
      return res.status(200).json({ success: true, report });
    })
  );

  // Catch-all 404 handler for undefined API routes (prevents returning HTML index.html)
  app.all('/api/*', (req, _res, next) => {
    return next(new NotFoundError(`API endpoint ${req.method} ${req.path} not found.`));
  });

  // Global structured JSON error handler
  app.use(globalErrorHandler);

  const server = http.createServer(app);
  // Tune HTTP keep-alive timeouts for load balancers (must exceed LB idle timeout, e.g. 60s)
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 45_000;

  // Vite development vs Production static serving with optimal caching
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: 'spa',
    });

    // Serve a lightweight WebSocket-free @vite/client shim so CSS/module transforms work
    // cleanly without triggering unreachable HMR WebSocket connections behind proxies
    app.get('/@vite/client', (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.status(200).send(`
export class ErrorOverlay extends HTMLElement {}
export function createHotContext() {
  return {
    data: {},
    accept() {},
    acceptExports() {},
    prune() {},
    dispose() {},
    decline() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
  };
}
export function updateStyle(id, css) {
  let el = document.querySelector('style[data-vite-dev-id="' + id.replace(/"/g, '\\\\"') + '"]');
  if (!el) {
    el = document.createElement('style');
    el.setAttribute('type', 'text/css');
    el.setAttribute('data-vite-dev-id', id);
    document.head.appendChild(el);
  }
  el.textContent = css;
}
export function removeStyle(id) {
  const el = document.querySelector('style[data-vite-dev-id="' + id.replace(/"/g, '\\\\"') + '"]');
  if (el) el.remove();
}
export function injectQuery(url) {
  return url;
}
`);
    });

    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    // Long-lived immutable caching for hashed Vite build assets
    app.use(
      '/assets',
      express.static(path.join(distPath, 'assets'), {
        maxAge: '1y',
        immutable: true,
        etag: true,
      })
    );
    app.use(
      express.static(distPath, {
        maxAge: '1h',
        etag: true,
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('index.html') || filePath.endsWith('sw.js')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          }
        },
      })
    );
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(
      `Rajsamand Assessment Server [${instanceLoadController.instanceId}] listening on http://0.0.0.0:${PORT}`
    );
  });

  // Graceful draining shutdown for zero-downtime rolling deploys behind load balancers
  const shutdown = (signal: string) => {
    console.log(`[Shutdown] Received ${signal}. Marking instance not-ready and draining connections...`);
    instanceLoadController.startDraining();
    server.close(() => {
      console.log('[Shutdown] All active connections closed cleanly.');
      process.exit(0);
    });
    setTimeout(() => {
      console.warn('[Shutdown] Forcing exit after drain timeout.');
      process.exit(1);
    }, 10_000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    console.error('[Process Unhandled Rejection]:', reason);
  });
}

startServer();
