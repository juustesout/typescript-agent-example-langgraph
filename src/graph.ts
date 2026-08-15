import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";

export type ResearchSummary = {
  keyword: string;
  topResults: Array<{
    rank: number;
    title: string;
    url: string;
    snippet: string;
  }>;
  scrapedSources: Array<{
    rank: number;
    url: string;
    title: string;
    content: string;
  }>;
};

/**
 * Result of the reviewer pass.
 *
 * approval is explicit, so the graph can decide whether to publish or loop back to
 * the writer with a revision prompt.
 */
export type ReviewResult = {
  approved: boolean;
  score: number;
  issues: string[];
  requiredChanges: string[];
  summary: string;
};

/**
 * Final article draft as passed from the writer to the reviewer and publisher.
 */
export type DraftArticle = {
  title: string;
  summary: string;
  outline: string[];
  content: string;
  metaDescription: string;
  slug: string;
};

export type PublishPayload = {
  title: string;
  content: string;
  status: string;
  slug: string;
  excerpt: string;
  meta: {
    seo_title: string;
    meta_description: string;
  };
};

/**
 * Result of the WordPress publish step.
 */
export type PublishResult = {
  success: boolean;
  postId?: number;
  slug?: string;
  status?: string;
  url?: string;
  message: string;
};

/**
 * State maintained by the LangGraph workflow.
 *
 * Each node updates only the subset of state it owns; the graph uses the state to
 * decide whether to continue, revise, or stop.
 */
export type WorkflowState = {
  topic: string;
  research?: {
    keyword: string;
    angle: string;
    audience: string;
    searchIntent: string;
    seoNotes: string[];
    headings: string[];
    research: ResearchSummary;
  };
  draft?: DraftArticle;
  review?: ReviewResult;
  reviewAttempts: number;
  publishPayload?: PublishPayload;
  publishResult?: PublishResult;
};

const MAX_RETRIES = 1;
const REVIEW_MAX_ATTEMPTS = MAX_RETRIES + 1;

const SEO_PROMPT = `You are the SEO research agent. Return valid JSON only with this structure: { "keyword": "...", "angle": "...", "audience": "...", "searchIntent": "...", "seoNotes": ["..."], "headings": ["..."] }`;
const WRITER_PROMPT = `You are the article writer agent. Return valid JSON only with this structure: { "title": "...", "summary": "...", "outline": ["..."], "content": "...", "metaDescription": "...", "slug": "..." }`;
const REVIEWER_PROMPT = `You are the reviewer agent. Return valid JSON only with this structure: { "approved": true, "score": 90, "issues": ["..."], "requiredChanges": ["..."], "summary": "..." }`;
const PUBLISHER_PROMPT = `You are the publication agent. Return valid JSON only with this structure: { "title": "...", "content": "...", "status": "draft", "slug": "...", "excerpt": "...", "meta": { "seo_title": "...", "meta_description": "..." } }`;

// Runtime state definition for the graph. The annotation object keeps the node
// outputs explicit and easy to inspect while the workflow runs.
const WorkflowAnnotation = Annotation.Root({
  topic: Annotation<string>,
  research: Annotation<any>,
  draft: Annotation<any>,
  review: Annotation<any>,
  reviewAttempts: Annotation<number>,
  publishPayload: Annotation<any>,
  publishResult: Annotation<any>,
});

/**
 * Loads a local .env file into process.env for a lightweight, no-dependencies setup.
 */
function loadEnv(): void {
  const envPath = resolve(process.cwd(), process.env.ENV_PATH || ".env");
  if (!existsSync(envPath)) return;

  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (!key || process.env[key] !== undefined) continue;
    process.env[key] = value;
  }
}

loadEnv();

/**
 * Validates that the model response is a JSON object before the workflow consumes it.
 */
function assertJsonObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Expected a JSON object.");
  }
  return value as Record<string, unknown>;
}

/**
 * Centralizes the OpenAI-compatible connection settings used by every agent node.
 */
function getOpenAIConfig() {
  return {
    baseUrl: (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, ""),
    apiKey: process.env.OPENAI_API_KEY,
    model: process.env.OPENAI_MODEL || "gpt-4o-mini",
  };
}

/**
 * Minimal OpenAI-compatible agent used by the workflow.
 *
 * This keeps the project lightweight while still matching the pattern from the JS and
 * Python examples: one tool-less model call with a system prompt and a structured
 * JSON payload response.
 */
class MiniAgent {
  systemPrompt: string;
  model: string;
  temperature: number;
  baseUrl: string;
  apiKey?: string;

  constructor(systemPrompt: string, { model, temperature = 0.7 }: { model?: string; temperature?: number } = {}) {
    const config = getOpenAIConfig();
    this.systemPrompt = systemPrompt;
    this.model = model || config.model;
    this.temperature = temperature;
    this.baseUrl = config.baseUrl;
    this.apiKey = config.apiKey;
  }

  async run(userPrompt: string): Promise<string> {
    if (!this.apiKey) {
      throw new Error("Missing OPENAI_API_KEY. Add it to your .env file.");
    }

    const response = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        messages: [
          { role: "system", content: this.systemPrompt },
          { role: "user", content: userPrompt },
        ],
        temperature: this.temperature,
      }),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`OpenAI API error ${response.status}: ${text}`);
    }

    const data = await response.json();
    return String(data.choices?.[0]?.message?.content ?? "");
  }
}

function buildAgent(systemPrompt: string, options: { model?: string; temperature?: number } = {}): MiniAgent {
  return new MiniAgent(systemPrompt, options);
}

function getDataForSeoAuthHeader(): string | null {
  const apiKey = process.env.DATAFORSEO_API_KEY;
  if (apiKey) return apiKey;

  const login = process.env.DATAFORSEO_LOGIN;
  const password = process.env.DATAFORSEO_PASSWORD;
  if (login && password) {
    return `Basic ${Buffer.from(`${login}:${password}`).toString("base64")}`;
  }

  return null;
}

/**
 * Calls DataForSEO to fetch live organic search results for the topic.
 *
 * The function intentionally returns a JSON string so the rest of the graph can
 * handle the response uniformly and retry on empty or malformed payloads.
 */
async function fetchDataForSeoGoogleOrganicLiveAdvanced({ keyword, depth = 10 }: { keyword: string; depth?: number }): Promise<string> {
  const authHeader = getDataForSeoAuthHeader();
  const baseUrl = (process.env.DATAFORSEO_BASE_URL || "https://api.dataforseo.com").replace(/\/+$/, "");

  if (!authHeader) {
    return JSON.stringify({ error: "Missing DataForSEO credentials.", fallback: "Live SERP data is unavailable." });
  }

  try {
    const requestUrl = `${baseUrl}/v3/serp/google/organic/live/advanced`;
    const requestBody = JSON.stringify([
      {
        keyword,
        location_code: 2840,
        language_code: "en",
        device: "desktop",
        depth,
      },
    ]);

    // Verbose logging voor debugging van API response
    console.error(`[DFS] ${new Date().toISOString()} POST ${requestUrl}`);
    console.error(`[DFS] keyword="${keyword}" depth=${depth}`);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120_000);
    const response = await fetch(requestUrl, {
      method: "POST",
      headers: {
        Authorization: `Basic ${authHeader}`,
        "Content-Type": "application/json",
        accept: "application/json",
      },
      body: requestBody,
      signal: controller.signal,
    });
    clearTimeout(timeout);

    console.error(`[DFS] response.status: ${response.status}`);
    console.error(`[DFS] x-ratelimit-limit: ${response.headers.get("x-ratelimit-limit") ?? "n/a"}`);
    console.error(`[DFS] x-ratelimit-remaining: ${response.headers.get("x-ratelimit-remaining") ?? "n/a"}`);
    console.error(`[DFS] retry-after: ${response.headers.get("retry-after") ?? "n/a"}`);

    const text = await response.text();
    if (!response.ok) {
      console.error(`[DFS] HTTP ${response.status} — body snippet: ${text.slice(0, 500)}`);
      return JSON.stringify({ error: `DataForSEO API error ${response.status}`, details: text });
    }

    let json: Record<string, unknown>;
    try {
      json = JSON.parse(text);
    } catch {
      console.error(`[DFS] JSON parse error — raw snippet: ${text.slice(0, 500)}`);
      return JSON.stringify({ error: "DataForSEO returned non-JSON response.", details: text.slice(0, 500) });
    }

    console.error(`[DFS] status_code: ${json.status_code ?? "n/a"}`);
    console.error(`[DFS] status_message: ${json.status_message ?? "n/a"}`);
    console.error(`[DFS] tasks_error: ${json.tasks_error ?? "n/a"}`);

    const tasks = Array.isArray(json.tasks) ? json.tasks : [];
    const firstTask = tasks[0];
    const taskCode = firstTask?.status_code;
    const taskMessage = firstTask?.status_message;
    if (taskCode !== undefined && taskCode !== 20000) {
      console.error(`[DFS] task status_code: ${taskCode}, message: ${taskMessage}`);
    }
    const items = Array.isArray(firstTask?.result?.[0]?.items) ? firstTask.result[0].items : [];
    console.error(`[DFS] items count: ${items.length}`);
    if (items.length > 0) {
      console.error(`[DFS] first item type: ${items[0].type ?? "n/a"}`);
    }

    return JSON.stringify({
      keyword,
      topResults: items.slice(0, 10).map((item: any, index: number) => ({
        rank: index + 1,
        title: item.title ?? "",
        url: item.url ?? "",
        snippet: item.description ?? "",
      })),
    }, null, 2);
  } catch (error) {
    return JSON.stringify({ error: "DataForSEO query failed.", details: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Scrapes a source page through Jina Reader and returns clean text for the writer.
 */
async function scrapeJinaReader(url: string): Promise<{ url: string; title?: string; text: string; error?: string }> {
  const normalizedUrl = /^https?:\/\//i.test(url) ? url : `https://${url}`;
  const jinaUrl = `https://r.jina.ai/http://${normalizedUrl.replace(/^https?:\/\//i, "")}`;
  const headers: Record<string, string> = { accept: "text/plain" };
  const apiKey = process.env.JINA_API_KEY;
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  try {
    const response = await fetch(jinaUrl, { headers });
    const text = await response.text();
    if (!response.ok) {
      return { url: normalizedUrl, text: "", error: `Jina reader error ${response.status}: ${text}` };
    }
    return { url: normalizedUrl, title: normalizedUrl, text: text.trim() };
  } catch (error) {
    return { url: normalizedUrl, text: "", error: error instanceof Error ? error.message : String(error) };
  }
}

async function scrapeJinaReaderWithRetry(url: string): Promise<{ url: string; title?: string; text: string; error?: string }> {
  let lastResult: { url: string; title?: string; text: string; error?: string } | undefined;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    lastResult = await scrapeJinaReader(url);
    if (lastResult.text && !lastResult.error) {
      return lastResult;
    }
  }

  return lastResult ?? { url, text: "", error: "Jina scrape unavailable." };
}

async function fetchDataForSeoWithRetry({ keyword, depth = 10 }: { keyword: string; depth?: number }): Promise<string> {
  let lastResult = "";

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    lastResult = await fetchDataForSeoGoogleOrganicLiveAdvanced({ keyword, depth });
    try {
      const parsed = JSON.parse(lastResult);
      const items = Array.isArray(parsed.topResults) ? parsed.topResults : [];
      if (items.length > 0) return lastResult;
    } catch {
      // Retry on malformed or empty results.
    }
  }

  if (!lastResult) {
    throw new Error(`DataForSEO returned no result for "${keyword}".`);
  }

  throw new Error(`DataForSEO failed after ${MAX_RETRIES + 1} attempts for "${keyword}".`);
}

/**
 * Collects the SERP ranking and source text needed for the SEO brief and article draft.
 */
async function gatherResearch(topic: string): Promise<ResearchSummary> {
  const serpResponse = await fetchDataForSeoWithRetry({ keyword: topic, depth: 10 });
  let parsed: Record<string, unknown> = {};

  try {
    parsed = JSON.parse(serpResponse);
  } catch {
    throw new Error(`Workflow stopped: SERP data for "${topic}" could not be parsed after retries.`);
  }

  const topResults = Array.isArray(parsed.topResults) ? (parsed.topResults as Array<Record<string, unknown>>) : [];
  const urls = topResults
    .map((item) => String(item.url ?? "").trim())
    .filter(Boolean)
    .slice(0, 5);

  if (urls.length === 0) {
    throw new Error(`Workflow stopped: no valid SERP URLs were returned for "${topic}".`);
  }

  const scrapedSources = await Promise.all(
    urls.map(async (url, index) => {
      const source = await scrapeJinaReaderWithRetry(url);
      return {
        rank: index + 1,
        url,
        title: source.title ?? url,
        content: source.text ? source.text.replace(/\s+/g, " ").slice(0, 1800) : source.error || "No readable content returned.",
      };
    }),
  );

  const usableSources = scrapedSources.filter((source) => source.content && !source.content.includes("No readable content returned.") && !source.content.includes("Jina reader error"));
  if (usableSources.length === 0) {
    throw new Error(`Workflow stopped: Jina scrapes failed for all sources of "${topic}".`);
  }

  return {
    keyword: topic,
    topResults: topResults.slice(0, 10).map((item, index) => ({
      rank: index + 1,
      title: String(item.title ?? ""),
      url: String(item.url ?? ""),
      snippet: String(item.snippet ?? ""),
    })),
    scrapedSources,
  };
}

/** Strip markdown code block wrappers zodat JSON.parse() niet faalt. */
function stripMarkdownCodeBlock(raw: string): string {
  return raw.replace(/^```\w*\s*\n?/, "").replace(/\n?```\s*$/, "").trim();
}

/**
 * Calls a model and parses the JSON response into a structured object.
 */
async function callModelForJson(agent: MiniAgent, prompt: string): Promise<Record<string, unknown>> {
  const response = await agent.run(prompt);
  const cleaned = stripMarkdownCodeBlock(response.trim());
  const parsed = JSON.parse(cleaned);
  return assertJsonObject(parsed);
}

/**
 * Produces the strategic SEO brief from live SERP data and source text.
 */
async function runSeoResearch(topic: string): Promise<{ keyword: string; angle: string; audience: string; searchIntent: string; seoNotes: string[]; headings: string[]; research: ResearchSummary }> {
  const agent = buildAgent(SEO_PROMPT, { model: process.env.OPENAI_MODEL || "gpt-4o-mini", temperature: 0.4 });
  const research = await gatherResearch(topic);
  const result = await callModelForJson(agent, `Create an SEO research brief for: ${topic}. Use this live research context: ${JSON.stringify(research, null, 2)}`);

  return {
    keyword: String(result.keyword ?? topic),
    angle: String(result.angle ?? "A practical overview for readers"),
    audience: String(result.audience ?? "business readers"),
    searchIntent: String(result.searchIntent ?? "Informational"),
    seoNotes: Array.isArray(result.seoNotes) ? result.seoNotes.map(String) : ["Keep the content clear and actionable."],
    headings: Array.isArray(result.headings) ? result.headings.map(String) : ["Introduction", "Main points", "Takeaways"],
    research,
  };
}

/**
 * Creates the draft article based on the research brief and scraped source context.
 */
async function runWriter(research: { keyword: string; angle: string; audience: string; searchIntent: string; seoNotes: string[]; headings: string[]; research: ResearchSummary }): Promise<DraftArticle> {
  const agent = buildAgent(WRITER_PROMPT, { model: process.env.OPENAI_MODEL || "gpt-4o-mini", temperature: 0.8 });
  const result = await callModelForJson(agent, `Write the article using this brief and research context: ${JSON.stringify(research, null, 2)}`);

  return {
    title: String(result.title ?? `${research.keyword} guide`),
    summary: String(result.summary ?? "A practical overview of the topic."),
    outline: Array.isArray(result.outline) ? result.outline.map(String) : ["Introduction", "Main points", "Conclusion"],
    content: String(result.content ?? "<p>Draft content goes here.</p>"),
    metaDescription: String(result.metaDescription ?? "A useful overview of the topic."),
    slug: String(result.slug ?? research.keyword.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")),
  };
}

/**
 * Reviews the draft for quality, SEO fit, and publication readiness.
 */
async function runReviewer(article: DraftArticle): Promise<ReviewResult> {
  const agent = buildAgent(REVIEWER_PROMPT, { model: process.env.OPENAI_MODEL || "gpt-4o-mini", temperature: 0.4 });
  const result = await callModelForJson(agent, `Review this draft article for factual quality, clarity, SEO, and publication readiness: ${JSON.stringify(article, null, 2)}`);

  return {
    approved: Boolean(result.approved),
    score: Number(result.score ?? 75),
    issues: Array.isArray(result.issues) ? result.issues.map(String) : [],
    requiredChanges: Array.isArray(result.requiredChanges) ? result.requiredChanges.map(String) : [],
    summary: String(result.summary ?? "Review completed."),
  };
}

/**
 * Converts the approved article into a WordPress-ready payload.
 */
async function runPublisher(article: DraftArticle): Promise<PublishPayload> {
  const agent = buildAgent(PUBLISHER_PROMPT, { model: process.env.OPENAI_MODEL || "gpt-4o-mini", temperature: 0.4 });
  const result = await callModelForJson(agent, `Create the WordPress payload for this final approved article: ${JSON.stringify(article, null, 2)}`);

  return {
    title: String(result.title ?? article.title),
    content: String(result.content ?? article.content),
    status: String(result.status ?? "draft"),
    slug: String(result.slug ?? article.slug),
    excerpt: String((result.excerpt as string | undefined) ?? article.summary),
    meta: {
      seo_title: String((result.meta as Record<string, unknown>)?.seo_title ?? article.title),
      meta_description: String((result.meta as Record<string, unknown>)?.meta_description ?? article.metaDescription),
    },
  };
}

/**
 * Publishes the payload to the WordPress REST API.
 */
async function publishToWordPress(payload: PublishPayload): Promise<PublishResult> {
  const baseUrl = (process.env.WP_BASE_URL || "").replace(/\/+$/, "");
  const username = process.env.WP_USERNAME;
  const password = process.env.WP_APPLICATION_PASSWORD;

  if (!baseUrl || !username || !password) {
    return { success: false, message: "Missing WordPress config. Set WP_BASE_URL, WP_USERNAME, and WP_APPLICATION_PASSWORD in .env." };
  }

  const credentials = Buffer.from(`${username}:${password}`).toString("base64");
  const url = `${baseUrl}/wp-json/wp/v2/posts`;

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Basic ${credentials}` },
      body: JSON.stringify({
        title: payload.title,
        content: payload.content,
        status: payload.status,
        slug: payload.slug,
        excerpt: payload.excerpt,
        meta: payload.meta,
      }),
    });

    const body = await response.text();
    if (!response.ok) {
      return { success: false, message: `WordPress REST API error ${response.status}: ${body}` };
    }

    const json = JSON.parse(body);
    return {
      success: true,
      postId: Number(json.id),
      slug: String(json.slug ?? payload.slug),
      status: String(json.status ?? payload.status),
      url: String(json.link ?? ""),
      message: "Post created successfully.",
    };
  } catch (error) {
    return { success: false, message: `Publish failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * LangGraph node: perform the SEO research step.
 */
async function researchNode(state: WorkflowState): Promise<Partial<WorkflowState>> {
  return { research: await runSeoResearch(state.topic) };
}

/**
 * LangGraph node: write or rewrite the article based on review feedback.
 */
async function writerNode(state: WorkflowState): Promise<Partial<WorkflowState>> {
  if (!state.research) throw new Error("Research must happen before writing.");

  if (state.review && !state.review.approved) {
    const revised = await callModelForJson(
      buildAgent(WRITER_PROMPT, { model: process.env.OPENAI_MODEL || "gpt-4o-mini", temperature: 0.7 }),
      `The draft has been rejected by the reviewer. Rewrite it using this feedback and research info: ${JSON.stringify({ research: state.research, draft: state.draft, review: state.review }, null, 2)}`,
    );

    return {
      draft: {
        title: String(revised.title ?? state.draft?.title ?? ""),
        summary: String(revised.summary ?? state.draft?.summary ?? ""),
        outline: Array.isArray(revised.outline) ? revised.outline.map(String) : (state.draft?.outline ?? ["Introduction", "Key points", "Conclusion"]),
        content: String(revised.content ?? state.draft?.content ?? "<p>Draft content goes here.</p>"),
        metaDescription: String(revised.metaDescription ?? state.draft?.metaDescription ?? ""),
        slug: String(revised.slug ?? state.draft?.slug ?? state.topic.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")),
      },
      reviewAttempts: state.reviewAttempts + 1,
    };
  }

  return { draft: await runWriter(state.research) };
}

/**
 * LangGraph node: run the reviewer gate.
 */
async function reviewNode(state: WorkflowState): Promise<Partial<WorkflowState>> {
  if (!state.draft) throw new Error("Draft is missing before review.");
  return { review: await runReviewer(state.draft) };
}

/**
 * LangGraph node: prepare and publish the approved article.
 */
async function publisherNode(state: WorkflowState): Promise<Partial<WorkflowState>> {
  if (!state.draft) throw new Error("Draft is missing before publishing.");
  const publishPayload = await runPublisher(state.draft);
  return {
    publishPayload,
    publishResult: await publishToWordPress(publishPayload),
  };
}

/**
 * Decide the next graph step after a review result.
 *
 * We stop after the configured review ceiling even if the article is still rejected.
 */
function routeAfterReview(state: WorkflowState): string {
  if (!state.review) return END;
  if (state.review.approved) return "publisher_step";
  if (state.reviewAttempts >= REVIEW_MAX_ATTEMPTS) return END;
  return "writer_step";
}

const workflow = new StateGraph(WorkflowAnnotation)
  .addNode("research_step", researchNode)
  .addNode("writer_step", writerNode)
  .addNode("review_step", reviewNode)
  .addNode("publisher_step", publisherNode)
  .addEdge(START, "research_step")
  .addEdge("research_step", "writer_step")
  .addEdge("writer_step", "review_step")
  .addConditionalEdges("review_step", routeAfterReview, {
    publisher_step: "publisher_step",
    writer_step: "writer_step",
    [END]: END,
  })
  .addEdge("publisher_step", END);

export const app = workflow.compile();

/**
 * Runs the full workflow for a single topic.
 */
export async function runWorkflowGraph(topic: string): Promise<WorkflowState> {
  const result = await app.invoke({ topic, reviewAttempts: 0 });
  return result as WorkflowState;
}
