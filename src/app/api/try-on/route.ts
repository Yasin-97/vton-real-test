import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { addLog } from "@/lib/logger";
import { getStorageDir } from "@/lib/storage";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

const API_KEY = // process.env.AVALAI_API_KEY ||
  // "aa-jcZePUO5NlMU73qp7fnWFyxPXgHnXRLBbdjNRd5oVNnSeHsEYeso";
  // "sk-nvGChJCsJnwsp5m9tnidBx1ONYxXxGWMASZNMPVWI5LqLxiF"; gap-gpt
  "sk-Dck2CqumPK2v_yETvzrLAA";

const CHAT_URL = "https://api.gapgpt.ir/v1/chat/completions";
// const EDITS_URL = "https://api.gapgpt.ir/v1/images/edits";
const EDITS_URL = "https://api.hamravesh.ai/v1/predictions";

const DAILY_LIMIT = 4;

// Adjust prefix if your proxy requires "openai/gpt-6-luna"
const VISION_PREPASS_MODEL = "gpt-6-luna";

const MODELS_PRIORITY = [
  "openai/gpt-image-2.6-flare",
  // "gpt-image-2.6-flare",
  // "gpt-image-2",
  // "gemini-3.1-flash-image",
  // "gemini-3-pro-image",
];

export interface GarmentDirectives {
  pieces?: string | null;
  fit?: string | null;
  waistLayering?: string | null;
  styling?: string | null;
  textGraphics?: string | null;
}

interface PersonSceneAnalysis {
  visibleClothing: string;
  occlusions: string;
}

const VTON_BASE_PROMPT = `Edit Image 1 so the person wears every visible item from Image 2.

REPLACEMENT PRIORITY:
- Replace ALL original clothing in every visible body region (top, bottom, footwear, outerwear) with the matching items from Image 2.
- Partially visible regions are mandatory: if any part of the waist, hips, or legs is inside the frame, replace the original bottoms with the bottoms from Image 2, continuing naturally to the image edge.
- Only skip an item if its entire body region is outside the frame.
- Match each item's exact color, pattern, fabric, cut, drape, and fit from Image 2, shaded naturally to Image 1's lighting.

PRESERVE FROM IMAGE 1:
- Exact camera framing, angle, zoom, crop, aspect ratio, background, and lighting. Never zoom out or extend the frame.
- The person's identity, face, hair, skin tone, pose, body proportions, hands, and any accessories/objects not present in Image 2.`;

function buildVtonPrompt(
  directives: GarmentDirectives,
  scene?: PersonSceneAnalysis | null,
): string {
  const parts: string[] = [VTON_BASE_PROMPT];

  // Inject dynamic anchor from gpt-6-luna pre-pass
  if (scene?.visibleClothing) {
    const occlusionNote = scene.occlusions
      ? ` Keep ${scene.occlusions} intact.`
      : "";
    parts.push(
      `EXPLICIT TARGETS IN IMAGE 1: Replace the person's existing ${scene.visibleClothing} with the matching items from Image 2.${occlusionNote}`,
    );
  }

  // Pack product directives into concise, high-attention tags
  const tags: string[] = [];
  if (directives.pieces) tags.push(`ITEMS: [${directives.pieces}]`);
  if (directives.fit) tags.push(`FIT: [${directives.fit}]`);
  if (directives.waistLayering)
    tags.push(`LAYERING: [${directives.waistLayering}]`);
  if (directives.styling) tags.push(`STYLING: [${directives.styling}]`);
  if (directives.textGraphics)
    tags.push(`GRAPHICS: [${directives.textGraphics}]`);

  if (tags.length > 0) {
    parts.push(`STYLE DIRECTIVES: ${tags.join(" | ")}.`);
  }

  return parts.join("\n\n");
}

// ----------------- VISION PRE-PASS (gpt-6-luna) -----------------
async function analyzePersonImage(
  requestId: string,
  personDataUrl: string,
): Promise<PersonSceneAnalysis | null> {
  const start = Date.now();
  try {
    const res = await fetch(CHAT_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${API_KEY}`,
      },
      body: JSON.stringify({
        model: VISION_PREPASS_MODEL,
        temperature: 0,
        max_tokens: 120,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content:
              'Inspect the person photo and return ONLY valid JSON with two short comma-separated string fields: {"visibleClothing": "...", "occlusions": "..."}. In visibleClothing, list every visible garment including partially visible ones at the frame edges (e.g. "olive sweatshirt, blue jeans partially visible at bottom edge"). In occlusions, list hands/objects overlapping clothes (e.g. "right hand in pants pocket, phone in left hand, watch on right wrist").',
          },
          {
            role: "user",
            content: [
              {
                type: "image_url",
                image_url: { url: personDataUrl, detail: "low" },
              },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) {
      const errText = await res.text();
      addLog(
        "WARN",
        `[${requestId}] Pre-pass [${VISION_PREPASS_MODEL}] HTTP ${res.status} (${Date.now() - start}ms): ${errText.slice(0, 200)}`,
      );
      return null;
    }

    const data = await res.json();
    const raw = data?.choices?.[0]?.message?.content;
    if (!raw || typeof raw !== "string") return null;

    const parsed = JSON.parse(raw);
    const result: PersonSceneAnalysis = {
      visibleClothing: String(parsed.visibleClothing || "").trim(),
      occlusions: String(parsed.occlusions || "").trim(),
    };

    addLog(
      "INFO",
      `[${requestId}] 👁️ Pre-pass [${VISION_PREPASS_MODEL}] (${Date.now() - start}ms): ${JSON.stringify(result)}`,
    );

    return result.visibleClothing ? result : null;
  } catch (err: any) {
    // Non-fatal: fall back to generic prompt if pre-pass fails or times out
    addLog(
      "WARN",
      `[${requestId}] Pre-pass [${VISION_PREPASS_MODEL}] skipped (${Date.now() - start}ms): ${err.message}`,
    );
    return null;
  }
}

// ----------------- BASE64 SANITIZER & VALIDATOR -----------------
function cleanAndNormalizeDataUrl(raw: string): string {
  if (!raw || typeof raw !== "string") {
    throw new Error("داده تصویر نامعتبر یا خالی است.");
  }

  const trimmed = raw.trim();

  if (trimmed.startsWith("data:image/")) {
    const commaIndex = trimmed.indexOf(",");
    if (commaIndex === -1) {
      throw new Error("فرمت Data URL تصویر نامعتبر است.");
    }
    const header = trimmed.slice(0, commaIndex);
    const b64Data = trimmed.slice(commaIndex + 1).replace(/[\r\n\s]/g, "");
    return `${header},${b64Data}`;
  }

  const cleanedB64 = trimmed.replace(/[\r\n\s]/g, "");
  return `data:image/jpeg;base64,${cleanedB64}`;
}

// ----------------- RATE LIMITING -----------------
function getUserKey(req: NextRequest): { userKey: string; newCookie?: string } {
  const ip =
    req.headers.get("cf-connecting-ip") ||
    req.headers.get("x-forwarded-for")?.split(",")[0].trim() ||
    req.headers.get("x-real-ip") ||
    "127.0.0.1";
  const userAgent = req.headers.get("user-agent") || "unknown";
  const existingCookie = req.cookies.get("vton_uid")?.value;
  const cookieId = existingCookie || crypto.randomUUID();

  const userKey = crypto
    .createHash("sha256")
    .update(`${ip}_${userAgent}_${cookieId}`)
    .digest("hex")
    .slice(0, 16);

  return { userKey, newCookie: existingCookie ? undefined : cookieId };
}

function getLimitsData(): Record<string, { date: string; count: number }> {
  try {
    const storageDir = getStorageDir();
    const rateLimitFile = path.join(storageDir, "rate_limits.json");
    if (fs.existsSync(rateLimitFile)) {
      return JSON.parse(fs.readFileSync(rateLimitFile, "utf-8"));
    }
  } catch {}
  return {};
}

function saveLimitsData(data: Record<string, { date: string; count: number }>) {
  try {
    const storageDir = getStorageDir();
    const rateLimitFile = path.join(storageDir, "rate_limits.json");
    fs.writeFileSync(rateLimitFile, JSON.stringify(data, null, 2));
  } catch {}
}

// ----------------- AI RESPONSE PARSER -----------------
function extractImageB64FromChat(json: any): string {
  const choice = json.choices?.[0];
  if (!choice) throw new Error("پاسخ معتبری از هوش مصنوعی دریافت نشد.");
  if (choice.finish_reason === "content_filter") {
    throw new Error("CONTENT_FILTER_TRIGGERED");
  }

  const message = choice.message || {};

  if (message.images?.[0]?.image_url?.url) {
    const url: string = message.images[0].image_url.url;
    if (url.startsWith("data:")) return url.split(",")[1] || "";
  }

  if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part.type === "image_url" && part.image_url?.url) {
        const url: string = part.image_url.url;
        if (url.startsWith("data:")) return url.split(",")[1] || "";
      }
    }
  }

  if (typeof message.content === "string") {
    const match = message.content.match(
      /data:image\/\w+;base64,([A-Za-z0-9+/=]+)/,
    );
    if (match) return match[1];
  }

  throw new Error("تصویر خروجی در پاسخ مدل یافت نشد.");
}

// ----------------- MODEL API CALLER (WITH STAGE-LEVEL TIMING) -----------------
async function callModelApi(
  requestId: string,
  model: string,
  personDataUrl: string,
  garmentDataUrl: string,
  promptText: string,
): Promise<Buffer> {
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${API_KEY}`,
  };
  const startTime = Date.now();

  addLog(
    "INFO",
    `[${requestId}] 🚀 Calling AvalAI API with model [${model}]...`,
  );

  addLog(
    "INFO",
    `[${requestId}] 🔍 API ROUTING: Model=[${model}] | Endpoint=[${
      model.startsWith("gemini") ? CHAT_URL : EDITS_URL
    }] | Method=[POST]`,
  );

  if (model.startsWith("gemini")) {
    const payload = {
      model,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: promptText },
            { type: "image_url", image_url: { url: personDataUrl } },
            { type: "image_url", image_url: { url: garmentDataUrl } },
          ],
        },
      ],
      safety_settings: [
        {
          category: "HARM_CATEGORY_SEXUALLY_EXPLICIT",
          threshold: "BLOCK_NONE",
        },
        { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
        { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
        {
          category: "HARM_CATEGORY_DANGEROUS_CONTENT",
          threshold: "BLOCK_NONE",
        },
      ],
    };

    const fetchStart = Date.now();
    const res = await fetch(CHAT_URL, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(90000),
    });
    const fetchMs = Date.now() - fetchStart;

    addLog(
      "INFO",
      `[${requestId}] [${model}] ⏱ network fetch: ${fetchMs}ms → HTTP ${res.status}`,
    );

    if (!res.ok) {
      const errBody = await res.text();
      throw new Error(`HTTP ${res.status}: ${errBody}`);
    }

    const parseStart = Date.now();
    const data = await res.json();
    const buffer = Buffer.from(extractImageB64FromChat(data), "base64");
    addLog(
      "INFO",
      `[${requestId}] [${model}] ⏱ JSON parse + decode: ${Date.now() - parseStart}ms`,
    );

    addLog(
      "INFO",
      `[${requestId}] [${model}] ✅ TOTAL model call: ${Date.now() - startTime}ms`,
    );

    return buffer;
  } else {
    const payload = {
      model,
      prompt: promptText,
      images: [{ image_url: personDataUrl }, { image_url: garmentDataUrl }],
      size: "1024x1024",
      quality: "medium",
      n: 1,
    };

    const fetchStart = Date.now();
    const res = await fetch(EDITS_URL, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(90000),
    });
    const fetchMs = Date.now() - fetchStart;

    addLog(
      "INFO",
      `[${requestId}] [${model}] ⏱ network fetch: ${fetchMs}ms → HTTP ${res.status}`,
    );

    if (!res.ok) {
      const errBody = await res.text();
      throw new Error(`HTTP ${res.status}: ${errBody}`);
    }

    const parseStart = Date.now();
    const data = await res.json();
    const item = data.data?.[0];
    addLog(
      "INFO",
      `[${requestId}] [${model}] ⏱ JSON parse: ${Date.now() - parseStart}ms`,
    );

    if (item?.b64_json) {
      addLog(
        "INFO",
        `[${requestId}] [${model}] ✅ TOTAL model call: ${Date.now() - startTime}ms (inline b64_json, no extra fetch)`,
      );
      return Buffer.from(item.b64_json, "base64");
    }

    if (item?.url) {
      if (item.url.startsWith("data:")) {
        addLog(
          "INFO",
          `[${requestId}] [${model}] ✅ TOTAL model call: ${Date.now() - startTime}ms (inline data URL)`,
        );
        return Buffer.from(item.url.split(",")[1], "base64");
      }

      const imgFetchStart = Date.now();
      const imgRes = await fetch(item.url, {
        signal: AbortSignal.timeout(30000),
      });
      const imgBuffer = Buffer.from(await imgRes.arrayBuffer());
      addLog(
        "INFO",
        `[${requestId}] [${model}] ⏱ extra result-URL download: ${Date.now() - imgFetchStart}ms`,
      );

      addLog(
        "INFO",
        `[${requestId}] [${model}] ✅ TOTAL model call: ${Date.now() - startTime}ms (via URL fetch)`,
      );
      return imgBuffer;
    }

    throw new Error("خروجی معتبری دریافت نشد.");
  }
}

// ----------------- MAIN POST ROUTE -----------------
export async function POST(req: NextRequest) {
  const requestId = crypto.randomBytes(4).toString("hex");
  const reqStart = Date.now();
  const today = new Date().toISOString().slice(0, 10);
  const { userKey, newCookie } = getUserKey(req);

  const stageTimes: Record<string, number> = {};
  const mark = (label: string, startedAt: number, extra?: string): number => {
    const ms = Date.now() - startedAt;
    stageTimes[label] = ms;
    addLog(
      "INFO",
      `[${requestId}] ⏱ ${label}: ${ms}ms${extra ? ` (${extra})` : ""}`,
    );
    return ms;
  };

  addLog(
    "INFO",
    `[${requestId}] 👉 POST /api/try-on received from IP: ${req.headers.get("x-real-ip") || req.headers.get("x-forwarded-for") || "unknown"}`,
  );

  try {
    // 1. Check Rate Limits
    let stageStart = Date.now();
    const limitsData = getLimitsData();
    const userRecord = limitsData[userKey];
    const currentCount =
      userRecord && userRecord.date === today ? userRecord.count : 0;
    mark("rate-limit-check", stageStart);

    if (currentCount >= DAILY_LIMIT) {
      addLog("WARN", `[${requestId}] Rate limit exceeded for user: ${userKey}`);
      return NextResponse.json(
        {
          success: false,
          message:
            "شما به سقف مجاز روزانه (۴ بار پرو در روز) رسیده‌اید. لطفاً فردا مجدداً تلاش کنید.",
          remaining_tries: 0,
          request_id: requestId,
        },
        { status: 429 },
      );
    }

    // 2. Parse & Validate Payload
    stageStart = Date.now();
    const contentLengthHeader = req.headers.get("content-length");
    const body = await req.json();

    const {
      person_image_base64,
      garment_url,
      pieces,
      fit,
      waistLayering,
      waist_layering,
      styling,
      textGraphics,
      text_graphics,
      category,
      description,
      garment_category,
      garment_fit,
      garment_description,
    } = body;

    mark(
      "body-parse",
      stageStart,
      contentLengthHeader
        ? `~${Math.round(Number(contentLengthHeader) / 1024)}KB payload`
        : "size unknown",
    );

    if (!person_image_base64) {
      addLog(
        "WARN",
        `[${requestId}] Missing person_image_base64 in request body`,
      );
      return NextResponse.json(
        {
          success: false,
          message: "تصویر کاربر الزامی است.",
          request_id: requestId,
        },
        { status: 400 },
      );
    }

    const directives: GarmentDirectives = {
      pieces: pieces ?? category ?? garment_category ?? undefined,
      fit: fit ?? garment_fit ?? undefined,
      waistLayering: waistLayering ?? waist_layering ?? undefined,
      styling: styling ?? description ?? garment_description ?? undefined,
      textGraphics: textGraphics ?? text_graphics ?? undefined,
    };

    // Strictly normalize person image Base64
    stageStart = Date.now();
    const personDataUrl = cleanAndNormalizeDataUrl(person_image_base64);
    mark(
      "person-image-normalize",
      stageStart,
      `${Math.round(personDataUrl.length / 1024)}KB`,
    );

    // 3. Run Garment Resolution + Vision Pre-Pass in parallel
    stageStart = Date.now();
    const cleanGarmentPath = (garment_url || "/garments/garment-1.jpg").replace(
      /^\//,
      "",
    );
    const localGarmentPath = path.join(
      process.cwd(),
      "public",
      cleanGarmentPath,
    );

    const resolveGarmentPromise = (async (): Promise<string> => {
      if (fs.existsSync(localGarmentPath)) {
        const gBuf = fs.readFileSync(localGarmentPath);
        const ext =
          path.extname(cleanGarmentPath).toLowerCase().replace(".", "") ||
          "jpeg";
        const mime = ext === "png" ? "image/png" : "image/jpeg";
        return `data:${mime};base64,${gBuf.toString("base64")}`;
      }
      addLog(
        "WARN",
        `[${requestId}] Garment not found locally at ${localGarmentPath}, fetching via origin`,
      );
      const origin = req.nextUrl.origin;
      const gRes = await fetch(`${origin}/${cleanGarmentPath}`, {
        signal: AbortSignal.timeout(15000),
      });
      const gBuf = Buffer.from(await gRes.arrayBuffer());
      return `data:image/jpeg;base64,${gBuf.toString("base64")}`;
    })();

    const [garmentDataUrl, sceneAnalysis] = await Promise.all([
      resolveGarmentPromise,
      analyzePersonImage(requestId, personDataUrl),
    ]);
    mark("garment-resolve+vision-prepass", stageStart);

    // Build final prompt with dynamic scene targets
    const promptText = buildVtonPrompt(directives, sceneAnalysis);

    let lastError = "";

    // 4. Model Pipeline Execution
    for (const [idx, model] of MODELS_PRIORITY.entries()) {
      addLog(
        "INFO",
        `[${requestId}] ➡️ Attempt ${idx + 1}/${MODELS_PRIORITY.length}: model [${model}]`,
      );
      const modelAttemptStart = Date.now();
      try {
        const resultBuffer = await callModelApi(
          requestId,
          model,
          personDataUrl,
          garmentDataUrl,
          promptText,
        );
        mark(`model:${model}`, modelAttemptStart);
        addLog(
          "INFO",
          `[${requestId}] 🎉 Try-on succeeded with model [${model}] in ${Date.now() - reqStart}ms total`,
        );

        const updatedCount = currentCount + 1;
        limitsData[userKey] = { date: today, count: updatedCount };
        saveLimitsData(limitsData);

        const remainingTries = Math.max(0, DAILY_LIMIT - updatedCount);

        // 5. Save Test Session on Disk
        stageStart = Date.now();
        try {
          const storageDir = getStorageDir();
          const sessionId = `${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
          const personBuffer = Buffer.from(
            personDataUrl.split(",")[1],
            "base64",
          );
          const garmentBuffer = Buffer.from(
            garmentDataUrl.split(",")[1],
            "base64",
          );

          fs.writeFileSync(
            path.join(storageDir, `session_${sessionId}_person.jpg`),
            personBuffer,
          );
          fs.writeFileSync(
            path.join(storageDir, `session_${sessionId}_garment.jpg`),
            garmentBuffer,
          );
          fs.writeFileSync(
            path.join(storageDir, `session_${sessionId}_result.png`),
            resultBuffer,
          );

          const sessionMeta = {
            id: sessionId,
            personUrl: `/api/media/session_${sessionId}_person.jpg`,
            garmentUrl: `/api/media/session_${sessionId}_garment.jpg`,
            resultUrl: `/api/media/session_${sessionId}_result.png`,
            modelUsed: model,
            userKey,
            directives,
            sceneAnalysis, // Logged for easy debugging
            createdAt: new Date().toISOString(),
          };

          fs.writeFileSync(
            path.join(storageDir, `session_${sessionId}_meta.json`),
            JSON.stringify(sessionMeta, null, 2),
          );
          mark("session-disk-write", stageStart);
        } catch (fsErr: any) {
          addLog(
            "WARN",
            `[${requestId}] Non-fatal disk write notice: ${fsErr.message}`,
          );
        }

        mark("TOTAL", reqStart);
        addLog(
          "INFO",
          `[${requestId}] 📊 STAGE SUMMARY: ${JSON.stringify(stageTimes)}`,
        );

        const response = NextResponse.json({
          success: true,
          message: "پرو لباس با موفقیت انجام شد.",
          model_used: model,
          remaining_tries: remainingTries,
          request_id: requestId,
          result_image: `data:image/png;base64,${resultBuffer.toString("base64")}`,
        });

        if (newCookie) {
          response.cookies.set({
            name: "vton_uid",
            value: newCookie,
            httpOnly: true,
            maxAge: 60 * 60 * 24 * 365,
            path: "/",
            sameSite: "lax",
          });
        }

        return response;
      } catch (err: any) {
        const causeDetail = err?.cause
          ? ` (Cause: ${err.cause.code || err.cause.message || JSON.stringify(err.cause)})`
          : "";
        lastError = `${err.message}${causeDetail}`;
        const failMs = mark(`model:${model}:failed`, modelAttemptStart);

        addLog(
          "ERROR",
          `[${requestId}] ❌ Model [${model}] failed after ${failMs}ms: ${lastError}`,
        );
      }
    }

    mark("TOTAL (all models failed)", reqStart);
    addLog(
      "INFO",
      `[${requestId}] 📊 STAGE SUMMARY: ${JSON.stringify(stageTimes)}`,
    );

    const farsiMsg = lastError.includes("CONTENT_FILTER_TRIGGERED")
      ? "تصویر ارسالی توسط فیلتر هوشمند مسدود شد. لطفاً از تصویر دیگری با پوشش مناسب‌تر استفاده کنید."
      : `خطا در پردازش تصویر توسط هوش مصنوعی: ${lastError}`;

    return NextResponse.json(
      { success: false, message: farsiMsg, request_id: requestId },
      { status: 422 },
    );
  } catch (error: any) {
    mark("TOTAL (crashed)", reqStart);
    addLog(
      "ERROR",
      `[${requestId}] 💥 CRITICAL POST crash after ${Date.now() - reqStart}ms: ${error.message}`,
      error.stack,
    );
    return NextResponse.json(
      {
        success: false,
        message: `خطای سرور: ${error.message}`,
        request_id: requestId,
      },
      { status: 500 },
    );
  }
}
