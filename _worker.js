/**
 * I'm Still Here — Cloudflare Pages Worker (_worker.js)
 * - Automatic Square Card-on-File Voice Credits Billing (333 credits per $5.00 auto-reload increment)
 * - Enforces user Spending Limit ($5 / $10 / $20 / $50) — auto-reverts to Free Voice at cap
 * - Server-side ElevenLabs Flash v2.5 TTS (/api/tts) with Cloudflare Edge Cache (0-cost repeats)
 * - Server-side Voice Cloning (/api/clone-voice, /api/trial-clone-sample, /api/delete-voice)
 * - Password Unlock (/api/billing/unlock-password) for unlimited owner/VIP access
 *
 * Required Cloudflare Pages Bindings & Secrets:
 *   KV Namespace Binding: ISH_KV
 *   Secret: ELEVENLABS_API_KEY
 *   Secret: SQUARE_ACCESS_TOKEN
 *   Variable: SQUARE_APP_ID
 *   Variable: SQUARE_LOCATION_ID
 *   Variable: SQUARE_ENV ("production" or "sandbox")
 *   Variable (optional): VOICE_UNLOCK_PASSWORD (defaults to "Sk8bo@rd$4201800")
 */

const PRICE_PER_MIN_USD = 0.15;
const LOAD_INCREMENT_CENTS = 500; // $5.00 minimum increment to protect margin against card fees
const LOAD_INCREMENT_USD = 5.00;
const ELEVENLABS_MODEL = "eleven_flash_v2_5";

const BUILTIN_VOICES = {
  drdirt: "lDCUjTfpUp0juDMpli5K",
  adam: "pNInz6obpgDQGcFmaJgB",
  rachel: "21m00Tcm4TlvDq8ikWAM"
};

const FREE_AI_MODEL = "@cf/deepgram/aura-2-en";
const FREE_AI_SPEAKERS = new Set(["luna", "apollo", "athena", "orion", "asteria", "arcas"]);

function getExpectedPassword(env) {
  const envPw = String(env.VOICE_UNLOCK_PASSWORD || "").trim();
  if (envPw && envPw.toLowerCase() !== "drdirt") return envPw.toLowerCase();
  return "sk8bo@rd$4201800";
}


function jsonResponse(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      ...extraHeaders
    }
  });
}

function getSquareBaseUrl(env) {
  return String(env.SQUARE_ENV || "production").toLowerCase() === "sandbox"
    ? "https://connect.squareupsandbox.com"
    : "https://connect.squareup.com";
}

function randomHex(byteLen = 24) {
  const arr = new Uint8Array(byteLen);
  crypto.getRandomValues(arr);
  return Array.from(arr).map(b => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(input) {
  const data = new TextEncoder().encode(input);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuffer)).map(b => b.toString(16).padStart(2, "0")).join("");
}

function sanitizeAccountForClient(acc) {
  if (!acc) return null;
  return {
    email: acc.email,
    balanceUsd: Number((acc.balanceUsd || 0).toFixed(4)),
    totalChargedUsd: Number((acc.totalChargedUsd || 0).toFixed(2)),
    spendLimitUsd: Number(acc.spendLimitUsd || 5.00),
    minutesUsed: Number((acc.minutesUsed || 0).toFixed(2)),
    autoReload: acc.autoReload !== false,
    hasCard: Boolean(acc.squareCardId),
    cardBrand: acc.cardBrand || "",
    cardLast4: acc.cardLast4 || "",
    passwordUnlocked: Boolean(acc.passwordUnlocked)
  };
}

async function getSessionAccount(request, env) {
  if (!env.ISH_KV) return { session: null, account: null };
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token) return { session: null, account: null };
  try {
    const session = await env.ISH_KV.get(`session:${token}`, "json");
    if (!session || !session.email) return { session: null, account: null };
    const account = await env.ISH_KV.get(`acct:${session.email}`, "json");
    return { session: { ...session, token }, account };
  } catch (_) {
    return { session: null, account: null };
  }
}

async function saveAccount(env, account) {
  if (!env.ISH_KV || !account || !account.email) return;
  account.updatedAt = Date.now();
  await env.ISH_KV.put(`acct:${account.email}`, JSON.stringify(account));
}

async function squareFetch(env, path, method = "POST", bodyObj = null) {
  const base = getSquareBaseUrl(env);
  const opts = {
    method,
    headers: {
      "Square-Version": "2024-10-17",
      "Authorization": `Bearer ${env.SQUARE_ACCESS_TOKEN}`,
      "Content-Type": "application/json"
    }
  };
  if (bodyObj) opts.body = JSON.stringify(bodyObj);
  const res = await fetch(`${base}${path}`, opts);
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

async function chargeCardOnFile(env, account, amountCents = LOAD_INCREMENT_CENTS, note = "I'm Still Here Voice Reload") {
  if (!env.SQUARE_ACCESS_TOKEN || !env.SQUARE_LOCATION_ID) {
    return { ok: false, error: "Square billing is not configured on the server yet." };
  }
  if (!account.squareCardId || !account.squareCustomerId) {
    return { ok: false, error: "No card on file." };
  }

  const payRes = await squareFetch(env, "/v2/payments", "POST", {
    idempotency_key: crypto.randomUUID(),
    source_id: account.squareCardId,
    customer_id: account.squareCustomerId,
    location_id: env.SQUARE_LOCATION_ID,
    amount_money: {
      amount: amountCents,
      currency: "USD"
    },
    autocomplete: true,
    note
  });

  if (!payRes.ok || !payRes.data.payment) {
    const detail = payRes.data?.errors?.[0]?.detail || "Card charge was declined.";
    return { ok: false, error: detail };
  }
  return { ok: true, payment: payRes.data.payment };
}

/* ==================== ROUTE HANDLERS ==================== */
function handleConfig(env) {
  const squareReady = Boolean(env.SQUARE_ACCESS_TOKEN && env.SQUARE_APP_ID && env.SQUARE_LOCATION_ID);
  return jsonResponse({
    billingConfigured: squareReady && Boolean(env.ISH_KV),
    kvConfigured: Boolean(env.ISH_KV),
    elevenLabsConfigured: Boolean(env.ELEVENLABS_API_KEY),
    workersAiConfigured: Boolean(env.AI),
    squareAppId: env.SQUARE_APP_ID || "",
    squareLocationId: env.SQUARE_LOCATION_ID || "",
    squareEnv: String(env.SQUARE_ENV || "production").toLowerCase(),
    pricePerMinUsd: PRICE_PER_MIN_USD,
    loadIncrementUsd: LOAD_INCREMENT_USD
  });
}

async function handleAccountRegister(request, env) {
  if (!env.ISH_KV) {
    return jsonResponse({ error: "KV storage (ISH_KV) is not bound in Cloudflare Pages yet." }, 503);
  }
  const body = await request.json().catch(() => ({}));
  const email = String(body.email || "").trim().toLowerCase();
  if (!email || !email.includes("@")) {
    return jsonResponse({ error: "Please enter a valid email address." }, 400);
  }

  let account = await env.ISH_KV.get(`acct:${email}`, "json");
  if (!account) {
    account = {
      email,
      balanceUsd: 0,
      totalChargedUsd: 0,
      spendLimitUsd: 5.00,
      minutesUsed: 0,
      autoReload: true,
      squareCustomerId: null,
      squareCardId: null,
      cardBrand: "",
      cardLast4: "",
      passwordUnlocked: false,
      createdAt: Date.now()
    };
    await saveAccount(env, account);
  }

  const token = randomHex(24);
  await env.ISH_KV.put(
    `session:${token}`,
    JSON.stringify({ email, createdAt: Date.now() }),
    { expirationTtl: 60 * 60 * 24 * 60 } // 60 days
  );

  return jsonResponse({
    token,
    account: sanitizeAccountForClient(account)
  });
}

async function handleAccountMe(request, env) {
  const { account } = await getSessionAccount(request, env);
  if (!account) return jsonResponse({ error: "Not signed in." }, 401);
  return jsonResponse({ account: sanitizeAccountForClient(account) });
}

async function handleSaveCard(request, env) {
  if (!env.ISH_KV) return jsonResponse({ error: "KV storage (ISH_KV) is not bound." }, 503);
  if (!env.SQUARE_ACCESS_TOKEN || !env.SQUARE_LOCATION_ID) {
    return jsonResponse({ error: "Square billing secrets are not configured on Cloudflare Pages." }, 503);
  }

  const { account } = await getSessionAccount(request, env);
  if (!account) return jsonResponse({ error: "Sign in with your email first." }, 401);

  const body = await request.json().catch(() => ({}));
  const sourceId = String(body.sourceId || "").trim();
  const spendLimitUsd = Math.max(5, Math.min(200, Number(body.spendLimitUsd || account.spendLimitUsd || 5)));
  const autoReload = body.autoReload !== false;

  if (!sourceId) return jsonResponse({ error: "Missing card token from Square." }, 400);

  // 1. Create Square Customer if not yet created
  if (!account.squareCustomerId) {
    const custRes = await squareFetch(env, "/v2/customers", "POST", {
      idempotency_key: crypto.randomUUID(),
      email_address: account.email,
      reference_id: account.email
    });
    if (!custRes.ok || !custRes.data.customer?.id) {
      return jsonResponse({ error: custRes.data?.errors?.[0]?.detail || "Could not create Square customer." }, 502);
    }
    account.squareCustomerId = custRes.data.customer.id;
  }

  // 2. Save Card on File in Square
  const cardRes = await squareFetch(env, "/v2/cards", "POST", {
    idempotency_key: crypto.randomUUID(),
    source_id: sourceId,
    card: {
      customer_id: account.squareCustomerId
    }
  });
  if (!cardRes.ok || !cardRes.data.card?.id) {
    return jsonResponse({ error: cardRes.data?.errors?.[0]?.detail || "Could not save card on file." }, 502);
  }

  const card = cardRes.data.card;
  account.squareCardId = card.id;
  account.cardBrand = card.card_brand || "CARD";
  account.cardLast4 = card.last_4 || "";
  account.spendLimitUsd = spendLimitUsd;
  account.autoReload = autoReload;

  // 3. Charge initial $5.00 load if balance is below $1.00 and under spend limit
  let initialCharged = false;
  if (account.balanceUsd < 1.00 && (account.totalChargedUsd + LOAD_INCREMENT_USD) <= account.spendLimitUsd) {
    const charge = await chargeCardOnFile(env, account, LOAD_INCREMENT_CENTS, "I'm Still Here — Initial $5.00 Voice Load");
    if (!charge.ok) {
      await saveAccount(env, account);
      return jsonResponse({ error: `Card saved, but initial $5.00 charge failed: ${charge.error}` }, 402);
    }
    account.balanceUsd = Number((account.balanceUsd + LOAD_INCREMENT_USD).toFixed(4));
    account.totalChargedUsd = Number((account.totalChargedUsd + LOAD_INCREMENT_USD).toFixed(2));
    initialCharged = true;
  }

  await saveAccount(env, account);
  return jsonResponse({
    ok: true,
    initialCharged,
    account: sanitizeAccountForClient(account)
  });
}

async function handleBillingSettings(request, env) {
  const { account } = await getSessionAccount(request, env);
  if (!account) return jsonResponse({ error: "Sign in with your email first." }, 401);

  const body = await request.json().catch(() => ({}));
  if (body.spendLimitUsd !== undefined) {
    account.spendLimitUsd = Math.max(5, Math.min(200, Number(body.spendLimitUsd) || 5));
  }
  if (body.autoReload !== undefined) {
    account.autoReload = Boolean(body.autoReload);
  }
  if (body.resetCycle === true) {
    account.totalChargedUsd = 0;
  }
  await saveAccount(env, account);
  return jsonResponse({ ok: true, account: sanitizeAccountForClient(account) });
}

async function handleRemoveCard(request, env) {
  const { account } = await getSessionAccount(request, env);
  if (!account) return jsonResponse({ error: "Not signed in." }, 401);

  if (account.squareCardId && env.SQUARE_ACCESS_TOKEN) {
    await squareFetch(env, `/v2/cards/${encodeURIComponent(account.squareCardId)}/disable`, "POST").catch(() => {});
  }
  account.squareCardId = null;
  account.cardBrand = "";
  account.cardLast4 = "";
  account.autoReload = false;
  await saveAccount(env, account);
  return jsonResponse({ ok: true, account: sanitizeAccountForClient(account) });
}

async function handleUnlockPassword(request, env) {
  const body = await request.json().catch(() => ({}));
  const pw = String(body.password || "").trim().toLowerCase();
  const expected = getExpectedPassword(env);
  if (!pw || pw !== expected) {
    return jsonResponse({ ok: false, error: "Incorrect voice password." }, 401);
  }

  const { account } = await getSessionAccount(request, env);
  if (account) {
    account.passwordUnlocked = true;
    await saveAccount(env, account);
  }
  return jsonResponse({
    ok: true,
    unlocked: true,
    account: account ? sanitizeAccountForClient(account) : null
  });
}

async function handleTTS(request, env, ctx) {
  if (!env.ELEVENLABS_API_KEY) {
    return jsonResponse({ error: "ELEVENLABS_API_KEY is not configured on the server.", fallbackToFree: true }, 503);
  }

  const body = await request.json().catch(() => ({}));
  const text = String(body.text || "").trim().slice(0, 600);
  if (!text) return jsonResponse({ error: "Missing text." }, 400);

  const rawVoice = String(body.voiceId || "drdirt").trim();
  const resolvedVoice = BUILTIN_VOICES[rawVoice] || rawVoice;
  const isFreeSample = Boolean(body.isFreeSample);
  const passwordHeader = String(request.headers.get("X-Voice-Password") || "").trim().toLowerCase();
  const expectedPw = getExpectedPassword(env);
  const hasPwHeader = Boolean(passwordHeader && passwordHeader === expectedPw);

  // 1. Check Cloudflare Edge Cache first (0-cost repeat playback!)
  const cache = caches.default;
  const normText = text.toLowerCase().replace(/\s+/g, " ").trim();
  const hash = await sha256Hex(`flash25|${resolvedVoice}|${normText}`);
  const cacheUrl = new URL(request.url);
  cacheUrl.pathname = `/tts-cache/flash25/${resolvedVoice}/${hash}`;
  const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });

  const cachedHit = await cache.match(cacheKey);
  if (cachedHit) {
    const h = new Headers(cachedHit.headers);
    h.set("X-ISH-Cache", "HIT");
    h.set("X-ISH-Charged-Usd", "0");
    return new Response(cachedHit.body, { status: 200, headers: h });
  }

  // 2. Authorization & Automatic Card-on-File Billing Check
  const { account } = await getSessionAccount(request, env);
  const isUnlocked = hasPwHeader || Boolean(account && account.passwordUnlocked);
  const minsCost = text.length / 1000;
  const dollarCost = minsCost * PRICE_PER_MIN_USD;
  let autoChargedUsd = 0;

  if (!isFreeSample && !isUnlocked) {
    if (!account) {
      return jsonResponse({ error: "Load a card or unlock with password to use paid voices.", fallbackToFree: true }, 402);
    }

    if (account.balanceUsd < dollarCost) {
      // Attempt automatic $5.00 reload if card on file & within spending limit
      const canAutoCharge = account.autoReload !== false
        && Boolean(account.squareCardId)
        && (account.totalChargedUsd + LOAD_INCREMENT_USD) <= account.spendLimitUsd;

      if (!canAutoCharge) {
        return jsonResponse({
          error: "Spending limit reached or no card on file — switched to Free Voice.",
          limitReached: true,
          fallbackToFree: true,
          account: sanitizeAccountForClient(account)
        }, 402);
      }

      const charge = await chargeCardOnFile(env, account, LOAD_INCREMENT_CENTS, "I'm Still Here — Auto $5.00 Voice Reload");
      if (!charge.ok) {
        return jsonResponse({
          error: `Auto-reload failed (${charge.error}) — switched to Free Voice.`,
          fallbackToFree: true,
          account: sanitizeAccountForClient(account)
        }, 402);
      }

      account.balanceUsd = Number((account.balanceUsd + LOAD_INCREMENT_USD).toFixed(4));
      account.totalChargedUsd = Number((account.totalChargedUsd + LOAD_INCREMENT_USD).toFixed(2));
      autoChargedUsd = LOAD_INCREMENT_USD;
    }

    account.balanceUsd = Math.max(0, Number((account.balanceUsd - dollarCost).toFixed(4)));
    account.minutesUsed = Number(((account.minutesUsed || 0) + minsCost).toFixed(4));
    await saveAccount(env, account);
  }

  // 3. Call ElevenLabs Flash v2.5
  const elRes = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(resolvedVoice)}`, {
    method: "POST",
    headers: {
      "xi-api-key": env.ELEVENLABS_API_KEY,
      "Content-Type": "application/json",
      "Accept": "audio/mpeg"
    },
    body: JSON.stringify({
      text,
      model_id: ELEVENLABS_MODEL,
      voice_settings: { stability: 0.5, similarity_boost: 0.78 }
    })
  });

  if (!elRes.ok) {
    return jsonResponse({ error: `Voice service error (${elRes.status})`, fallbackToFree: true }, 502);
  }

  const audioBuf = await elRes.arrayBuffer();
  const respHeaders = {
    "Content-Type": "audio/mpeg",
    "Cache-Control": "public, max-age=31536000, immutable",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers": "X-ISH-Cache, X-ISH-Balance, X-ISH-Total-Charged, X-ISH-Auto-Charged, X-ISH-Minutes-Used",
    "X-ISH-Cache": "MISS",
    "X-ISH-Auto-Charged": String(autoChargedUsd)
  };
  if (account) {
    respHeaders["X-ISH-Balance"] = String(Number(account.balanceUsd.toFixed(4)));
    respHeaders["X-ISH-Total-Charged"] = String(Number(account.totalChargedUsd.toFixed(2)));
    respHeaders["X-ISH-Minutes-Used"] = String(Number((account.minutesUsed || 0).toFixed(2)));
  }

  const resp = new Response(audioBuf, { status: 200, headers: respHeaders });
  if (ctx?.waitUntil) {
    ctx.waitUntil(cache.put(cacheKey, resp.clone()).catch(() => {}));
  }
  return resp;
}

async function handleTrialCloneSample(request, env) {
  if (!env.ELEVENLABS_API_KEY) {
    return jsonResponse({ error: "ELEVENLABS_API_KEY is not configured." }, 503);
  }
  let tempVoiceId = null;
  try {
    const incoming = await request.formData();
    const audio = incoming.get("audio");
    const name = String(incoming.get("name") || "Trial").slice(0, 32);
    const text = String(incoming.get("text") || "In 0.2 miles, turn right onto Old Volcano Road. Attention, 2 packages at this stop.").slice(0, 220);
    if (!audio) return jsonResponse({ error: "Missing audio clip." }, 400);

    const addForm = new FormData();
    addForm.append("name", `ish-trial-${Date.now()}-${name}`);
    addForm.append("files", audio, audio.name || "sample.webm");
    const addRes = await fetch("https://api.elevenlabs.io/v1/voices/add", {
      method: "POST",
      headers: { "xi-api-key": env.ELEVENLABS_API_KEY },
      body: addForm
    });
    const addData = await addRes.json();
    if (!addRes.ok || !addData.voice_id) {
      return jsonResponse({ error: addData?.detail?.message || "Could not process voice sample." }, 502);
    }
    tempVoiceId = addData.voice_id;

    const ttsRes = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(tempVoiceId)}`, {
      method: "POST",
      headers: {
        "xi-api-key": env.ELEVENLABS_API_KEY,
        "Content-Type": "application/json",
        "Accept": "audio/mpeg"
      },
      body: JSON.stringify({
        text,
        model_id: ELEVENLABS_MODEL,
        voice_settings: { stability: 0.5, similarity_boost: 0.78 }
      })
    });
    if (!ttsRes.ok) return jsonResponse({ error: "Sample generation failed." }, 502);
    const buf = await ttsRes.arrayBuffer();
    return new Response(buf, {
      status: 200,
      headers: {
        "Content-Type": "audio/mpeg",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*"
      }
    });
  } catch (err) {
    return jsonResponse({ error: err.message || "Trial sample failed." }, 500);
  } finally {
    if (tempVoiceId) {
      await fetch(`https://api.elevenlabs.io/v1/voices/${encodeURIComponent(tempVoiceId)}`, {
        method: "DELETE",
        headers: { "xi-api-key": env.ELEVENLABS_API_KEY }
      }).catch(() => {});
    }
  }
}

async function handleCloneVoice(request, env) {
  if (!env.ELEVENLABS_API_KEY) {
    return jsonResponse({ error: "ELEVENLABS_API_KEY is not configured." }, 503);
  }

  const passwordHeader = String(request.headers.get("X-Voice-Password") || "").trim().toLowerCase();
  const expectedPw = getExpectedPassword(env);
  const { account } = await getSessionAccount(request, env);
  const authorized = (passwordHeader && passwordHeader === expectedPw)
    || Boolean(account && (account.passwordUnlocked || account.balanceUsd > 0 || account.squareCardId));

  if (!authorized) {
    return jsonResponse({ error: "Load a card on file or unlock with password to save a cloned voice." }, 402);
  }

  const incoming = await request.formData();
  const audio = incoming.get("audio");
  const name = String(incoming.get("name") || "My Cloned Voice").trim().slice(0, 40);
  if (!audio) return jsonResponse({ error: "Missing audio clip." }, 400);

  const outForm = new FormData();
  outForm.append("name", name);
  outForm.append("files", audio, audio.name || "sample.webm");
  const addRes = await fetch("https://api.elevenlabs.io/v1/voices/add", {
    method: "POST",
    headers: { "xi-api-key": env.ELEVENLABS_API_KEY },
    body: outForm
  });
  const data = await addRes.json();
  if (!addRes.ok || !data.voice_id) {
    return jsonResponse({ error: data?.detail?.message || "Clone failed." }, 502);
  }
  return jsonResponse({ voiceId: data.voice_id, name });
}

async function handleDeleteVoice(request, env) {
  if (!env.ELEVENLABS_API_KEY) return jsonResponse({ ok: true });
  const body = await request.json().catch(() => ({}));
  const voiceId = String(body.voiceId || "").trim();
  if (!voiceId || Object.values(BUILTIN_VOICES).includes(voiceId)) {
    return jsonResponse({ ok: false, error: "Protected voice." }, 400);
  }
  await fetch(`https://api.elevenlabs.io/v1/voices/${encodeURIComponent(voiceId)}`, {
    method: "DELETE",
    headers: { "xi-api-key": env.ELEVENLABS_API_KEY }
  }).catch(() => {});
  return jsonResponse({ ok: true });
}


async function handleFreeTTS(request, env, ctx) {
  if (!env.AI) {
    return jsonResponse({ error: "Workers AI binding (AI) is not attached in Cloudflare Pages yet.", fallbackToDevice: true }, 503);
  }

  const body = await request.json().catch(() => ({}));
  const text = String(body.text || "").trim().slice(0, 600);
  if (!text) return jsonResponse({ error: "Missing text." }, 400);

  const rawSpeaker = String(body.speaker || "luna").trim().toLowerCase();
  const speaker = FREE_AI_SPEAKERS.has(rawSpeaker) ? rawSpeaker : "luna";

  // 1. Check Cloudflare Edge Cache first (0 Neurons for repeated turns across all users!)
  const cache = caches.default;
  const normText = text.toLowerCase().replace(/\s+/g, " ").trim();
  const hash = await sha256Hex(`aura2|${speaker}|${normText}`);
  const cacheUrl = new URL(request.url);
  cacheUrl.pathname = `/tts-cache/aura2/${speaker}/${hash}`;
  const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });

  const cachedHit = await cache.match(cacheKey);
  if (cachedHit) {
    const h = new Headers(cachedHit.headers);
    h.set("X-ISH-Cache", "HIT");
    return new Response(cachedHit.body, { status: 200, headers: h });
  }

  // 2. Call Cloudflare Workers AI (@cf/deepgram/aura-2-en)
  try {
    const aiRes = await env.AI.run(FREE_AI_MODEL, {
      text,
      speaker,
      encoding: "mp3"
    });

    let audioBuf = null;
    if (aiRes instanceof Response) {
      audioBuf = await aiRes.arrayBuffer();
    } else if (aiRes instanceof ReadableStream) {
      audioBuf = await new Response(aiRes).arrayBuffer();
    } else if (aiRes instanceof ArrayBuffer) {
      audioBuf = aiRes;
    } else if (ArrayBuffer.isView(aiRes)) {
      audioBuf = aiRes.buffer.slice(aiRes.byteOffset, aiRes.byteOffset + aiRes.byteLength);
    } else if (aiRes && aiRes.audio) {
      if (typeof aiRes.audio === "string") {
        const bin = atob(aiRes.audio);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        audioBuf = bytes.buffer;
      } else if (aiRes.audio instanceof ReadableStream) {
        audioBuf = await new Response(aiRes.audio).arrayBuffer();
      }
    }

    if (!audioBuf || audioBuf.byteLength < 64) {
      return jsonResponse({ error: "Empty audio from Workers AI.", fallbackToDevice: true }, 502);
    }

    const resp = new Response(audioBuf, {
      status: 200,
      headers: {
        "Content-Type": "audio/mpeg",
        "Cache-Control": "public, max-age=31536000, immutable",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "X-ISH-Cache",
        "X-ISH-Cache": "MISS"
      }
    });

    if (ctx?.waitUntil) {
      ctx.waitUntil(cache.put(cacheKey, resp.clone()).catch(() => {}));
    }
    return resp;
  } catch (err) {
    return jsonResponse({
      error: err?.message || "Free AI voice temporarily unavailable.",
      fallbackToDevice: true
    }, 502);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Voice-Password"
        }
      });
    }

    if (url.pathname === "/api/config" && request.method === "GET") return handleConfig(env);
    if (url.pathname === "/api/account/register" && request.method === "POST") return handleAccountRegister(request, env);
    if (url.pathname === "/api/account/me" && request.method === "GET") return handleAccountMe(request, env);
    if (url.pathname === "/api/billing/save-card" && request.method === "POST") return handleSaveCard(request, env);
    if (url.pathname === "/api/billing/settings" && request.method === "POST") return handleBillingSettings(request, env);
    if (url.pathname === "/api/billing/remove-card" && request.method === "POST") return handleRemoveCard(request, env);
    if (url.pathname === "/api/billing/unlock-password" && request.method === "POST") return handleUnlockPassword(request, env);
    if (url.pathname === "/api/free-tts" && request.method === "POST") return handleFreeTTS(request, env, ctx);
    if (url.pathname === "/api/tts" && request.method === "POST") return handleTTS(request, env, ctx);
    if (url.pathname === "/api/trial-clone-sample" && request.method === "POST") return handleTrialCloneSample(request, env);
    if (url.pathname === "/api/clone-voice" && request.method === "POST") return handleCloneVoice(request, env);
    if (url.pathname === "/api/delete-voice" && request.method === "POST") return handleDeleteVoice(request, env);

    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Not Found", { status: 404 });
  }
};
