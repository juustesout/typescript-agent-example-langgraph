import { runWorkflowGraph } from "./graph.js";

/**
 * Demo entrypoint for the LangGraph workflow.
 *
 * This keeps the example very small and readable while still showing the full
 * flow from topic input to publish result.
 */
async function main() {
  const topic = process.argv[2] || "AI sales agents for SMBs";

  console.log("Starting LangGraph workflow...");
  const result = await runWorkflowGraph(topic);

  console.log("\nResearch:");
  console.log(JSON.stringify(result.research, null, 2));

  console.log("\nDraft:");
  console.log(JSON.stringify({
    title: result.draft?.title,
    summary: result.draft?.summary,
    slug: result.draft?.slug,
  }, null, 2));

  console.log("\nReview:");
  console.log(JSON.stringify(result.review, null, 2));

  console.log("\nPublish payload:");
  console.log(JSON.stringify(result.publishPayload, null, 2));

  console.log("\nPublish result:");
  console.log(JSON.stringify(result.publishResult, null, 2));
}

main().catch((error) => {
  console.error("LangGraph workflow failed:", error);
  process.exit(1);
});
