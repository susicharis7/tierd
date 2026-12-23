/*
 * Calls one candidate model and returns its parsed JSON reply plus timing,
 * token usage and which JSON mode was used.
 *
 * Works with any OpenAI-compatible /chat/completions API: Groq, Gemini's
 * OpenAI endpoint, OpenRouter, Together, DeepSeek, ...
 *
 * A candidate is a plain config object, see
 * scripts/compare-models/candidates.example.json.
 */

const REQUEST_TIMEOUT_MS = 180_000;

function parseJsonLoose(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function schemaReminder(schema) {
  return `\n\nReply with a single JSON object that matches this JSON schema exactly, and nothing else:\n${JSON.stringify(schema)}`;
}

function resolveApiKey(candidate) {
  const envName = candidate.apiKeyEnv;
  return envName ? (process.env[envName] ?? "").trim() : "";
}

/** Pure: the request body for an OpenAI-compatible chat completion. */
function buildOpenAiRequest(candidate, { system, user, schema }, jsonMode) {
  const body = {
    model: candidate.model,
    messages: [
      { role: "system", content: system },
      { role: "user", content: jsonMode === "json_schema" ? user : user + schemaReminder(schema) },
    ],
    ...(candidate.params ?? {}),
  };
  if (jsonMode === "json_schema") {
    body.response_format = {
      type: "json_schema",
      json_schema: { name: "developer_analysis", strict: true, schema },
    };
  } else if (jsonMode === "json_object") {
    body.response_format = { type: "json_object" };
  }
  return body;
}

async function postChatCompletion(candidate, body) {
  const apiKey = resolveApiKey(candidate);
  if (!apiKey) throw new Error(`Missing API key: set ${candidate.apiKeyEnv} in backend/.env`);
  const response = await fetch(`${candidate.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  return { status: response.status, ok: response.ok, text };
}

async function callOpenAiCompatible(candidate, prompt) {
  let jsonMode = candidate.jsonMode ?? "json_schema";
  let result = await postChatCompletion(candidate, buildOpenAiRequest(candidate, prompt, jsonMode));

  // Some models on a provider reject strict schemas; retry once in plain JSON mode.
  if (!result.ok && result.status === 400 && jsonMode === "json_schema" && /response_format|json_schema|schema/i.test(result.text)) {
    jsonMode = "json_object";
    result = await postChatCompletion(candidate, buildOpenAiRequest(candidate, prompt, jsonMode));
  }

  if (!result.ok) {
    throw new Error(`HTTP ${result.status}: ${result.text.slice(0, 500)}`);
  }

  const payload = parseJsonLoose(result.text) ?? {};
  const content = payload?.choices?.[0]?.message?.content ?? "";
  const finishReason = payload?.choices?.[0]?.finish_reason ?? null;
  return {
    parsed: parseJsonLoose(content),
    rawText: content,
    finishReason,
    servedModel: payload?.model ?? candidate.model,
    fallbackUsed: false,
    jsonMode,
    usage: {
      inputTokens: payload?.usage?.prompt_tokens ?? null,
      outputTokens: payload?.usage?.completion_tokens ?? null,
    },
  };
}

function estimateCostUsd(candidate, usage) {
  const price = candidate.pricePerMTokUsd;
  if (!price || usage.inputTokens == null || usage.outputTokens == null) return null;
  return (usage.inputTokens * price.input + usage.outputTokens * price.output) / 1_000_000;
}

/**
 * Never throws: failures come back as { ok: false, error }.
 */
async function callCandidate(candidate, prompt) {
  const started = Date.now();
  try {
    const result = await callOpenAiCompatible(candidate, prompt);
    return {
      ok: true,
      ...result,
      latencyMs: Date.now() - started,
      costUsd: estimateCostUsd(candidate, result.usage),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      latencyMs: Date.now() - started,
    };
  }
}

/** Lists model IDs a candidate's provider currently serves. */
async function listModels(candidate) {
  const apiKey = resolveApiKey(candidate);
  if (!apiKey) throw new Error(`Missing API key: set ${candidate.apiKeyEnv} in backend/.env`);
  const response = await fetch(`${candidate.baseUrl.replace(/\/$/, "")}/models`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  const payload = await response.json();
  return (payload?.data ?? []).map((m) => m.id).sort();
}

module.exports = {
  buildOpenAiRequest,
  callCandidate,
  listModels,
  parseJsonLoose,
};
