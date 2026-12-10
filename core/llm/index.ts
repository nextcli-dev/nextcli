import { ModelRole } from "@nextcli/config-yaml";
import { fetchwithRequestOptions } from "@nextcli/fetch";
import { findLlmInfo, isOneProviderBase } from "@nextcli/llm-info";
import {
  anthropicRequestThinkingBudget,
  BaseLlmApi,
  buildModelControlFields,
  ChatCompletionCreateParams,
  constructLlmApi,
  getContextOptions,
  getModelControls,
  type LLMConfig,
} from "@nextcli/openai-adapters";
import Handlebars from "handlebars";

import { DevDataSqliteDb } from "../data/devdataSqlite.js";
import { DataLogger } from "../data/log.js";
import { calculateRequestCost } from "./utils/calculateRequestCost.js";
import {
  CacheBehavior,
  ChatMessage,
  Chunk,
  CompletionOptions,
  ILLM,
  ILLMInteractionLog,
  ILLMLogger,
  LLMFullCompletionOptions,
  LLMOptions,
  MessageOption,
  ModelCapability,
  ModelInstaller,
  ModelPricing,
  PromptLog,
  PromptTemplate,
  RequestOptions,
  SerializedModelControls,
  TabAutocompleteOptions,
  TemplateType,
  Tool,
  ToolOverride,
  Usage,
} from "../index.js";
import { isAbortError } from "../util/isAbortError.js";
import { isLemonadeInstalled } from "../util/lemonadeHelper.js";
import { Logger } from "../util/Logger.js";
import mergeJson from "../util/merge.js";
import { renderChatMessage } from "../util/messageContent.js";
import { isOllamaInstalled } from "../util/ollamaHelper.js";
import { withExponentialBackoff } from "../util/withExponentialBackoff.js";

import {
  autodetectPromptTemplates,
  autodetectTemplateFunction,
  autodetectTemplateType,
  modelSupportsImages,
  modelSupportsReasoning,
} from "./autodetect.js";
import {
  DEFAULT_ARGS,
  DEFAULT_CONTEXT_LENGTH,
  DEFAULT_MAX_BATCH_SIZE,
  DEFAULT_MAX_CHUNK_SIZE,
  DEFAULT_MAX_TOKENS,
  DEFAULT_REASONING_TOKENS,
  LLMConfigurationStatuses,
} from "./constants.js";
import {
  compileChatMessages,
  countTokens,
  maxTokensThatFit,
  pruneRawPromptFromTop,
} from "./countTokens.js";
import {
  fromChatCompletionChunk,
  fromChatResponse,
  LlmApiRequestType,
  toChatBody,
  toCompleteBody,
  toFimBody,
} from "./openaiTypeConverters.js";
import { readStreamEnd, StreamEnd } from "./streamEnd.js";
import { applyToolOverrides } from "../tools/applyToolOverrides.js";

export class LLMError extends Error {
  constructor(
    message: string,
    public llm: ILLM,
  ) {
    super(message);
  }
}

export function isModelInstaller(provider: any): provider is ModelInstaller {
  return (
    provider &&
    typeof provider.installModel === "function" &&
    typeof provider.isInstallingModel === "function"
  );
}

type InteractionStatus = "in_progress" | "success" | "error" | "cancelled";

export abstract class BaseLLM implements ILLM {
  static providerName: string;
  static defaultOptions: Partial<LLMOptions> | undefined = undefined;
  // Provider capabilities (overridable by subclasses)
  protected supportsReasoningField: boolean = false;
  /**
   * The server cuts the answer short instead of rejecting a request whose
   * input leaves less than max_tokens (Ollama, llama.cpp and the servers
   * built on them), so pruning keeps only a small reserve for the answer.
   * Set it only for such a server: one that rejects the request (vLLM, TGI)
   * or drops the start of the prompt (text-generation-webui) keeps the full
   * reserve, and pruning, which keeps the system prompt, decides what goes.
   */
  readonly shortensAnswerToFit: boolean = false;
  protected supportsReasoningDetailsField: boolean = false;
  protected supportsReasoningContentField: boolean = false;

  get providerName(): string {
    return (this.constructor as typeof BaseLLM).providerName;
  }

  get underlyingProviderName(): string {
    return this.providerName;
  }

  autocompleteOptions?: Partial<TabAutocompleteOptions>;

  supportsFim(): boolean {
    return false;
  }

  supportsImages(): boolean {
    return modelSupportsImages(
      this.providerName,
      this.model,
      this.title,
      this.capabilities,
    );
  }

  supportsCompletions(): boolean {
    // OneProvider serves chat only: /completions and /beta/completions 404,
    // whatever provider name the config uses for it
    if (isOneProviderBase(this.apiBase)) {
      return false;
    }
    // A model config can turn the legacy endpoint off for any provider.
    // Only the config counts: the instance field is CompletionProvider's
    // switch for using the endpoint, and a class's defaultOptions value says
    // nothing about the host (OpenRouter, Nebius and SiliconFlow set false
    // but serve /completions)
    if (this._llmOptions.useLegacyCompletionsEndpoint === false) {
      return false;
    }
    if (["openai", "azure"].includes(this.providerName)) {
      if (
        this.apiBase?.includes("api.groq.com") ||
        this.apiBase?.includes("api.mistral.ai") ||
        this.apiBase?.includes(":1337") ||
        this.apiBase?.includes("integrate.api.nvidia.com")
      ) {
        // Jan + Groq + Mistral don't support completions : (
        // Seems to be going out of style...
        return false;
      }
    }
    // Hosts without a usable /completions (checked 2026-11-17): MiniMax
    // answers 404 there, Moonshot 403 "not open", and zAI documents only
    // chat/completions
    if (
      ["groq", "mistral", "deepseek", "minimax", "moonshot", "zAI"].includes(
        this.providerName,
      )
    ) {
      return false;
    }
    return true;
  }

  supportsPrefill(): boolean {
    return ["ollama", "anthropic", "mistral"].includes(this.providerName);
  }

  uniqueId: string;
  model: string;

  title?: string;
  baseChatSystemMessage?: string;
  basePlanSystemMessage?: string;
  baseAgentSystemMessage?: string;
  _contextLength: number | undefined;
  maxStopWords?: number | undefined;
  completionOptions: CompletionOptions;
  requestOptions?: RequestOptions;
  template?: TemplateType;
  promptTemplates?: Record<string, PromptTemplate>;
  templateMessages?: (messages: ChatMessage[]) => string;
  logger?: ILLMLogger;
  llmRequestHook?: (model: string, prompt: string) => any;
  apiKey?: string;

  // continueProperties
  apiKeyLocation?: string;
  envSecretLocations?: Record<string, string>;
  apiBase?: string;
  onPremProxyUrl?: string | null;
  pricing?: ModelPricing;

  cacheBehavior?: CacheBehavior;
  capabilities?: ModelCapability;
  roles?: ModelRole[];

  deployment?: string;
  apiVersion?: string;
  apiType?: string;
  region?: string;
  projectId?: string;
  accountId?: string;
  aiGatewaySlug?: string;
  profile?: string | undefined;
  accessKeyId?: string;
  secretAccessKey?: string;

  // For IBM watsonx
  deploymentId?: string;

  // Embedding options
  embeddingId: string;
  maxEmbeddingChunkSize: number;
  maxEmbeddingBatchSize: number;

  //URI to local block defining this LLM
  sourceFile?: string;

  isFromAutoDetect?: boolean;

  /** Tool overrides for this model */
  toolOverrides?: ToolOverride[];

  lastRequestId: string | undefined;

  private _llmOptions: LLMOptions;

  protected openaiAdapter?: BaseLlmApi;

  constructor(_options: LLMOptions) {
    this._llmOptions = _options;
    this.lastRequestId = undefined;

    // Set default options
    const options = {
      title: (this.constructor as typeof BaseLLM).providerName,
      ...(this.constructor as typeof BaseLLM).defaultOptions,
      ..._options,
    };

    this.model = options.model;
    // Use @nextcli/llm-info package to autodetect certain parameters
    // The API base decides which catalog applies: a custom OpenAI-compatible
    // endpoint gets none, Groq's or OneProvider's host gets theirs
    const llmInfo = findLlmInfo(
      this.model,
      this.underlyingProviderName,
      options.apiBase,
    );

    const templateType =
      options.template ?? autodetectTemplateType(options.model);

    this.title = options.title;
    this.uniqueId = options.uniqueId ?? "None";
    this.baseAgentSystemMessage = options.baseAgentSystemMessage;
    this.basePlanSystemMessage = options.basePlanSystemMessage;
    this.baseChatSystemMessage = options.baseChatSystemMessage;
    this._contextLength = options.contextLength ?? llmInfo?.contextLength;
    this.maxStopWords = options.maxStopWords ?? this.maxStopWords;
    this.completionOptions = {
      ...options.completionOptions,
      model: options.model || "gpt-4",
      maxTokens:
        options.completionOptions?.maxTokens ??
        (llmInfo?.maxCompletionTokens
          ? Math.min(
              llmInfo.maxCompletionTokens,
              // Even if the model has a large maxTokens, we don't want to use that every time,
              // because it takes away from the context length
              this.contextLength / 4,
            )
          : DEFAULT_MAX_TOKENS),
    };
    this.requestOptions = options.requestOptions;
    this.promptTemplates = {
      ...autodetectPromptTemplates(options.model, templateType),
      ...options.promptTemplates,
    };
    this.templateMessages =
      options.templateMessages ??
      autodetectTemplateFunction(
        options.model,
        this.providerName,
        options.template,
      ) ??
      undefined;
    this.logger = options.logger;
    this.llmRequestHook = options.llmRequestHook;
    this.apiKey = options.apiKey;

    // continueProperties
    this.apiKeyLocation = options.apiKeyLocation;
    this.envSecretLocations = options.envSecretLocations;
    this.apiBase = options.apiBase;
    this.pricing = options.pricing;

    this.onPremProxyUrl = options.onPremProxyUrl;

    this.aiGatewaySlug = options.aiGatewaySlug;
    this.cacheBehavior = options.cacheBehavior;

    // watsonx deploymentId
    this.deploymentId = options.deploymentId;

    if (this.apiBase && !this.apiBase.endsWith("/")) {
      this.apiBase = `${this.apiBase}/`;
    }
    this.accountId = options.accountId;
    this.capabilities = options.capabilities;
    this.roles = options.roles;

    this.deployment = options.deployment;
    this.apiVersion = options.apiVersion;
    this.apiType = options.apiType;
    this.region = options.region;
    this.projectId = options.projectId;
    this.profile = options.profile;
    this.accessKeyId = options.accessKeyId;
    this.secretAccessKey = options.secretAccessKey;

    this.openaiAdapter = this.createOpenAiAdapter();

    this.maxEmbeddingBatchSize =
      options.maxEmbeddingBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
    this.maxEmbeddingChunkSize =
      options.maxEmbeddingChunkSize ?? DEFAULT_MAX_CHUNK_SIZE;
    this.embeddingId = `${this.constructor.name}::${this.model}::${this.maxEmbeddingChunkSize}`;

    this.autocompleteOptions = options.autocompleteOptions;
    this.sourceFile = options.sourceFile;
    this.isFromAutoDetect = options.isFromAutoDetect;
    this.toolOverrides = options.toolOverrides;
  }

  get contextLength() {
    return this._contextLength ?? DEFAULT_CONTEXT_LENGTH;
  }

  /**
   * Whether chat requests apply the model menu settings (effort, thinking,
   * fast). True for requests that go through the OpenAI adapter; providers
   * with their own request code override it.
   */
  protected supportsModelControls(): boolean {
    return this.shouldUseOpenAIAdapter("streamChat") && !!this.openaiAdapter;
  }

  getModelControls(): SerializedModelControls {
    const controls = getModelControls({
      provider: this.providerName,
      model: this.model,
      apiBase: this.apiBase,
      reasoningConfigured:
        this.completionOptions?.reasoning !== undefined ||
        !!this.completionOptions?.reasoningEffort,
    });
    // Providers with their own request code only read `reasoning`, so they
    // get thinking on or off and nothing else (see applyThinkingToReasoning)
    const reasoningOnly =
      this.completionOptions?.reasoning === true ||
      modelSupportsReasoning({
        title: this.title ?? this.model,
        provider: this.providerName,
        underlyingProviderName: this.underlyingProviderName,
        model: this.model,
      });
    const usable = this.supportsModelControls()
      ? controls
      : {
          ...controls,
          efforts: [],
          thinkingModes: reasoningOnly
            ? (["off", "shown"] as const).slice()
            : [],
          thinkingUnavailable: reasoningOnly
            ? { hidden: "This provider can only turn thinking on or off." }
            : {},
          defaultThinking: reasoningOnly ? ("shown" as const) : undefined,
          canShowThinking: reasoningOnly,
          thinkingNeedsEffort: false,
          effortNeedsThinking: false,
          fast: false,
        };
    return {
      ...usable,
      contextOptions: getContextOptions(
        controls.maxContextLength,
        this.contextLength,
      ),
      defaultContextLength: this.contextLength,
    };
  }

  /**
   * The thinking budget a chat request with these options reserves inside
   * its max_tokens, none with thinking off. Through the adapter, Claude's
   * comes from the request's control fields, as its Anthropic request
   * derives it (Vertex AI's and OneProvider's Claude); otherwise it is the
   * configured one. Providers with their own Claude request override this.
   */
  thinkingBudgetTokens(options: LLMFullCompletionOptions): number {
    const merged: CompletionOptions = { ...this.completionOptions, ...options };
    if (merged.thinking === "off" || merged.reasoning === false) {
      return 0;
    }
    const claude = this.supportsModelControls()
      ? anthropicRequestThinkingBudget({
          model: merged.model,
          max_tokens: merged.maxTokens,
          ...this.modelControlFields(merged),
        })
      : 0;
    return claude || (merged.reasoningBudgetTokens ?? 0);
  }

  /**
   * For providers that only read `reasoning` (Ollama's think, Cohere...),
   * turns the menu's thinking mode into it, with the default budget the
   * extension has always sent.
   */
  private applyThinkingToReasoning(
    options: CompletionOptions,
  ): CompletionOptions {
    if (options.thinking === undefined || this.supportsModelControls()) {
      return options;
    }
    const reasoning = options.thinking !== "off";
    return {
      ...options,
      reasoning,
      reasoningBudgetTokens:
        reasoning && this.underlyingProviderName !== "ollama"
          ? (options.reasoningBudgetTokens ?? DEFAULT_REASONING_TOKENS)
          : options.reasoningBudgetTokens,
    };
  }

  /** Request fields for the model menu settings in the completion options */
  protected modelControlFields(
    options: CompletionOptions,
  ): Record<string, unknown> {
    if (
      options.thinking === undefined &&
      options.reasoningEffort === undefined &&
      !options.fast
    ) {
      return {};
    }
    return buildModelControlFields(
      {
        provider: this.providerName,
        model: options.model,
        apiBase: this.apiBase,
      },
      {
        effort: options.reasoningEffort,
        thinking: options.thinking,
        fast: options.fast,
      },
    );
  }

  getConfigurationStatus() {
    return LLMConfigurationStatuses.VALID;
  }

  /** The adapter config for this model; subclasses add their settings */
  protected adapterConfig(): LLMConfig {
    return {
      provider: this.providerName as any,
      apiKey: this.apiKey ?? "",
      apiBase: this.apiBase,
      requestOptions: this.requestOptions,
      env: this._llmOptions.env,
      useResponsesApi: this._llmOptions.useResponsesApi,
    } as LLMConfig;
  }

  protected createOpenAiAdapter() {
    return constructLlmApi(this.adapterConfig());
  }

  listModels(): Promise<string[]> {
    return Promise.resolve([]);
  }

  private _templatePromptLikeMessages(prompt: string): string {
    if (!this.templateMessages) {
      return prompt;
    }

    // NOTE system message no longer supported here

    const msgs: ChatMessage[] = [{ role: "user", content: prompt }];

    return this.templateMessages(msgs);
  }

  private _logEnd(
    model: string,
    prompt: string,
    completion: string,
    thinking: string | undefined,
    interaction: ILLMInteractionLog | undefined,
    usage: Usage | undefined,
    error?: any,
    streamEnd?: StreamEnd,
  ): InteractionStatus {
    // The prompt is the whole conversation, and tokenizing it here blocks the
    // extension host for seconds once a conversation is long. The provider's
    // count is exact and costs nothing, so the estimate is only for providers
    // that report none
    let promptTokens =
      usage && usage.promptTokens > 0
        ? usage.promptTokens
        : this.countTokens(prompt);
    let generatedTokens = this.countTokens(completion);
    let thinkingTokens = thinking ? this.countTokens(thinking) : 0;

    void DevDataSqliteDb.logTokensGenerated(
      model,
      this.providerName,
      promptTokens,
      generatedTokens,
    );

    void DataLogger.getInstance().logDevData({
      name: "tokensGenerated",
      data: {
        model: model,
        provider: this.underlyingProviderName,
        promptTokens: promptTokens,
        generatedTokens: generatedTokens,
      },
    });

    if (typeof error === "undefined") {
      interaction?.logItem({
        kind: "success",
        promptTokens,
        generatedTokens,
        thinkingTokens,
        usage,
        ...(streamEnd && {
          finishReason: streamEnd.finishReason ?? "none (stream closed early)",
        }),
      });
      return "success";
    } else {
      if (isAbortError(error)) {
        interaction?.logItem({
          kind: "cancel",
          promptTokens,
          generatedTokens,
          thinkingTokens,
          usage,
        });
        return "cancelled";
      } else {
        console.log(error);
        interaction?.logItem({
          kind: "error",
          name: error.name,
          message: error.message,
          promptTokens,
          generatedTokens,
          thinkingTokens,
          usage,
        });
        return "error";
      }
    }
  }

  private async parseError(resp: any): Promise<Error> {
    let text = await resp.text();

    if (resp.status === 404 && !resp.url.includes("/v1")) {
      const parsedError = JSON.parse(text);
      const errorMessageRaw = parsedError?.error ?? parsedError?.message;
      const error =
        typeof errorMessageRaw === "string"
          ? errorMessageRaw.replace(/"/g, "'")
          : undefined;
      let model = error?.match(/model '(.*)' not found/)?.[1];
      if (model && resp.url.match("127.0.0.1:11434")) {
        text = `The model "${model}" was not found. To download it, run \`ollama run ${model}\`.`;
        return new LLMError(text, this); // No need to add HTTP status details
      } else if (text.includes("/api/chat")) {
        text =
          "The /api/chat endpoint was not found. This may mean that you are using an older version of Ollama that does not support /api/chat. Upgrading to the latest version will solve the issue.";
      } else {
        text =
          "This may mean that you forgot to add '/v1' to the end of your 'apiBase' in config.json.";
      }
    } else if (resp.status === 404 && resp.url.includes("api.openai.com")) {
      text =
        "You may need to add pre-paid credits before using the OpenAI API.";
    } else if (
      resp.status === 401 &&
      (resp.url.includes("api.mistral.ai") ||
        resp.url.includes("codestral.mistral.ai"))
    ) {
      if (resp.url.includes("codestral.mistral.ai")) {
        return new Error(
          "You are using a Mistral API key, which is not compatible with the Codestral API. Please either obtain a Codestral API key, or use the Mistral API by setting 'apiBase' to 'https://api.mistral.ai/v1' in config.json.",
        );
      } else {
        return new Error(
          "You are using a Codestral API key, which is not compatible with the Mistral API. Please either obtain a Mistral API key, or use the the Codestral API by setting 'apiBase' to 'https://codestral.mistral.ai/v1' in config.json.",
        );
      }
    }
    return new Error(
      `HTTP ${resp.status} ${resp.statusText} from ${resp.url}\n\n${text}`,
    );
  }

  fetch(url: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    // Custom Node.js fetch
    const customFetch = async (input: URL | RequestInfo, init: any) => {
      try {
        const resp = await fetchwithRequestOptions(
          new URL(input as any),
          { ...init },
          { ...this.requestOptions },
        );

        // Error mapping to be more helpful
        if (!resp.ok) {
          if (resp.status === 499) {
            return resp; // client side cancellation
          }

          const error = await this.parseError(resp);
          throw error;
        }

        return resp;
      } catch (e: any) {
        Logger.error(e, {
          context: "llm_fetch",
          url: String(input),
          method: init?.method || "GET",
          model: this.model,
          provider: this.providerName,
        });

        // Errors to ignore
        if (e.message.includes("/api/tags")) {
          throw new Error(`Error fetching tags: ${e.message}`);
        } else if (e.message.includes("/api/show")) {
          throw new Error(
            `HTTP ${e.response.status} ${e.response.statusText} from ${e.response.url}\n\n${e.response.body}`,
          );
        } else {
          if (!isAbortError(e)) {
            // Don't pollute console with abort errors. Check on name instead of instanceof, to avoid importing node-fetch here
            console.debug(
              `${e.message}\n\nCode: ${e.code}\nError number: ${e.errno}\nSyscall: ${e.erroredSysCall}\nType: ${e.type}\n\n${e.stack}`,
            );
          }
          if (
            e.code === "ECONNREFUSED" &&
            e.message.includes("http://127.0.0.1:11434")
          ) {
            const message = (await isOllamaInstalled())
              ? "Unable to connect to local Ollama instance. Ollama may not be running."
              : "Unable to connect to local Ollama instance. Ollama may not be installed or may not running.";
            throw new Error(message);
          }
          if (
            e.code === "ECONNREFUSED" &&
            e.message.includes("http://localhost:8000")
          ) {
            const isInstalled = await isLemonadeInstalled();
            let message: string;
            if (process.platform === "linux") {
              // On Linux, isLemonadeInstalled checks if it's running (via health endpoint)
              message =
                "Unable to connect to local Lemonade instance. Please ensure Lemonade is running. Visit http://lemonade-server.ai for setup instructions.";
            } else {
              // On Windows, we can check if it's installed
              message = isInstalled
                ? "Unable to connect to local Lemonade instance. Lemonade server may not be running."
                : "Unable to connect to local Lemonade instance. Lemonade may not be installed or may not be running.";
            }
            throw new Error(message);
          }
        }
        throw e;
      }
    };
    return withExponentialBackoff<Response>(
      () => customFetch(url, init) as any,
      5,
      0.5,
    );
  }

  private _parseCompletionOptions(options: LLMFullCompletionOptions) {
    const log = options.log ?? true;
    const raw = options.raw ?? false;
    options.log = undefined;

    const completionOptions: CompletionOptions = mergeJson(
      this.completionOptions,
      options,
    );

    return { completionOptions, logEnabled: log, raw };
  }

  private _formatChatMessages(messages: ChatMessage[]): string {
    const msgsCopy = messages ? messages.map((msg) => ({ ...msg })) : [];
    let formatted = "";
    for (const msg of msgsCopy) {
      formatted += this._formatChatMessage(msg);
    }
    return formatted;
  }

  private _formatChatMessage(msg: ChatMessage): string {
    let contentToShow = renderChatMessage(msg);
    if (msg.role === "assistant" && msg.toolCalls?.length) {
      contentToShow +=
        "\n" +
        msg.toolCalls
          ?.map(
            (toolCall) =>
              `${toolCall.function?.name}(${toolCall.function?.arguments})`,
          )
          .join("\n");
    }

    return `<${msg.role}>\n${contentToShow}\n\n`;
  }

  protected async *_streamFim(
    prefix: string,
    suffix: string,
    signal: AbortSignal,
    options: CompletionOptions,
  ): AsyncGenerator<string, PromptLog> {
    throw new Error("Not implemented");
  }

  protected useOpenAIAdapterFor: (LlmApiRequestType | "*")[] = [];

  private shouldUseOpenAIAdapter(requestType: LlmApiRequestType) {
    return (
      this.useOpenAIAdapterFor.includes(requestType) ||
      this.useOpenAIAdapterFor.includes("*")
    );
  }

  async *streamFim(
    prefix: string,
    suffix: string,
    signal: AbortSignal,
    options: LLMFullCompletionOptions = {},
  ): AsyncGenerator<string> {
    this.lastRequestId = undefined;
    const { completionOptions, logEnabled } =
      this._parseCompletionOptions(options);
    const interaction = logEnabled
      ? this.logger?.createInteractionLog()
      : undefined;
    let status: InteractionStatus = "in_progress";

    const fimLog = `Prefix: ${prefix}\nSuffix: ${suffix}`;
    if (logEnabled) {
      interaction?.logItem({
        kind: "startFim",
        prefix,
        suffix,
        options: this.optionsAsSent(completionOptions),
        provider: this.providerName,
        apiBase: this.apiBase,
        pricing: this.pricing,
      });
      if (this.llmRequestHook) {
        this.llmRequestHook(completionOptions.model, fimLog);
      }
    }

    let completion = "";
    try {
      if (this.shouldUseOpenAIAdapter("streamFim") && this.openaiAdapter) {
        const stream = this.openaiAdapter.fimStream(
          toFimBody(prefix, suffix, completionOptions),
          signal,
        );
        for await (const chunk of stream) {
          if (!this.lastRequestId && typeof (chunk as any).id === "string") {
            this.lastRequestId = (chunk as any).id;
          }
          const result = fromChatCompletionChunk(chunk);
          if (result) {
            const content = renderChatMessage(result);
            const formattedContent = this._formatChatMessage(result);
            interaction?.logItem({
              kind: "chunk",
              chunk: formattedContent,
            });

            completion += formattedContent;
            yield content;
          }
        }
      } else {
        for await (const chunk of this._streamFim(
          prefix,
          suffix,
          signal,
          completionOptions,
        )) {
          interaction?.logItem({
            kind: "chunk",
            chunk,
          });

          completion += chunk;
          yield chunk;
        }
      }

      status = this._logEnd(
        completionOptions.model,
        fimLog,
        completion,
        undefined,
        interaction,
        undefined,
      );
    } catch (e) {
      Logger.error(e as Error, {
        context: "llm_stream_fim",
        model: completionOptions.model,
        provider: this.providerName,
        useOpenAIAdapter: this.shouldUseOpenAIAdapter("streamFim"),
      });

      status = this._logEnd(
        completionOptions.model,
        fimLog,
        completion,
        undefined,
        interaction,
        undefined,
        e,
      );
      throw e;
    } finally {
      if (status === "in_progress") {
        this._logEnd(
          completionOptions.model,
          fimLog,
          completion,
          undefined,
          interaction,
          undefined,
          "cancel",
        );
      }
    }

    return {
      prompt: fimLog,
      completion,
      completionOptions,
    };
  }

  async *streamComplete(
    _prompt: string,
    signal: AbortSignal,
    options: LLMFullCompletionOptions = {},
  ) {
    this.lastRequestId = undefined;
    const { completionOptions, logEnabled, raw } =
      this._parseCompletionOptions(options);
    const interaction = logEnabled
      ? this.logger?.createInteractionLog()
      : undefined;
    let status: InteractionStatus = "in_progress";

    let prompt = pruneRawPromptFromTop(
      completionOptions.model,
      this.contextLength,
      _prompt,
      completionOptions.maxTokens ?? DEFAULT_MAX_TOKENS,
    );

    if (!raw) {
      prompt = this._templatePromptLikeMessages(prompt);
    }

    if (logEnabled) {
      interaction?.logItem({
        kind: "startComplete",
        prompt,
        options: this.optionsAsSent(completionOptions),
        provider: this.providerName,
        apiBase: this.apiBase,
        pricing: this.pricing,
      });
      if (this.llmRequestHook) {
        this.llmRequestHook(completionOptions.model, prompt);
      }
    }

    let completion = "";
    try {
      if (this.shouldUseOpenAIAdapter("streamComplete") && this.openaiAdapter) {
        if (completionOptions.stream === false) {
          // Stream false
          const response = await this.openaiAdapter.completionNonStream(
            { ...toCompleteBody(prompt, completionOptions), stream: false },
            signal,
          );
          this.lastRequestId = response.id ?? this.lastRequestId;
          completion = response.choices[0]?.text ?? "";
          yield completion;
        } else {
          // Stream true
          for await (const chunk of this.openaiAdapter.completionStream(
            {
              ...toCompleteBody(prompt, completionOptions),
              stream: true,
            },
            signal,
          )) {
            if (!this.lastRequestId && typeof (chunk as any).id === "string") {
              this.lastRequestId = (chunk as any).id;
            }
            const content = chunk.choices[0]?.text ?? "";
            completion += content;
            interaction?.logItem({
              kind: "chunk",
              chunk: content,
            });
            yield content;
          }
        }
      } else {
        for await (const chunk of this._streamComplete(
          prompt,
          signal,
          completionOptions,
        )) {
          completion += chunk;
          interaction?.logItem({
            kind: "chunk",
            chunk,
          });
          yield chunk;
        }
      }
      status = this._logEnd(
        completionOptions.model,
        prompt,
        completion,
        undefined,
        interaction,
        undefined,
      );
    } catch (e) {
      Logger.error(e as Error, {
        context: "llm_stream_complete",
        model: completionOptions.model,
        provider: this.providerName,
        useOpenAIAdapter: this.shouldUseOpenAIAdapter("streamComplete"),
        streamEnabled: completionOptions.stream !== false,
      });

      status = this._logEnd(
        completionOptions.model,
        prompt,
        completion,
        undefined,
        interaction,
        undefined,
        e,
      );
      throw e;
    } finally {
      if (status === "in_progress") {
        this._logEnd(
          completionOptions.model,
          prompt,
          completion,
          undefined,
          interaction,
          undefined,
          "cancel",
        );
      }
    }

    return {
      modelTitle: this.title ?? completionOptions.model,
      modelProvider: this.underlyingProviderName,
      prompt,
      completion,
      completionOptions,
    };
  }

  async complete(
    _prompt: string,
    signal: AbortSignal,
    options: LLMFullCompletionOptions = {},
  ) {
    this.lastRequestId = undefined;
    const { completionOptions, logEnabled, raw } =
      this._parseCompletionOptions(options);
    const interaction = logEnabled
      ? this.logger?.createInteractionLog()
      : undefined;
    let status: InteractionStatus = "in_progress";

    let prompt = pruneRawPromptFromTop(
      completionOptions.model,
      this.contextLength,
      _prompt,
      completionOptions.maxTokens ?? DEFAULT_MAX_TOKENS,
    );

    if (!raw) {
      prompt = this._templatePromptLikeMessages(prompt);
    }

    if (logEnabled) {
      interaction?.logItem({
        kind: "startComplete",
        prompt: prompt,
        options: this.optionsAsSent(completionOptions),
        provider: this.providerName,
        apiBase: this.apiBase,
        pricing: this.pricing,
      });
      if (this.llmRequestHook) {
        this.llmRequestHook(completionOptions.model, prompt);
      }
    }

    let completion: string = "";

    try {
      if (this.shouldUseOpenAIAdapter("complete") && this.openaiAdapter) {
        const result = await this.openaiAdapter.completionNonStream(
          {
            ...toCompleteBody(prompt, completionOptions),
            stream: false,
          },
          signal,
        );
        this.lastRequestId = result.id ?? this.lastRequestId;
        completion = result.choices[0].text;
      } else {
        completion = await this._complete(prompt, signal, completionOptions);
      }

      interaction?.logItem({
        kind: "chunk",
        chunk: completion,
      });

      status = this._logEnd(
        completionOptions.model,
        prompt,
        completion,
        undefined,
        interaction,
        undefined,
      );
    } catch (e) {
      Logger.error(e as Error, {
        context: "llm_complete",
        model: completionOptions.model,
        provider: this.providerName,
        useOpenAIAdapter: this.shouldUseOpenAIAdapter("complete"),
      });

      status = this._logEnd(
        completionOptions.model,
        prompt,
        completion,
        undefined,
        interaction,
        undefined,
        e,
      );
      throw e;
    } finally {
      if (status === "in_progress") {
        this._logEnd(
          completionOptions.model,
          prompt,
          completion,
          undefined,
          interaction,
          undefined,
          "cancel",
        );
      }
    }

    return completion;
  }

  async chat(
    messages: ChatMessage[],
    signal: AbortSignal,
    options: LLMFullCompletionOptions = {},
  ) {
    let completion = "";
    for await (const message of this.streamChat(messages, signal, options)) {
      // The answer only: callers store or parse it (summaries, titles, edits)
      if (message.role !== "thinking") {
        completion += renderChatMessage(message);
      }
    }
    return { role: "assistant" as const, content: completion };
  }

  /**
   * For a server that rejects an over-long request, max_tokens lowered to
   * what the window leaves after the messages, so the request fits. The
   * pruner keeps at least a quarter of the window free for it.
   */
  private fitMaxTokens(
    options: CompletionOptions,
    messages: ChatMessage[],
    tools: Tool[] | undefined,
    contextLength: number | undefined,
  ): CompletionOptions {
    if (
      this.shortensAnswerToFit ||
      contextLength === undefined ||
      options.maxTokens === undefined
    ) {
      return options;
    }
    return {
      ...options,
      maxTokens: maxTokensThatFit({
        modelName: options.model,
        messages,
        tools,
        contextLength,
        maxTokens: options.maxTokens,
      }),
    };
  }

  compileChatMessages(
    message: ChatMessage[],
    options: LLMFullCompletionOptions,
    systemParts?: { label: string; chars: number }[],
    includeSnapshot = false,
  ) {
    let { completionOptions } = this._parseCompletionOptions(options);
    completionOptions = this._modifyCompletionOptions(completionOptions);

    return compileChatMessages({
      modelName: completionOptions.model,
      msgs: message,
      knownContextLength: options.contextLength ?? this._contextLength,
      maxTokens: completionOptions.maxTokens ?? DEFAULT_MAX_TOKENS,
      supportsImages: this.supportsImages(),
      tools: options.tools,
      systemParts,
      includeSnapshot,
      shortensAnswerToFit: this.shortensAnswerToFit,
    });
  }

  protected modifyChatBody(
    body: ChatCompletionCreateParams,
  ): ChatCompletionCreateParams {
    return body;
  }

  private _modifyCompletionOptions(
    completionOptions: CompletionOptions,
  ): CompletionOptions {
    return completionOptions;
  }

  // Update the processChatChunk method:
  private processChatChunk(
    chunk: ChatMessage,
    interaction: ILLMInteractionLog | undefined,
  ): {
    completion: string[];
    thinking: string[];
    usage: Usage | null;
    chunk: ChatMessage;
    /** False for a message that only reports usage: it isn't yielded */
    show: boolean;
  } {
    const completion: string[] = [];
    const thinking: string[] = [];
    let usage: Usage | null = null;

    // Native providers report usage as a message of its own. It is metadata
    // of the call: shown, it became an empty step in the chat
    if (
      chunk.role === "assistant" &&
      chunk.usage &&
      !renderChatMessage(chunk) &&
      !chunk.toolCalls?.length
    ) {
      return { completion, thinking, usage: chunk.usage, chunk, show: false };
    }

    if (chunk.role === "assistant") {
      completion.push(this._formatChatMessage(chunk));
    } else if (chunk.role === "thinking" && typeof chunk.content === "string") {
      thinking.push(chunk.content);
    }

    interaction?.logItem({
      kind: "message",
      message: chunk,
    });

    if (chunk.role === "assistant" && chunk.usage) {
      usage = chunk.usage;
    }

    return {
      completion,
      thinking,
      usage,
      chunk,
      show: true,
    };
  }

  private canUseOpenAIResponses(options: CompletionOptions): boolean {
    return (
      this.providerName === "openai" &&
      this._llmOptions.useResponsesApi !== false &&
      typeof (this as any)._streamResponses === "function" &&
      (this as any).isOSeriesOrGpt5PlusModel(options.model)
    );
  }

  private async *openAIAdapterStream(
    body: ChatCompletionCreateParams,
    signal: AbortSignal,
    onCitations: (c: string[]) => void,
    streamEnd: StreamEnd,
  ): AsyncGenerator<ChatMessage> {
    const stream = this.openaiAdapter!.chatCompletionStream(
      { ...body, stream: true },
      signal,
    );
    for await (const chunk of stream) {
      if (!this.lastRequestId && typeof (chunk as any).id === "string") {
        this.lastRequestId = (chunk as any).id;
      }
      // Read before converting: usage-only chunks convert to nothing
      readStreamEnd(streamEnd, chunk as any);
      const chatChunk = fromChatCompletionChunk(chunk as any);
      if (chatChunk) {
        yield chatChunk;
      }
      if ((chunk as any).citations && Array.isArray((chunk as any).citations)) {
        onCitations((chunk as any).citations);
      }
    }
  }

  private async *openAIAdapterNonStream(
    body: ChatCompletionCreateParams,
    signal: AbortSignal,
    streamEnd: StreamEnd,
  ): AsyncGenerator<ChatMessage> {
    const response = await this.openaiAdapter!.chatCompletionNonStream(
      { ...body, stream: false },
      signal,
    );
    this.lastRequestId = response.id ?? this.lastRequestId;
    // A whole response has the finish reason and usage a stream's chunks do
    readStreamEnd(streamEnd, response as any);
    const messages = fromChatResponse(response as any);
    for (const msg of messages) {
      yield msg;
    }
  }

  private async *responsesStream(
    messages: ChatMessage[],
    signal: AbortSignal,
    options: CompletionOptions,
    streamEnd: StreamEnd,
  ): AsyncGenerator<ChatMessage> {
    const g = (this as any)._streamResponses(
      messages,
      signal,
      options,
      streamEnd,
    ) as AsyncGenerator<ChatMessage>;
    for await (const m of g) {
      yield m;
    }
  }

  private async *responsesNonStream(
    messages: ChatMessage[],
    signal: AbortSignal,
    options: CompletionOptions,
    streamEnd: StreamEnd,
  ): AsyncGenerator<ChatMessage> {
    const msg = await (this as any)._responses(
      messages,
      signal,
      options,
      streamEnd,
    );
    // Reasoning, text and usage can come as several messages
    yield* [msg as ChatMessage | ChatMessage[]].flat();
  }

  /** Applies this model's tool overrides, warning about unknown tool names. */
  private applyModelToolOverrides(tools: LLMFullCompletionOptions["tools"]) {
    if (!this.toolOverrides?.length || !tools?.length) {
      return tools;
    }
    const { tools: overriddenTools, errors } = applyToolOverrides(
      tools,
      this.toolOverrides,
    );
    for (const error of errors) {
      if (!error.fatal) {
        console.warn(`Tool override warning: ${error.message}`);
      }
    }
    return overriddenTools;
  }

  /**
   * The options as the request carries them, for the interaction log: fast
   * only when the model has a fast mode the request sends, so a saved Fast
   * setting is never priced as a fast request that wasn't made
   */
  private optionsAsSent(options: CompletionOptions): CompletionOptions {
    return options.fast && !this.getModelControls().fast
      ? { ...options, fast: false }
      : options;
  }

  /** Logs the start of a chat request and calls the request hook, if any. */
  private logStartChat(
    interaction: ILLMInteractionLog | undefined,
    messages: ChatMessage[],
    options: CompletionOptions,
    prompt: string,
  ) {
    interaction?.logItem({
      kind: "startChat",
      messages,
      options: this.optionsAsSent(options),
      provider: this.providerName,
      apiBase: this.apiBase,
      pricing: this.pricing,
    });
    if (this.llmRequestHook) {
      this.llmRequestHook(options.model, prompt);
    }
  }

  // Update the streamChat method:
  async *streamChat(
    _messages: ChatMessage[],
    signal: AbortSignal,
    options: LLMFullCompletionOptions = {},
    messageOptions?: MessageOption,
  ): AsyncGenerator<ChatMessage, PromptLog> {
    this.lastRequestId = undefined;

    // Use the per-model tool overrides for the rest of this method
    const optionsWithOverrides = {
      ...options,
      tools: this.applyModelToolOverrides(options.tools),
    };

    let { completionOptions, logEnabled } =
      this._parseCompletionOptions(optionsWithOverrides);
    const interaction = logEnabled
      ? this.logger?.createInteractionLog()
      : undefined;
    let status: InteractionStatus = "in_progress";

    completionOptions = this.applyThinkingToReasoning(
      this._modifyCompletionOptions(completionOptions),
    );

    let messages = _messages;

    // If not precompiled, compile the chat messages
    if (!messageOptions?.precompiled) {
      const { compiledChatMessages } = compileChatMessages({
        modelName: completionOptions.model,
        msgs: _messages,
        knownContextLength: options.contextLength ?? this._contextLength,
        maxTokens: completionOptions.maxTokens ?? DEFAULT_MAX_TOKENS,
        supportsImages: this.supportsImages(),
        tools: optionsWithOverrides.tools,
        shortensAnswerToFit: this.shortensAnswerToFit,
      });

      messages = compiledChatMessages;
    }
    completionOptions = this.fitMaxTokens(
      completionOptions,
      messages,
      optionsWithOverrides.tools,
      options.contextLength ?? this._contextLength,
    );

    const messagesCopy = [...messages]; // templateMessages may modify messages.

    const prompt = this.templateMessages
      ? this.templateMessages(messagesCopy)
      : this._formatChatMessages(messagesCopy);

    // Performance optimization: Use arrays instead of string concatenation.
    // String concatenation in loops creates new string objects for each operation,
    // which is O(n²) for n chunks. Arrays with push() are O(1) per operation,
    // making the total O(n). We join() only once at the end.
    const thinking: string[] = [];
    const completion: string[] = [];
    let usage: Usage | undefined = undefined;
    let citations: null | string[] = null;
    // Set only on the OpenAI adapter's and Responses API's paths, which read
    // the raw response
    let streamEnd: StreamEnd | undefined = undefined;

    try {
      // Each path logs startChat once: the adapter path adds the request body.
      if (this.templateMessages) {
        if (logEnabled) {
          this.logStartChat(interaction, messages, completionOptions, prompt);
        }
        for await (const chunk of this._streamComplete(
          prompt,
          signal,
          completionOptions,
        )) {
          completion.push(chunk);
          interaction?.logItem({
            kind: "chunk",
            chunk: chunk,
          });
          yield { role: "assistant", content: chunk };
        }
      } else {
        if (this.shouldUseOpenAIAdapter("streamChat") && this.openaiAdapter) {
          let body = toChatBody(messages, completionOptions, {
            includeReasoningField: this.supportsReasoningField,
            includeReasoningDetailsField: this.supportsReasoningDetailsField,
            includeReasoningContentField: this.supportsReasoningContentField,
          });
          // nextcli_* fields are read by the adapter and never sent on
          body = {
            ...body,
            ...this.modelControlFields(completionOptions),
          } as ChatCompletionCreateParams;
          body = this.modifyChatBody(body);

          if (logEnabled) {
            this.logStartChat(
              interaction,
              messages,
              {
                ...completionOptions,
                requestBody: body,
              } as CompletionOptions,
              prompt,
            );
          }

          const canUseResponses = this.canUseOpenAIResponses(completionOptions);
          const useStream = completionOptions.stream !== false;

          let iterable: AsyncIterable<ChatMessage>;
          if (canUseResponses) {
            streamEnd = {};
            iterable = useStream
              ? this.responsesStream(
                  messages,
                  signal,
                  completionOptions,
                  streamEnd,
                )
              : this.responsesNonStream(
                  messages,
                  signal,
                  completionOptions,
                  streamEnd,
                );
          } else if (useStream) {
            streamEnd = {};
            iterable = this.openAIAdapterStream(
              body,
              signal,
              (c) => {
                if (!citations) {
                  citations = c;
                }
              },
              streamEnd,
            );
          } else {
            streamEnd = {};
            iterable = this.openAIAdapterNonStream(body, signal, streamEnd);
          }

          for await (const chunk of iterable) {
            const result = this.processChatChunk(chunk, interaction);
            completion.push(...result.completion);
            thinking.push(...result.thinking);
            if (result.usage !== null) {
              usage = result.usage;
            }
            if (result.show) {
              yield result.chunk;
            }
          }
          // Read from the raw response, where it can't be lost in conversion
          usage ??= streamEnd?.usage;
        } else {
          if (logEnabled) {
            this.logStartChat(interaction, messages, completionOptions, prompt);
          }

          for await (const chunk of this._streamChat(
            messages,
            signal,
            completionOptions,
          )) {
            const result = this.processChatChunk(chunk, interaction);
            completion.push(...result.completion);
            thinking.push(...result.thinking);
            if (result.usage !== null) {
              usage = result.usage;
            }
            if (result.show) {
              yield result.chunk;
            }
          }
        }
      }

      if (citations) {
        const cits = citations as string[];
        interaction?.logItem({
          kind: "message",
          message: {
            role: "assistant",
            content: `\n\nCitations:\n${cits.map((c: string, i: number) => `${i + 1}: ${c}`).join("\n")}\n\n`,
          },
        });
      }

      status = this._logEnd(
        completionOptions.model,
        prompt,
        completion.join(""),
        thinking.join(""),
        interaction,
        usage,
        undefined,
        streamEnd,
      );
    } catch (e) {
      Logger.error(e as Error, {
        context: "llm_stream_chat",
        model: completionOptions.model,
        provider: this.providerName,
        useOpenAIAdapter: this.shouldUseOpenAIAdapter("streamChat"),
        streamEnabled: completionOptions.stream !== false,
        templateMessages: !!this.templateMessages,
      });

      status = this._logEnd(
        completionOptions.model,
        prompt,
        completion.join(""),
        thinking.join(""),
        interaction,
        usage,
        e,
      );
      throw e;
    } finally {
      if (status === "in_progress") {
        this._logEnd(
          completionOptions.model,
          prompt,
          completion.join(""),
          undefined,
          interaction,
          usage,
          "cancel",
        );
      }
    }
    /*
  TODO: According to: https://docs.anthropic.com/en/docs/build-with-claude/extended-thinking
  During tool use, you must pass thinking and redacted_thinking blocks back to the API,
  and you must include the complete unmodified block back to the API. This is critical
  for maintaining the model's reasoning flow and conversation integrity.

  On the other hand, adding thinking and redacted_thinking blocks are ignored on subsequent
  requests when not using tools, so it's the simplest option to always add to history.
  */

    return {
      modelTitle: this.title ?? completionOptions.model,
      modelProvider: this.underlyingProviderName,
      prompt,
      completion: completion.join(""),
      ...(usage && { usage }),
      ...this.responseCost(usage, completionOptions),
      ...(streamEnd && {
        finishReason: streamEnd.finishReason,
        streamEndedWithoutFinish: !streamEnd.finishReason,
        outputTokens: streamEnd.outputTokens,
      }),
    };
  }

  /**
   * A response's cost, priced like the console prices an interaction, so a
   * saved session keeps what each response cost when it ran. Nothing when
   * the provider sent no usage or the price is unknown.
   */
  private responseCost(
    usage: Usage | undefined,
    options: CompletionOptions,
  ): Pick<PromptLog, "costUsd" | "priced"> {
    const price =
      usage &&
      calculateRequestCost(this.providerName, options.model, usage, {
        apiBase: this.apiBase,
        fast: options.fast,
        pricing: this.pricing,
      });
    return price ? { costUsd: price.cost, priced: price.priced } : {};
  }

  getBatchedChunks(chunks: string[]): string[][] {
    const batchedChunks = [];

    for (let i = 0; i < chunks.length; i += this.maxEmbeddingBatchSize) {
      batchedChunks.push(chunks.slice(i, i + this.maxEmbeddingBatchSize));
    }

    return batchedChunks;
  }

  async embed(chunks: string[]): Promise<number[][]> {
    const batches = this.getBatchedChunks(chunks);

    return (
      await Promise.all(
        batches.map(async (batch) => {
          if (batch.length === 0) {
            return [];
          }

          const embeddings = await withExponentialBackoff<number[][]>(
            async () => {
              if (this.shouldUseOpenAIAdapter("embed") && this.openaiAdapter) {
                const result = await this.openaiAdapter.embed({
                  model: this.model,
                  input: batch,
                });
                return result.data.map((chunk) => chunk.embedding);
              }

              return await this._embed(batch);
            },
          );

          return embeddings;
        }),
      )
    ).flat();
  }

  async rerank(query: string, chunks: Chunk[]): Promise<number[]> {
    if (this.shouldUseOpenAIAdapter("rerank") && this.openaiAdapter) {
      const results = await this.openaiAdapter.rerank({
        model: this.model,
        query,
        documents: chunks.map((chunk) => chunk.content),
      });

      // Standard OpenAI format
      if (results.data && Array.isArray(results.data)) {
        return results.data
          .sort((a, b) => a.index - b.index)
          .map((result) => result.relevance_score);
      }

      throw new Error(
        `Unexpected rerank response format from ${this.providerName}. ` +
          `Expected 'data' array but got: ${JSON.stringify(Object.keys(results))}`,
      );
    }

    throw new Error(
      `Reranking is not supported for provider type ${this.providerName}`,
    );
  }

  protected async *_streamComplete(
    prompt: string,
    signal: AbortSignal,
    options: CompletionOptions,
  ): AsyncGenerator<string> {
    throw new Error("Not implemented");
  }

  protected async *_streamChat(
    messages: ChatMessage[],
    signal: AbortSignal,
    options: CompletionOptions,
  ): AsyncGenerator<ChatMessage> {
    if (!this.templateMessages) {
      throw new Error(
        "You must either implement templateMessages or _streamChat",
      );
    }

    for await (const chunk of this._streamComplete(
      this.templateMessages(messages),
      signal,
      options,
    )) {
      yield { role: "assistant", content: chunk };
    }
  }

  protected async _complete(
    prompt: string,
    signal: AbortSignal,
    options: CompletionOptions,
  ) {
    let completion = "";
    for await (const chunk of this._streamComplete(prompt, signal, options)) {
      completion += chunk;
    }
    return completion;
  }

  protected async _embed(chunks: string[]): Promise<number[][]> {
    throw new Error(
      `Embedding is not supported for provider type ${this.providerName}`,
    );
  }

  countTokens(text: string): number {
    return countTokens(text, this.model);
  }

  protected collectArgs(options: CompletionOptions): any {
    return {
      ...DEFAULT_ARGS,
      // model: this.model,
      ...options,
    };
  }

  public renderPromptTemplate(
    template: PromptTemplate,
    history: ChatMessage[],
    otherData: Record<string, string>,
    canPutWordsInModelsMouth = false,
  ): string | ChatMessage[] {
    if (typeof template === "string") {
      const data: any = {
        history: history,
        ...otherData,
      };
      if (history.length > 0 && history[0].role === "system") {
        data.system_message = history.shift()!.content;
      }

      const compiledTemplate = Handlebars.compile(template);
      return compiledTemplate(data);
    }
    const rendered = template(history, {
      ...otherData,
      supportsCompletions: this.supportsCompletions() ? "true" : "false",
      supportsPrefill: this.supportsPrefill() ? "true" : "false",
    });
    if (
      typeof rendered !== "string" &&
      rendered[rendered.length - 1]?.role === "assistant" &&
      !canPutWordsInModelsMouth
    ) {
      // Some providers don't allow you to put words in the model's mouth
      // So we have to manually compile the prompt template and use
      // raw /completions, not /chat/completions
      const templateMessages = autodetectTemplateFunction(
        this.model,
        this.providerName,
        autodetectTemplateType(this.model),
      );
      if (templateMessages) {
        return templateMessages(rendered);
      }
    }
    return rendered;
  }
}
