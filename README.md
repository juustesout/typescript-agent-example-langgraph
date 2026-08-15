# TSLangGraph

This project is the LangGraph version of the TypeScript workflow pattern. It takes the same idea as the earlier mini-agent and handoff examples, but moves the process into a graph-based orchestrator so that the workflow can be reasoned about as a sequence of explicit states.

The result is a simple but realistic content-production pipeline:

- SEO research using live SERP data
- article drafting from research context
- reviewer gate to check quality and completeness
- revision loop when the article still needs work
- WordPress publication when it is approved

This is intentionally kept lightweight and easy to follow. It is not yet a production analytics system or a database-backed production platform; it is a clear tutorial version of a standard agent workflow pattern.

## 1. Installatie

Start by installing the dependencies:

```bash
npm install
```

Create a `.env` file in the project root and add the required keys:

```env
OPENAI_API_KEY=your_openai_key
OPENAI_MODEL=gpt-4o-mini
OPENAI_BASE_URL=https://api.openai.com/v1

DATAFORSEO_API_KEY=your_dataforseo_key
DATAFORSEO_BASE_URL=https://api.dataforseo.com

JINA_API_KEY=your_jina_key

WP_BASE_URL=https://your-site.com
WP_USERNAME=your_wp_user
WP_APPLICATION_PASSWORD=your_wp_app_password
```

This project uses four key integrations:

- OpenAI-compatible model for the agent prompts
- DataForSEO for live Google SERP research
- Jina Reader for scraping source pages cleanly
- WordPress REST API for publishing the finished article

> Keep the values in `.env` local to your machine and do not commit them to a public repository.

## 2. Project Structure

The project is deliberately small and mirrors the earlier JS and Python examples.

```text
TSLangGraph/
├── src/
│   ├── demo.ts
│   └── graph.ts
├── .env
├── .gitignore
├── package.json
├── tsconfig.json
├── README.md
└── package-lock.json
```

Main files:

- `src/graph.ts` — the LangGraph workflow, state definition, agent prompts, retry logic, and publish flow
- `src/demo.ts` — run the workflow for a topic and print the final result
- `package.json` — scripts and project setup

This project is intentionally close to the earlier examples so it is easy to compare them side by side.

## 3. Architecture

The system is a graph workflow instead of a single linear script. Instead of hard-coded if/else flow, the orchestration is expressed as states and edges.

```text
START
  ↓
research_step
  ↓
writer_step
  ↓
review_step
  ├── approved ──> publisher_step ──> END
  ├── rejected and retry budget left ──> writer_step
  └── rejected and no retries left ──> END
```

### Difference from the handoff workflow

The earlier handoff pattern is more direct: a research agent hands work to a writer, then a reviewer, then a publisher. The LangGraph version makes the same idea more explicit and structured:

- state is managed in a single graph state object
- each node performs one responsibility
- the review step decides whether to continue or loop
- retries are controlled by explicit review limits instead of ad hoc branching logic

That means the pattern is easier to extend with logging, human review, additional quality gates, or other specialist agents later.

## 4. The Orchestrator

The central entry point is `runWorkflowGraph()` in `src/graph.ts`.

It executes the graph by invoking the workflow with a topic and the initial state:

```ts
export async function runWorkflowGraph(topic: string): Promise<WorkflowState> {
  const result = await app.invoke({ topic, reviewAttempts: 0 });
  return result as WorkflowState;
}
```

The graph is built with `StateGraph` and uses a small `WorkflowAnnotation` state definition. The state tracks:

- the topic
- research data
- the current draft
- the review outcome
- revision attempts
- publish payload and publish result

The key orchestration pattern is the review loop:

```ts
function routeAfterReview(state: WorkflowState): string {
  if (!state.review) return END;
  if (state.review.approved) return "publisher_step";
  if (state.reviewAttempts >= REVIEW_MAX_ATTEMPTS) return END;
  return "writer_step";
}
```

This is the important design choice: the graph does not blindly publish. It evaluates the quality gate and either continues or loops back to writing.

## 5. Four Specialist Agents

This project uses a simple agent pattern with a system prompt and a structured JSON response. The flow includes four specialist roles.

### SEO Research

The SEO node gathers live search context before drafting.

It does three things:

1. queries DataForSEO for live organic results
2. extracts the relevant top result URLs
3. scrapes those pages with Jina Reader to collect readable content

The helper functions are roughly:

- `fetchDataForSeoGoogleOrganicLiveAdvanced()`
- `fetchDataForSeoWithRetry()`
- `scrapeJinaReader()`
- `gatherResearch()`

This gives the agent a realistic research brief instead of writing from a vague topic alone.

### Writer

The writer node uses the SEO brief and scraped sources to draft a proper article. It is intentionally tuned to create richer output with a slightly higher temperature:

```ts
const agent = buildAgent(WRITER_PROMPT, { model: process.env.OPENAI_MODEL || "gpt-4o-mini", temperature: 0.8 });
```

This encourages a more natural and varied writing style without making the output chaotic.

### Reviewer (quality gate)

This is the new and important addition compared with the earlier examples. The reviewer returns a structured result:

```ts
export type ReviewResult = {
  approved: boolean;
  score: number;
  issues: string[];
  requiredChanges: string[];
  summary: string;
};
```

This makes the workflow much more robust because quality is not left to chance. The reviewer can reject a draft early and ask the writer to revise it.

### Publisher

Once the article is approved, the publisher converts the final article into a WordPress-ready payload:

```ts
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
```

Then the workflow posts that payload to the WordPress REST API via `publishToWordPress()`.

## 6. Retries

This project keeps retry logic explicit and simple.

The relevant constants are:

```ts
const MAX_RETRIES = 1;
const REVIEW_MAX_ATTEMPTS = MAX_RETRIES + 1;
```

### DataForSEO

The research fetch is protected with `fetchDataForSeoWithRetry()`. If the response is empty or malformed, the function retries once before failing.

### Jina

Each scraped source page is passed through `scrapeJinaReaderWithRetry()`. This is useful because fetches can fail or return empty content for some pages.

### WordPress

The publish step also includes a hard failure path if the REST API returns an error. That prevents silent half-failures where the workflow says it succeeded even though the site did not accept the post.

The pattern is deliberately conservative:

- retry short-lived temporary issues
- fail fast when the result is clearly unusable
- keep the logic readable and debuggable

## 7. Running the Demo

Run the project with a topic:

```bash
npm run demo -- "AI sales agents for SMBs"
```

The demo prints the results in stages:

- research summary
- draft article metadata
- review result with score and issues
- WordPress payload
- publish result

A typical success output looks like this conceptually:

```text
Research
{ keyword: "AI sales agents for SMBs", ... }

Draft article
{ title: "AI Sales Agents for SMBs: A Practical Guide", slug: "ai-sales-agents-for-smbs" }

Review result
{ approved: true, score: 92, issues: [], summary: "Strong article, ready to publish." }

Publish result
{ success: true, postId: 1583, status: "publish", url: "https://..." }
```

The project is intentionally simple, but it demonstrates the real shape of a production-ready workflow: gather info, synthesize, quality-control, and publish.

## 8. Orchestrator Pattern

This example solves four problems that appear immediately in real agent workflows:

1. Quality control — the reviewer blocks weak drafts before publication.
2. Failure resilience — retries handle flaky research and scraping.
3. Flexibility — the graph can be extended with new nodes and routing rules.
4. Observability — each state transition is easy to inspect and debug.

This is why the graph pattern is useful even at a small scale. It teaches the underlying design of more advanced orchestration systems without the added complexity of a full production stack.

## 9. Putting It All Together

If you want to build this pattern from scratch, the checklist is simple:

1. Define the basic state shape.
2. Add a research node.
3. Add a writer node.
4. Add a reviewer node with a clear approval gate.
5. Add a publisher node.
6. Add retry and fail-fast guardrails.

Once those pieces exist, the workflow becomes reusable for content generation, support content, documentation, or other structured editorial pipelines.

## Going Further

This is a strong starting point for broader systems. A few natural next steps are:

- multi-review stages with different specialists
- human-in-the-loop approval before publishing
- scheduled content generation and publishing
- image selection and captioning
- multilingual article variants
- analytics or run tracking later on

The important insight is that the graph keeps the same fundamentals as the earlier simple examples, but gives you a much better structure for real multi-agent work.

This repository is part of a series of six repositories on **TypeScript Agents**, accompanying the article:

**[TypeScript Agents: From Zero to Hero in Six Repos](https://www.juust.org/index.php/typescript-agents-from-zero-to-hero-in-six-repos/2026/08/)**

## The Six Repositories

1. **Single Agent**  
   [typescript-ai-agent-example](https://github.com/juustesout/typescript-ai-agent-example)

2. **Agent Handoff**  
   [typescript-agent-with-handoff-seo-blogger](https://github.com/juustesout/typescript-agent-with-handoff-seo-blogger)

3. **Agent Orchestrator**  
   [typescript-agent-orchestrate-workflow](https://github.com/juustesout/typescript-agent-orchestrate-workflow)

4. **LangGraph Orchestrator**  
   [typescript-agent-example-langgraph](https://github.com/juustesout/typescript-agent-example-langgraph)

5. **LangGraph with Heuristic Routing**  
   [typescript-learning-ai-agent](https://github.com/juustesout/typescript-learning-ai-agent)

6. **LangGraph with Contextual Bandit**  
   [contextual-bandit-ai-agent-typescript](https://github.com/juustesout/contextual-bandit-ai-agent-typescript)
