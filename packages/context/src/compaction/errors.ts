/**
 * What providers say when a request is longer than the model's context
 * window, lowercased. Each is a phrase that names the input's length, never
 * a bare error code a provider also uses for other bad parameters.
 */
const OVERFLOW_TEXTS: readonly (string | RegExp)[] = [
  // Anthropic, also through Bedrock: "prompt is too long: N tokens > M maximum"
  "prompt is too long",
  "input length and max_tokens exceed context limit",
  "decrease input length or max_tokens",
  // OpenAI Chat Completions, and the many APIs that copy it (DeepSeek,
  // OpenRouter, Groq, older vLLM)
  "maximum context length",
  "reduce the length of the messages",
  // OpenAI Responses: "Your input exceeds the context window of this model"
  "exceeds the context window",
  "context_length_exceeded",
  // Mistral
  "tokens in the prompt exceeds",
  "use a shorter prompt",
  // Amazon Bedrock (Converse)
  "input is too long for requested model",
  // DashScope (Qwen): "Range of input length should be [1, 98304]". Its code,
  // InternalError.Algo.InvalidParameter, comes with every bad parameter. The
  // range starts at 1, but no host sends a shorter input: every request
  // carries a system prompt and a message, and DashScope answers an empty
  // message list with another error
  "range of input length",
  // Gemini: "The input token count (N) exceeds the maximum number of tokens
  // allowed (M)"
  /input token count.{0,40}exceeds the maximum/,
  // xAI: "This model's maximum prompt length is N but the request contains M"
  "maximum prompt length is",
  // Moonshot (Kimi): "Your request exceeded model token limit: N"
  "exceeded model token limit",
  // vLLM: "The decoder prompt (length N) is longer than the maximum model
  // length of M"
  "longer than the maximum model length",
  // llama.cpp server: "request (N tokens) exceeds the available context
  // size (M tokens)", type exceed_context_size_error
  "exceeds the available context size",
  "exceed_context_size_error",
];

function fieldText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The message alone: a string, or an error's `message` */
function messageText(error: unknown): string {
  if (typeof error === "string") {
    return error;
  }
  return typeof error === "object" && error !== null
    ? fieldText((error as Record<string, unknown>).message)
    : "";
}

/**
 * The text an error carries: its message, plus the code and type fields an
 * SDK error keeps beside it, on the error and on the body it parsed. The
 * listed phrases are safe to look for there: each names the input's length.
 */
function errorText(error: unknown): string {
  if (typeof error === "string") {
    return error;
  }
  if (typeof error !== "object" || error === null) {
    return "";
  }
  const fields = (o: Record<string, unknown>) =>
    [o.message, o.code, o.type].map(fieldText);
  const outer = error as Record<string, unknown>;
  const body =
    typeof outer.error === "object" && outer.error !== null
      ? fields(outer.error as Record<string, unknown>)
      : [];
  return [...fields(outer), ...body].join(" ");
}

/**
 * Whether a provider rejected a request as longer than the model's context
 * window: the error a host recovers from by compacting and sending again.
 * It takes an error, an SDK error object or the message itself.
 */
export function isContextOverflowError(error: unknown): boolean {
  // An OpenAI-style 400 that names the context, worded in a way not listed:
  // both words in the message itself. An SDK error keeps the type
  // invalid_request_error beside the message of almost every 400, a schema
  // error's "In context=('properties', ...)" among them
  const message = messageText(error).toLowerCase();
  if (
    message.includes("invalid_request_error") &&
    message.includes("context")
  ) {
    return true;
  }
  const text = errorText(error).toLowerCase();
  return OVERFLOW_TEXTS.some((pattern) =>
    typeof pattern === "string" ? text.includes(pattern) : pattern.test(text),
  );
}
