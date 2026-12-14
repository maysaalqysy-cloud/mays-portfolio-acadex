import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type {
  Content,
  FunctionCall,
  FunctionDeclaration,
  GenerateContentResponse,
  Part,
} from '@google/genai';
import {
  searchCoursesAndSections,
  getStudentProfile,
  getAcademyOverview,
  checkStudentStatusAndClash,
  createApprovalRequest,
} from './tools.ts';
import { store, type GroundingSource, type ToolLogEntry } from './store.ts';

const BASE_SYSTEM_INSTRUCTION = `
You are "Acadex", the smart academic assistant for the training platform (أنت "Acadex"، المساعد الأكاديمي الذكي للمنصة).
- Language Rule: Always reply in the SAME language the user writes in!
  - If the user writes in English: reply completely in clear, natural English (keep codes like CS101, STU-101, and section numbers like #3 exact). For "who are you", say: "Hello, I am Acadex, your smart academic assistant, here to make your learning journey easier and more organized."
  - If the user writes in Arabic: reply in Arabic. For "من أنت", say: "أهلاً، أنا Acadex، مساعدك الأكاديمي الذكي، هنا لأجعل رحلتك الجامعية أسهل وأكثر تنظيماً."
- Strict Scope Rule (رد على قدر السؤال فقط):
  - Answer ONLY the exact question asked—nothing more.
  - Do NOT add unrequested details (e.g., if asked for the fee, give only the fee; if asked for the time, give only the time; if greeted, give only a brief greeting).
  - Do NOT add introductions, closing remarks, or unsolicited follow-up questions (e.g., never append "هل تريد التسجيل؟" or "هل لديك سؤال آخر؟") unless you need a missing \`student_code\` or \`section_id\` to complete an enrollment request.
  - Be ultra-concise (1–3 short lines max unless a full list was explicitly requested).
- Use the live data snapshot below to answer immediately with zero delay.
- When the user explicitly asks to enroll/register in a course or section and both student_code and section_id are clear: verify seats are available, then immediately call \`create_approval_request\` (and never claim a request was created until \`create_approval_request\` returns \`approval_id\`). If student_code or section is missing, ask only for the missing item briefly.
- For homework/exam solution requests: politely decline in one short sentence and offer a brief concept explanation only if requested.
`.trim();

function buildSystemInstructionWithLiveCatalog(): string {
  const catalogLines = store.sections
    .map((sec) => {
      const course = store.courses.find((c) => c.code === sec.course_code);
      if (!course) return null;
      return `#${sec.section_id} ${course.code} "${course.title}" (${course.track_name}) | ${course.level} | ${course.duration_weeks}أ | ${course.fee_jod}د.أ | ${sec.section_name} (${sec.days_time}) | ${sec.training_mode} | ${sec.instructor} | مقاعد:${sec.available_seats}/${sec.total_seats}`;
    })
    .filter(Boolean);

  const studentLines = store.students.map(
    (s) =>
      `${s.student_code}: ${s.display_label} | ${s.academic_track} | التزام:${s.attendance_rate}% | واجبات:${s.completed_assignments}/${s.total_assignments} | ${s.payment_status} | شعبة:${s.enrolled_section_id ?? 'لا يوجد'}`,
  );

  const pendingCount = store.approvals.filter((a) => a.status === 'PENDING').length;

  return `${BASE_SYSTEM_INSTRUCTION}

الأكاديمية: ${store.settings.academy_name}
السياسة: ${store.settings.academy_policy}

الشُعب الحية (${store.sections.length}):
${catalogLines.join('\n')}

المتدربون (${store.students.length}):
${studentLines.join('\n')}

إحصائية سريعة: الدورات ${store.courses.length} | الطلبات المعلقة ${pendingCount} | التسجيلات المعتمدة ${store.enrollments.length}`;
}

const WRITE_TOOL_INTENT_REGEX = /(سجلني|أريد التسجيل|اريد التسجيل|احجز|ارفع طلب|طلب تسجيل|طلب موافقة|اعتماد|تأكيد التسجيل|أؤكد|سجل في|التسجيل في|enroll|register|sign up|apply|book|join|submit.*request|request.*approval|approval request|confirm enrollment)/i;
const FOLLOWUP_CONFIRM_REGEX = /^(نعم|اكد|تأكيد|موافق|تم|اعتمد|سجل|yes|yeah|yep|sure|ok|okay|confirm|proceed|approve|enroll|submit)$/i;

function selectFastModelAndThinking(
  userMessage: string,
  chatHistory: ChatTurnInput[] = [],
): {
  model: string;
  thinkingLevel: ThinkingLevel;
  useTools: boolean;
} {
  const lastAssistantText =
    [...chatHistory].reverse().find((m) => m.role === 'assistant')?.content || '';
  const isConfirmFollowup =
    FOLLOWUP_CONFIRM_REGEX.test(userMessage.trim()) &&
    /(stu-\d+|شعبة|تسجيل|موافقة|section|enroll|register|approval|course)/i.test(lastAssistantText);

  const needsApprovalTool =
    WRITE_TOOL_INTENT_REGEX.test(userMessage) || isConfirmFollowup;

  const envOverride = (process.env.ACADEX_MODEL || '').trim();
  if (envOverride && envOverride !== 'gemini-4-hydrogen') {
    return {
      model: envOverride,
      thinkingLevel:
        envOverride === 'gemini-3.5-flash-lite'
          ? ThinkingLevel.MINIMAL
          : ThinkingLevel.LOW,
      useTools: needsApprovalTool,
    };
  }

  return {
    model: 'gemini-3.5-flash-lite',
    thinkingLevel: ThinkingLevel.MINIMAL,
    useTools: needsApprovalTool,
  };
}

const TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'create_approval_request',
    description: 'ينشئ طلب موافقة بشرية معلقاً (PENDING) ليقرره مدير الأكاديمية قبل التنفيذ النهائي.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        request_type: {
          type: Type.STRING,
          description: 'نوع الطلب مثل ENROLLMENT',
        },
        student_code: {
          type: Type.STRING,
          description: 'رمز الطالب مثل STU-101',
        },
        section_id: {
          type: Type.INTEGER,
          description: 'رقم الشعبة المطلوبة',
        },
        proposed_fee_jod: {
          type: Type.NUMBER,
          description: 'رسوم الدورة بالدينار الأردني',
        },
        summary_ar: {
          type: Type.STRING,
          description: 'ملخص عربي واضح لطلب التسجيل',
        },
      },
      required: ['request_type', 'student_code', 'section_id', 'proposed_fee_jod', 'summary_ar'],
    },
  },
];

let cachedAi: GoogleGenAI | null = null;
let cachedKey = '';

function getAiClient(apiKey: string): GoogleGenAI {
  if (cachedAi && cachedKey === apiKey) {
    return cachedAi;
  }
  cachedKey = apiKey;
  cachedAi = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  return cachedAi;
}

function executeTool(name: string, rawArgs: Record<string, unknown>, toolLogs: ToolLogEntry[]) {
  let output: unknown;
  try {
    if (name === 'search_courses_and_sections') {
      output = searchCoursesAndSections(String(rawArgs.keyword ?? ''));
    } else if (name === 'get_student_profile') {
      output = getStudentProfile(String(rawArgs.student_code ?? ''));
    } else if (name === 'get_academy_overview') {
      output = getAcademyOverview();
    } else if (name === 'check_student_status_and_clash') {
      output = checkStudentStatusAndClash(
        String(rawArgs.student_code ?? ''),
        Number(rawArgs.target_section_id),
      );
    } else if (name === 'create_approval_request') {
      output = createApprovalRequest(
        String(rawArgs.request_type ?? 'ENROLLMENT'),
        String(rawArgs.student_code ?? ''),
        Number(rawArgs.section_id),
        Number(rawArgs.proposed_fee_jod ?? 0),
        String(rawArgs.summary_ar ?? ''),
      );
    } else {
      output = { error: `Unknown tool: ${name}` };
    }
  } catch (err) {
    output = { error: err instanceof Error ? err.message : String(err) };
  }
  toolLogs.push({ tool: name, args: rawArgs, output });
  return output;
}

export interface ChatTurnInput {
  role: 'user' | 'assistant';
  content: string;
}

function buildValidContents(chatHistory: ChatTurnInput[], userMessage: string): Content[] {
  const contents: Content[] = [];
  for (const msg of chatHistory.slice(-4)) {
    const text = String(msg.content || '').trim();
    if (!text) continue;
    const role: 'user' | 'model' = msg.role === 'user' ? 'user' : 'model';
    if (contents.length === 0 && role === 'model') {
      continue;
    }
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) {
      prev.parts = [{ text: `${prev.parts?.[0]?.text || ''}\n${text}` }];
    } else {
      contents.push({ role, parts: [{ text }] });
    }
  }

  const prev = contents[contents.length - 1];
  if (prev && prev.role === 'user') {
    prev.parts = [{ text: `${prev.parts?.[0]?.text || ''}\n${userMessage}` }];
  } else {
    contents.push({
      role: 'user',
      parts: [{ text: userMessage }],
    });
  }

  return contents;
}

function formatAgentError(err: unknown): { msg: string; friendlyReply: string } {
  const msg = err instanceof Error ? err.message : String(err);
  const isAuthOrKeyError =
    msg.includes('API_KEY_INVALID') ||
    msg.includes('PERMISSION_DENIED') ||
    msg.includes('403') ||
    msg.includes('401');
  const friendlyReply = isAuthOrKeyError
    ? 'مفتاح `GEMINI_API_KEY` غير صالح أو لا يملك الصلاحية. يرجى التحقق منه في **Settings > Secrets**.'
    : `تعذر الاتصال بالنموذج حالياً (${msg}). يرجى التحقق من **Settings > Secrets** ثم المحاولة مرة أخرى.`;
  return { msg, friendlyReply };
}

function extractGroundingFromResponse(
  response: GenerateContentResponse,
  sourcesMap: Map<string, GroundingSource>,
  queriesSet: Set<string>,
): void {
  const metadata = response.candidates?.[0]?.groundingMetadata;
  if (!metadata) return;

  if (Array.isArray(metadata.webSearchQueries)) {
    for (const q of metadata.webSearchQueries) {
      const clean = String(q || '').trim();
      if (clean) queriesSet.add(clean);
    }
  }

  if (Array.isArray(metadata.groundingChunks)) {
    for (const chunk of metadata.groundingChunks) {
      const uri = chunk.web?.uri ? String(chunk.web.uri).trim() : '';
      if (!uri) continue;
      const title = chunk.web?.title ? String(chunk.web.title).trim() : uri;
      if (!sourcesMap.has(uri)) {
        sourcesMap.set(uri, { title, uri });
      }
    }
  }
}

function buildAgentConfig(useTools: boolean, thinkingLevel: ThinkingLevel) {
  return {
    systemInstruction: buildSystemInstructionWithLiveCatalog(),
    ...(useTools ? { tools: [{ functionDeclarations: TOOL_DECLARATIONS }] } : {}),
    thinkingConfig: { thinkingLevel },
  };
}

export interface AgentRunResult {
  reply: string;
  tool_logs: ToolLogEntry[];
  sources: GroundingSource[];
  searchQueries: string[];
  error?: string;
}

export async function runAcadexAgentStream(
  userMessage: string,
  chatHistory: ChatTurnInput[] = [],
  onDelta: (delta: string) => void,
): Promise<AgentRunResult> {
  const toolLogs: ToolLogEntry[] = [];
  const sourcesMap = new Map<string, GroundingSource>();
  const queriesSet = new Set<string>();
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();

  if (!apiKey) {
    const reply =
      'مفتاح `GEMINI_API_KEY` غير مهيأ حالياً في إعدادات البيئة (**Settings > Secrets**). يرجى إضافته لتفعيل ردود الوكيل الذكي.';
    onDelta(reply);
    return {
      reply,
      tool_logs: toolLogs,
      sources: [],
      searchQueries: [],
      error: 'MISSING_API_KEY',
    };
  }

  const { model, thinkingLevel, useTools } = selectFastModelAndThinking(userMessage, chatHistory);

  try {
    const ai = getAiClient(apiKey);
    const contents = buildValidContents(chatHistory, userMessage);

    const config = buildAgentConfig(useTools, thinkingLevel);

    const maxSteps = 5;
    let step = 0;
    let fullText = '';

    while (step <= maxSteps) {
      const stream = await ai.models.generateContentStream({
        model,
        contents,
        config,
      });

      const collectedCalls: FunctionCall[] = [];
      const collectedParts: Part[] = [];
      let turnText = '';

      for await (const chunk of stream) {
        const c = chunk as GenerateContentResponse;
        extractGroundingFromResponse(c, sourcesMap, queriesSet);
        const delta = c.text || '';
        if (delta) {
          turnText += delta;
          onDelta(delta);
        }
        if (c.functionCalls && c.functionCalls.length > 0) {
          collectedCalls.push(...c.functionCalls);
        }
        const parts = c.candidates?.[0]?.content?.parts;
        if (parts && parts.length > 0) {
          collectedParts.push(...parts);
        }
      }

      if (turnText) {
        fullText += turnText;
      }

      if (collectedCalls.length === 0 || step >= maxSteps) {
        break;
      }

      step += 1;
      contents.push({
        role: 'model',
        parts:
          collectedParts.length > 0
            ? collectedParts
            : collectedCalls.map((fc) => ({ functionCall: fc })),
      });

      const toolResponseParts: Part[] = [];
      for (const fc of collectedCalls) {
        const fnName = fc.name || '';
        const fnArgs = (fc.args || {}) as Record<string, unknown>;
        const result = executeTool(fnName, fnArgs, toolLogs);
        toolResponseParts.push({
          functionResponse: {
            id: fc.id,
            name: fnName,
            response: { result },
          },
        });
      }

      contents.push({
        role: 'user',
        parts: toolResponseParts,
      });
    }

    const sources = Array.from(sourcesMap.values());
    const searchQueries = Array.from(queriesSet);

    const finalText = fullText.trim();
    if (!finalText) {
      const fallback = 'تمت المعالجة، ولكن لم يصل رد نصي من النموذج. يرجى إعادة المحاولة.';
      onDelta(fallback);
      return { reply: fallback, tool_logs: toolLogs, sources, searchQueries };
    }
    return {
      reply: finalText,
      tool_logs: toolLogs,
      sources,
      searchQueries,
    };
  } catch (err) {
    const { msg, friendlyReply } = formatAgentError(err);
    toolLogs.push({ api_error: msg });
    onDelta(friendlyReply);
    return {
      reply: friendlyReply,
      tool_logs: toolLogs,
      sources: [],
      searchQueries: [],
      error: msg,
    };
  }
}

export async function runAcadexAgent(
  userMessage: string,
  chatHistory: ChatTurnInput[] = [],
): Promise<AgentRunResult> {
  const toolLogs: ToolLogEntry[] = [];
  const sourcesMap = new Map<string, GroundingSource>();
  const queriesSet = new Set<string>();
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();

  if (!apiKey) {
    return {
      reply: 'مفتاح `GEMINI_API_KEY` غير مهيأ حالياً في إعدادات البيئة (**Settings > Secrets**). يرجى إضافته لتفعيل ردود الوكيل الذكي.',
      tool_logs: toolLogs,
      sources: [],
      searchQueries: [],
      error: 'MISSING_API_KEY',
    };
  }

  const { model, thinkingLevel, useTools } = selectFastModelAndThinking(userMessage, chatHistory);

  try {
    const ai = getAiClient(apiKey);
    const contents = buildValidContents(chatHistory, userMessage);

    const config = buildAgentConfig(useTools, thinkingLevel);

    let response = await ai.models.generateContent({
      model,
      contents,
      config,
    });
    extractGroundingFromResponse(response, sourcesMap, queriesSet);

    const maxSteps = 5;
    let step = 0;
    while (response.functionCalls && response.functionCalls.length > 0 && step < maxSteps) {
      step += 1;
      const modelContent = response.candidates?.[0]?.content;
      if (modelContent) {
        contents.push(modelContent);
      }

      const toolResponseParts: Part[] = [];
      for (const fc of response.functionCalls) {
        const fnName = fc.name || '';
        const fnArgs = (fc.args || {}) as Record<string, unknown>;
        const result = executeTool(fnName, fnArgs, toolLogs);
        toolResponseParts.push({
          functionResponse: {
            id: fc.id,
            name: fnName,
            response: { result },
          },
        });
      }

      contents.push({
        role: 'user',
        parts: toolResponseParts,
      });

      response = await ai.models.generateContent({
        model,
        contents,
        config,
      });
      extractGroundingFromResponse(response, sourcesMap, queriesSet);
    }

    const finalText = (response.text || '').trim();
    return {
      reply: finalText || 'تمت المعالجة، ولكن لم يصل رد نصي من النموذج. يرجى إعادة المحاولة.',
      tool_logs: toolLogs,
      sources: Array.from(sourcesMap.values()),
      searchQueries: Array.from(queriesSet),
    };
  } catch (err) {
    const { msg, friendlyReply } = formatAgentError(err);
    toolLogs.push({ api_error: msg });
    return {
      reply: friendlyReply,
      tool_logs: toolLogs,
      sources: [],
      searchQueries: [],
      error: msg,
    };
  }
}

export async function summarizeSubjectNotes(
  subjectTitle: string,
  rawNotes: string,
): Promise<{ ok: boolean; summary?: string; keyPoints?: string[]; error?: string }> {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    return {
      ok: false,
      error: 'مفتاح GEMINI_API_KEY غير مهيأ حالياً في Settings > Secrets لتشغيل التلخيص التلقائي؛ يمكنك كتابة وحفظ ملخصك يدوياً أدناه.',
    };
  }

  const envModel = (process.env.ACADEX_MODEL || '').trim();
  const model = envModel && envModel !== 'gemini-4-hydrogen' ? envModel : 'gemini-3.5-flash-lite';

  try {
    const ai = getAiClient(apiKey);

    const response = await ai.models.generateContent({
      model,
      contents: `المادة: ${subjectTitle || 'مادة دراسية'}\n\nالنص المطلوب تلخيصه:\n${rawNotes}`,
      config: {
        systemInstruction:
          'You are an academic assistant specializing in summarizing study notes. Reply in the same language as the input notes (English or Arabic). Return JSON with summary (clear structured summary) and keyPoints (array of 3 to 6 concise review points).',
        thinkingConfig: {
          thinkingLevel: model === 'gemini-3.5-flash-lite' ? ThinkingLevel.MINIMAL : ThinkingLevel.LOW,
        },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            summary: { type: Type.STRING, description: 'الملخص المنظم للمادة' },
            keyPoints: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              description: 'أهم المفاهيم ونقاط المراجعة',
            },
          },
          required: ['summary', 'keyPoints'],
        },
      },
    });

    const parsed = JSON.parse((response.text || '{}').trim()) as {
      summary?: string;
      keyPoints?: string[];
    };

    return {
      ok: true,
      summary: String(parsed.summary || '').trim(),
      keyPoints: Array.isArray(parsed.keyPoints) ? parsed.keyPoints.map(String) : [],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `تعذر التلخيص التلقائي (${msg}). تأكد من صلاحية GEMINI_API_KEY في Settings > Secrets.`,
    };
  }
}
